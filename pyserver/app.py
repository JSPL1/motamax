"""
Motamax website + enquiry portal — Python/Flask edition for cPanel "Setup Python App" (Passenger).
Same API as server/server.js (Node), so the website and portal front-ends work unchanged.

Env: DATA_DIR, SESSION_SECRET (optional; generated into DATA_DIR/.secret otherwise),
     MYSQL_HOST/MYSQL_DATABASE/MYSQL_USER/MYSQL_PASSWORD (optional MySQL store),
     ADMIN_NAME / ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD (admin created at start-up if missing).
"""
import csv
import hashlib
import hmac
import io
import mimetypes
import os
import re
import secrets
import threading
import time
from datetime import datetime, timezone, timedelta
from urllib.parse import urlparse

from .config import ROOT, ACME_WEBROOT, load_dotenv

load_dotenv()

from flask import Flask, request, jsonify, send_file, send_from_directory, redirect, abort, make_response  # noqa: E402
from werkzeug.security import safe_join  # noqa: E402

from . import security as sec  # noqa: E402
from . import activity, complaints, geoip, mailer, media  # noqa: E402
from .store import create_store  # noqa: E402

PROD = os.environ.get('NODE_ENV') == 'production' or os.environ.get('APP_ENV') == 'production'
SESSION_TTL = 1000 * 60 * 60 * 12
COOKIE = 'mmx_session'
STATUSES = ['new', 'contacted', 'follow_up', 'site_visit', 'quoted', 'won', 'lost']
CLOSED = {'won', 'lost'}
TYPES = {
    'quote': 'Request a quotation', 'survey': 'Free site survey', 'callback': 'Call-back request',
    'support': 'AMC / service support', 'brochure': 'Brochure request', 'partner': 'Vendor / partner', 'general': 'General enquiry',
}
PAGES = {'index', 'about', 'services', 'solutions', 'maxtap', 'industries', 'stories', 'clients', 'work', 'contact', 'login', 'reset'}
ROLES = ('admin', 'telecaller', 'engineer', 'client')
FIELD_ROLES = ('engineer', 'client')  # use only the Complaints module
# extra profile fields for clients and engineers (all optional): name -> max length
PROFILE = {'company': 160, 'designation': 80, 'altPhone': 40, 'address': 300, 'city': 80, 'state': 80, 'pincode': 12, 'gstin': 20,
           'employeeCode': 40, 'area': 160, 'contract': 60, 'contractFrom': 10, 'contractTo': 10, 'ccEmails': 400}
PROFILE_MULTI = {'sites': 1500, 'notes': 1500}
RESET_TTL_H = 48

# some hosts lack these in their mime tables; nosniff would then block the images
mimetypes.add_type('image/webp', '.webp')
mimetypes.add_type('image/x-icon', '.ico')
mimetypes.add_type('application/manifest+json', '.webmanifest')

store = create_store()
store.init()
app = Flask(__name__, static_folder=None)
app.config['MAX_CONTENT_LENGTH'] = 26 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def parse_iso(s):
    return datetime.fromisoformat(str(s).replace('Z', '+00:00'))


def clean(v, n=200):
    return re.sub(r'[\x00-\x1f\x7f]', ' ', str(v if v is not None else '')).strip()[:n]


def clean_multiline(v, n=4000):
    return re.sub(r'[\x00-\x09\x0b-\x1f\x7f]', ' ', str(v if v is not None else '')).strip()[:n]


def is_email(e):
    return bool(re.match(r'^[^\s@]+@[^\s@]+\.[^\s@]{2,}$', e or ''))


def clean_username(v):
    return str(v or '').strip().lower()


def is_username(v):
    return bool(re.match(r'^[a-z0-9][a-z0-9._-]{2,31}$', v or ''))


def phone10(v):
    """Last 10 digits of an Indian mobile number (+91 / 0 / spaces dropped), or '' if it is not one."""
    d = re.sub(r'\D', '', str(v or ''))
    return d[-10:] if len(d) >= 10 else ''


def login_key(v):
    """What a typed login id is matched against: a mobile number typed with +91 or spaces becomes its 10 digits."""
    v = clean(v, 160).lower()
    return phone10(v) if re.fullmatch(r'[+\d\s()-]{10,}', v or '') else v


def body():
    return request.get_json(silent=True) or {}


def public_user(u):
    return {'id': u['id'], 'name': u['name'], 'username': u.get('username') or '', 'email': u.get('email') or '',
            'suspendedAt': u.get('suspendedAt'), 'phone': u.get('phone') or '', 'role': u['role'], 'active': u['active'],
            'superAdmin': bool(u.get('superAdmin')), 'availability': u.get('availability') or 'available',
            'createdAt': u.get('createdAt'), 'lastLoginAt': u.get('lastLoginAt'), 'owner': bool(u.get('owner')),
            **{k: u.get(k) or '' for k in (*PROFILE, *PROFILE_MULTI)},
            'fixedEngineerIds': u.get('fixedEngineerIds') or [], 'level2EngineerIds': u.get('level2EngineerIds') or [],
            'skills': u.get('skills') or []}


def profile_from(b, cur=None):
    """Profile fields present in b, cleaned. Raises ApiError on invalid values."""
    out = {}
    for k, n in PROFILE.items():
        if k in b:
            out[k] = clean(b.get(k), n)
    for k, n in PROFILE_MULTI.items():
        if k in b:
            out[k] = clean_multiline(b.get(k), n)
    if 'ccEmails' in out:
        lst = [x.strip().lower() for x in out['ccEmails'].replace(';', ',').split(',') if x.strip()]
        if not all(is_email(x) for x in lst):
            raise ApiError(400, 'CC emails: enter valid addresses separated by commas.')
        out['ccEmails'] = ', '.join(lst)
    for k in ('contractFrom', 'contractTo'):
        if out.get(k) and not re.match(r'^\d{4}-\d{2}-\d{2}$', out[k]):
            raise ApiError(400, 'Contract dates: use the date picker.')
    if out.get('gstin') and not re.match(r'^[0-9A-Z]{15}$', out['gstin'].upper()):
        raise ApiError(400, 'GSTIN must be 15 letters / digits.')
    if out.get('gstin'):
        out['gstin'] = out['gstin'].upper()
    # Level 1 engineers (fixedEngineerIds) get the client's complaints first; Level 2 engineers take escalations
    engs = None
    for k in ('fixedEngineerIds', 'level2EngineerIds'):
        if k in b:
            engs = engs or {x['id'] for x in store.all('users') if x['role'] in ('engineer', 'admin')}
            ids = [str(x) for x in (b.get(k) or [])]
            out[k] = [x for x in dict.fromkeys(ids) if x in engs][:5]
    if 'skills' in b:
        out['skills'] = [clean(x, 80) for x in (b.get('skills') or [])][:30]
    return out


# ---------------- request hooks ----------------
@app.after_request
def headers(resp):
    resp.headers['X-Content-Type-Options'] = 'nosniff'
    resp.headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'
    resp.headers['X-Frame-Options'] = 'SAMEORIGIN'
    if os.environ.get('FORCE_HTTPS') == '1' and (request.is_secure or request.headers.get('X-Forwarded-Proto') == 'https'):
        resp.headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'
    return resp


def same_origin():
    origin = request.headers.get('Origin')
    if not origin:
        return None
    try:
        return urlparse(origin).netloc == request.host
    except Exception:
        return False


@app.before_request
def force_https():
    # FORCE_HTTPS=1 on the live host: send http:// visitors to https:// (but keep Let's Encrypt challenges on http)
    if os.environ.get('FORCE_HTTPS') != '1' or request.path.startswith('/.well-known/acme-challenge/'):
        return None
    proto = request.headers.get('X-Forwarded-Proto', request.scheme)
    if proto == 'https' or request.is_secure:
        return None
    return redirect(request.url.replace('http://', 'https://', 1), code=301)


@app.before_request
def csrf_guard():
    if not request.path.startswith('/api') or request.method in ('GET', 'HEAD', 'OPTIONS'):
        return None
    if request.method == 'PUT' and (request.path == '/api/media' or re.match(r'^/api/complaints/[A-Za-z0-9_-]+/photos$', request.path)):
        return None if same_origin() is True else (jsonify(error='Cross-origin upload blocked'), 403)
    if not request.is_json:
        return jsonify(error='JSON body required'), 415
    if same_origin() is False:
        return jsonify(error='Cross-origin request blocked'), 403
    return None


@app.errorhandler(ApiError)
def api_error(e):
    return jsonify(error=e.message), e.status


@app.errorhandler(mailer.MailError)
def mail_error(e):
    return jsonify(error=str(e)), e.status


@app.errorhandler(media.MediaError)
def media_error(e):
    return jsonify(error=str(e)), 400


@app.errorhandler(413)
def too_big(e):
    return jsonify(error='File is too large (max 25 MB).'), 413


@app.errorhandler(Exception)
def unexpected(e):
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        if request.path.startswith('/api'):
            return jsonify(error=e.description or 'Error'), e.code
        if e.code == 404:
            return send_file(os.path.join(ROOT, 'index.html')), 404
        return e
    app.logger.exception(e)
    if request.path.startswith('/api'):
        return jsonify(error='Something went wrong'), 500
    return 'Something went wrong', 500


# ---------------- auth helpers ----------------
_rl_lock = threading.Lock()
_rl_hits = {}


def rate_limit(key, max_hits, window_s):
    ip = request.headers.get('X-Forwarded-For', request.remote_addr or '').split(',')[0].strip()
    k = f'{key}:{ip}'
    t = time.time()
    with _rl_lock:
        hits = [h for h in _rl_hits.get(k, []) if t - h < window_s]
        if len(hits) >= max_hits:
            raise ApiError(429, 'Too many requests. Please try again a little later.')
        hits.append(t)
        _rl_hits[k] = hits


def current_user():
    s = sec.read_session(request.cookies.get(COOKIE))
    if not s:
        return None
    u = store.get('users', s.get('uid'))
    if not u or not u.get('active'):
        return None
    activity.touch_seen(store, u)
    return u


def require_user():
    u = current_user()
    if not u:
        raise ApiError(401, 'Please log in')
    return u


def require_crm():
    """Enquiry CRM: admins and tele-callers (field engineers only use the Complaints module)."""
    u = require_user()
    if u['role'] in FIELD_ROLES:
        raise ApiError(403, 'Field engineers and clients use the Complaints module.')
    return u


def require_admin():
    u = require_user()
    if u['role'] != 'admin':
        raise ApiError(403, 'Admins only')
    return u


# ---------------- static website ----------------
def send_static(folder, sub, max_age=0):
    """Serve ROOT/<folder>/<sub>, confined to that folder (rejects '..', backslashes, absolute paths)."""
    sub = str(sub or '')
    parts = sub.replace('\\', '/').split('/')
    if '\\' in sub or any(p in ('..', '') for p in parts) or sub.startswith('/'):
        abort(404)
    rel = f'{folder}/{sub}' if folder else sub
    over = media.override_for_request(rel)
    if over:
        resp = send_file(over[0], mimetype=over[1], conditional=True, max_age=0)
        resp.headers['Cache-Control'] = 'no-cache'
        return resp
    base = os.path.join(ROOT, folder) if folder else ROOT
    full = safe_join(base, sub)
    if not full or not os.path.isfile(full) or not os.path.abspath(full).startswith(os.path.abspath(base) + os.sep):
        abort(404)
    resp = send_file(full, conditional=True, max_age=max_age)
    if not max_age:
        resp.headers['Cache-Control'] = 'no-cache'
    return resp


@app.route('/')
def home():
    return send_static('', 'index.html')


@app.route('/favicon.ico')
def favicon():
    return send_static('', 'favicon.ico', 7 * 86400)


@app.route('/<page>.html')
def page(page):
    if page not in PAGES:
        abort(404)
    return send_static('', page + '.html')


@app.route('/assets/<path:p>')
def assets(p):
    return send_static('assets', p)


@app.route('/css/<path:p>')
def css(p):
    return send_static('css', p, 7 * 86400)


@app.route('/js/<path:p>')
def js(p):
    return send_static('js', p, 7 * 86400)


@app.route('/portal/')
@app.route('/portal/<path:p>')
def portal(p='index.html'):
    return send_static('portal', p)


@app.route('/portal')
def portal_redirect():
    return redirect('/portal/')


@app.route('/brochure')
def brochure_pdf():
    return redirect('/assets/Motamax-Company-Profile.pdf')


@app.route('/brochure/')
@app.route('/brochure/<path:p>')
def brochure(p='brochure.html'):
    return send_static('brochure', p)


@app.route('/.well-known/acme-challenge/<token>')
def acme(token):
    # Let's Encrypt renewals (acme.sh webroot) — keeps auto-renewal working while the app serves the domain
    if not re.match(r'^[A-Za-z0-9_-]+$', token):
        abort(404)
    return send_from_directory(os.path.join(ACME_WEBROOT, '.well-known', 'acme-challenge'), token, mimetype='text/plain')


# ---------------- public enquiries ----------------
def create_enquiry(e, actor, channel):
    seq = store.next_seq('enquiry')
    yy = str(datetime.now().year)[2:]
    doc = {
        'id': sec.new_id(), 'ref': f'MMX-{yy}-{seq:04d}', **e, 'typeLabel': TYPES[e['type']], 'channel': channel,
        'status': 'new', 'priority': 'normal', 'assigneeId': None, 'assigneeName': None, 'claimedAt': None,
        'followUpAt': None, 'firstContactAt': None, 'createdAt': now(), 'updatedAt': now(),
        'history': [{'at': now(), 'by': actor.get('id'), 'byName': actor['name'], 'action': 'created',
                     'note': f"Submitted from {e.get('source') or 'website'}" if channel == 'website' else 'Added by staff'}],
        'emails': [],
    }
    return store.insert('enquiries', doc)


def log_email(eid, entry):
    def fn(d):
        d.setdefault('emails', []).append({'at': now(), **entry})
        note = f"{entry['subject']} → {entry['to']}" + (' (brochure attached)' if entry.get('attachBrochure') else '') + (f" — {entry['error']}" if entry.get('error') else '')
        d['history'].append({'at': now(), 'by': entry.get('by'), 'byName': entry.get('byName'), 'action': 'email_sent' if entry.get('ok') else 'email_failed', 'note': note})
        d['updatedAt'] = now()
        return d
    store.update('enquiries', eid, fn)


@app.post('/api/enquiries')
def public_enquiry():
    rate_limit('enq', 8, 600)
    b = body()
    if b.get('company_website'):
        return jsonify(ok=True, ref='MMX')
    t = b.get('type') if b.get('type') in TYPES else 'general'
    e = {'name': clean(b.get('name'), 120), 'org': clean(b.get('org'), 160), 'email': clean(b.get('email'), 160).lower(),
         'phone': clean(b.get('phone'), 40), 'city': clean(b.get('city'), 80), 'interest': clean(b.get('interest'), 160),
         'preferredTime': clean(b.get('preferredTime'), 80), 'message': clean_multiline(b.get('message')), 'source': clean(b.get('source'), 120)}
    e['visitorId'] = (request.cookies.get('mmx_vid') or '')[:10]  # links website visits to this enquiry
    if not e['name']:
        raise ApiError(400, 'Please enter your name.')
    if not e['phone'] and not e['email']:
        raise ApiError(400, 'Please enter a phone number or email so we can reach you.')
    if e['email'] and not is_email(e['email']):
        raise ApiError(400, 'Please enter a valid email address.')
    if t == 'brochure' and not e['email']:
        raise ApiError(400, 'Please enter your email to receive the brochure.')
    created = create_enquiry({**e, 'type': t}, {'id': None, 'name': 'Website'}, 'website')
    if t == 'brochure':
        s = mailer.load_settings(store)
        if s['autoBrochure'] and mailer.is_configured(s):
            subject = 'Motamax India — Company Profile'
            text = (f"Dear {e['name']},\n\nThank you for your interest in Motamax India. Please find our company profile attached.\n\n"
                    "We deliver end-to-end Solution Architecture, Automation and Infrastructure Development — from requirement analysis to commissioning and maintenance.\n\n"
                    "Our team will be glad to discuss your requirement. Simply reply to this email or call +91 99380 41356.\n\nWarm regards,")

            def bg():
                try:
                    r = mailer.send(store, e['email'], subject, text, attach_brochure=True)
                    log_email(created['id'], {'by': None, 'byName': 'Auto-reply', 'to': e['email'], 'subject': subject, 'attachBrochure': True, 'ok': True, 'savedToSent': r['savedToSent']})
                except Exception as ex:  # noqa: BLE001
                    log_email(created['id'], {'by': None, 'byName': 'Auto-reply', 'to': e['email'], 'subject': subject, 'attachBrochure': True, 'ok': False, 'error': str(ex)})
            threading.Thread(target=bg, daemon=True).start()
    return jsonify(ok=True, ref=created['ref']), 201


# ---------------- auth ----------------
@app.post('/api/auth/login')
def login():
    rate_limit('login', 10, 300)
    b = body()
    login_id = login_key(b.get('login', b.get('email')))
    users = store.all('users')
    u = next((x for x in users if login_id and (x.get('email') == login_id or x.get('username') == login_id)), None)
    if not u or not sec.verify_password(str(b.get('password') or ''), u.get('passHash')):
        activity.record_login(store, request, u, login_id, False, 'Wrong password' if u else 'Unknown user')
        raise ApiError(401, 'Incorrect username/email or password.')
    if not u.get('active'):
        activity.record_login(store, request, u, login_id, False, 'Account suspended')
        raise ApiError(403, 'This account is suspended. Please contact your administrator.')
    activity.record_login(store, request, u, login_id, True)
    ttl = SESSION_TTL * 14 if b.get('remember') else SESSION_TTL
    resp = make_response(jsonify(user=public_user(u)))
    resp.set_cookie(COOKIE, sec.sign_session({'uid': u['id']}, ttl), max_age=ttl // 1000, httponly=True, samesite='Lax',
                    secure=request.is_secure or request.headers.get('X-Forwarded-Proto') == 'https', path='/')
    return resp


@app.post('/api/auth/logout')
def logout():
    resp = make_response(jsonify(ok=True))
    resp.delete_cookie(COOKIE, path='/')
    return resp


@app.get('/api/auth/me')
def me():
    return jsonify(user=public_user(require_user()))


@app.post('/api/auth/password')
def change_password():
    u = require_user()
    b = body()
    if not sec.verify_password(str(b.get('current') or ''), u.get('passHash')):
        raise ApiError(400, 'Current password is incorrect.')
    if len(str(b.get('next') or '')) < 8:
        raise ApiError(400, 'New password must be at least 8 characters.')
    store.update('users', u['id'], lambda d: {**d, 'passHash': sec.hash_password(b['next'])})
    return jsonify(ok=True)


def _token_hash(t):
    return hashlib.sha256(('mmx-reset:' + str(t)).encode()).hexdigest()


def send_reset_link(target, actor_name=None, base=None):
    """Create a one-time reset link (48 h) and email it. Returns (sent, link). The link is only returned to admins when email fails.
    For an account that has never logged in, the email is a welcome with the link to set the first password."""
    token = secrets.token_urlsafe(32)
    exp = (datetime.now(timezone.utc) + timedelta(hours=RESET_TTL_H)).isoformat(timespec='seconds').replace('+00:00', 'Z')
    store.update('users', target['id'], lambda d: {**d, 'resetHash': _token_hash(token), 'resetExp': exp})
    link = f"{base or request.host_url}reset.html?t={token}"
    if not target.get('email'):
        return False, link
    key = 'mail-complaints' if mailer.is_configured(mailer.load_settings(store, 'mail-complaints')) else 'mail'
    if not mailer.is_configured(mailer.load_settings(store, key)):
        return False, link
    who = f' by {actor_name}' if actor_name else ''
    login = ' or '.join(x for x in dict.fromkeys([target.get('email'), target.get('username')]) if x)
    if actor_name and not target.get('lastLoginAt'):
        subject = 'Your Motamax service portal login'
        text = (f"Dear {target['name']},\n\nA login has been created for you{' (' + target['company'] + ')' if target.get('company') else ''} on the Motamax service portal, "
                f"where you can register complaints and follow them until they are resolved.\n\n"
                f"Set your password here (the link works once and expires in {RESET_TTL_H} hours):\n{link}\n\n"
                f"Your login: {login}\n\nMotamax Service Desk")
    else:
        subject = 'Reset your Motamax portal password'
        text = (f"Dear {target['name']},\n\nA password reset was requested for your Motamax portal account{who}.\n\n"
                f"Set a new password here (the link works once and expires in {RESET_TTL_H} hours):\n{link}\n\n"
                f"Your login: {login}\n\nIf you did not ask for this, you can ignore this email.\n\nMotamax Service Desk")
    try:
        mailer.send(store, target['email'], subject, text, key=key)
        return True, link
    except Exception as ex:  # noqa: BLE001
        app.logger.warning('Reset email failed: %s', ex)
        return False, link


@app.post('/api/auth/forgot')
def forgot_password():
    rate_limit('forgot', 5, 900)
    login_id = login_key(body().get('login'))
    u = next((x for x in store.all('users') if login_id and (x.get('email') == login_id or x.get('username') == login_id)), None)
    if u and u.get('active') and u.get('email'):
        send_reset_link(u)
    # same answer either way, so the form does not reveal which accounts exist
    return jsonify(ok=True)


@app.post('/api/auth/reset')
def reset_password():
    rate_limit('reset', 10, 900)
    b = body()
    t = str(b.get('token') or '')
    if len(str(b.get('password') or '')) < 8:
        raise ApiError(400, 'Password must be at least 8 characters.')
    hsh = _token_hash(t)
    u = next((x for x in store.all('users') if t and x.get('resetHash') and hmac.compare_digest(x['resetHash'], hsh)), None)
    if not u or not u.get('active') or parse_iso(u.get('resetExp')) < datetime.now(timezone.utc):
        raise ApiError(400, 'This reset link is invalid or has expired. Ask your administrator for a new one.')
    store.update('users', u['id'], lambda d: {**d, 'passHash': sec.hash_password(b['password']), 'resetHash': None, 'resetExp': None})
    return jsonify(ok=True, login=u.get('username') or u.get('email'))


# ---------------- enquiries (staff) ----------------
def can_see(u, e):
    return u['role'] == 'admin' or not e.get('assigneeId') or e.get('assigneeId') == u['id']


def can_edit(u, e):
    return u['role'] == 'admin' or e.get('assigneeId') == u['id']


def summary(e):
    r = {k: v for k, v in e.items() if k not in ('history', 'emails')}
    r['emailCount'] = len(e.get('emails') or [])
    r['lastActivityAt'] = (e.get('history') or [{}])[-1].get('at', e['createdAt'])
    return r


@app.get('/api/enquiries')
def list_enquiries():
    u = require_crm()
    scope = request.args.get('scope') or ('all' if u['role'] == 'admin' else 'mine')
    q = clean(request.args.get('q'), 80).lower()
    lst = [e for e in store.all('enquiries') if can_see(u, e)]
    if scope == 'pool':
        lst = [e for e in lst if not e.get('assigneeId') and e['status'] not in CLOSED]
    if scope == 'mine':
        lst = [e for e in lst if e.get('assigneeId') == u['id']]
    st, ty, asg = request.args.get('status'), request.args.get('type'), request.args.get('assignee')
    if st:
        lst = [e for e in lst if e['status'] == st]
    if ty:
        lst = [e for e in lst if e['type'] == ty]
    if asg == 'none':
        lst = [e for e in lst if not e.get('assigneeId')]
    elif asg:
        lst = [e for e in lst if e.get('assigneeId') == asg]
    if q:
        lst = [e for e in lst if q in ' '.join(str(e.get(k) or '') for k in ('ref', 'name', 'org', 'email', 'phone', 'city', 'interest', 'message')).lower()]
    lst.sort(key=lambda e: e['createdAt'], reverse=True)
    return jsonify(enquiries=[summary(e) for e in lst])


@app.post('/api/enquiries/manual')
def manual_enquiry():
    u = require_crm()
    b = body()
    t = b.get('type') if b.get('type') in TYPES else 'general'
    e = {'name': clean(b.get('name'), 120), 'org': clean(b.get('org'), 160), 'email': clean(b.get('email'), 160).lower(), 'phone': clean(b.get('phone'), 40),
         'city': clean(b.get('city'), 80), 'interest': clean(b.get('interest'), 160), 'preferredTime': clean(b.get('preferredTime'), 80),
         'message': clean_multiline(b.get('message')), 'source': clean(b.get('source') or 'Phone / walk-in', 120), 'type': t}
    if not e['name'] or (not e['phone'] and not e['email']):
        raise ApiError(400, 'Name and a phone or email are required.')
    doc = create_enquiry(e, u, 'manual')
    if b.get('claim'):
        doc = claim(doc['id'], u)
    return jsonify(enquiry=doc), 201


@app.get('/api/enquiries/export.csv')
def export_csv():
    require_admin()
    lst = sorted(store.all('enquiries'), key=lambda e: e['createdAt'])
    cols = ['ref', 'createdAt', 'typeLabel', 'status', 'assigneeName', 'claimedAt', 'name', 'org', 'phone', 'email', 'city', 'interest', 'preferredTime', 'followUpAt', 'source', 'message']

    def safe(v):
        s = '' if v is None else str(v)
        return "'" + s if re.match(r'^[=+\-@]', s) else s
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(cols)
    for e in lst:
        w.writerow([safe(e.get(c)) for c in cols])
    resp = make_response('﻿' + buf.getvalue())
    resp.headers['Content-Type'] = 'text/csv; charset=utf-8'
    resp.headers['Content-Disposition'] = f'attachment; filename="motamax-enquiries-{datetime.now().strftime("%Y-%m-%d")}.csv"'
    return resp


@app.get('/api/enquiries/<eid>')
def get_enquiry(eid):
    u = require_crm()
    e = store.get('enquiries', eid)
    if not e or not can_see(u, e):
        raise ApiError(404, 'Enquiry not found')
    return jsonify(enquiry=e)


def claim(eid, u):
    conflict = {}

    def fn(d):
        if d.get('assigneeId') and d['assigneeId'] != u['id']:
            conflict['by'] = d.get('assigneeName')
            return None
        if d.get('assigneeId') == u['id']:
            return d
        d.update(assigneeId=u['id'], assigneeName=u['name'], claimedAt=now(), updatedAt=now())
        d['history'].append({'at': now(), 'by': u['id'], 'byName': u['name'], 'action': 'claimed', 'note': f"Taken into {u['name']}'s bucket"})
        return d
    doc = store.update('enquiries', eid, fn)
    if conflict:
        raise ApiError(409, f"Already taken by {conflict['by']}.")
    if not doc:
        raise ApiError(404, 'Enquiry not found')
    return doc


@app.post('/api/enquiries/<eid>/claim')
def claim_route(eid):
    return jsonify(enquiry=claim(eid, require_crm()))


@app.post('/api/enquiries/<eid>/release')
def release(eid):
    u = require_crm()
    denied = {}

    def fn(d):
        if not can_edit(u, d):
            denied['x'] = True
            return None
        if not d.get('assigneeId'):
            return d
        d['history'].append({'at': now(), 'by': u['id'], 'byName': u['name'], 'action': 'released', 'note': f"Returned to open pool from {d['assigneeName']}'s bucket"})
        d.update(assigneeId=None, assigneeName=None, claimedAt=None, updatedAt=now())
        return d
    doc = store.update('enquiries', eid, fn)
    if denied:
        raise ApiError(403, 'Only the owner or an admin can release this enquiry.')
    if not doc:
        raise ApiError(404, 'Enquiry not found')
    return jsonify(enquiry=doc)


@app.post('/api/enquiries/<eid>/assign')
def assign(eid):
    u = require_admin()
    target = store.get('users', str(body().get('userId') or ''))
    if not target or not target.get('active'):
        raise ApiError(400, 'Choose an active user.')

    def fn(d):
        was = f" (was {d['assigneeName']})" if d.get('assigneeName') else ''
        d['history'].append({'at': now(), 'by': u['id'], 'byName': u['name'], 'action': 'assigned', 'note': f"Assigned to {target['name']}{was}"})
        d.update(assigneeId=target['id'], assigneeName=target['name'], claimedAt=now(), updatedAt=now())
        return d
    doc = store.update('enquiries', eid, fn)
    if not doc:
        raise ApiError(404, 'Enquiry not found')
    return jsonify(enquiry=doc)


@app.patch('/api/enquiries/<eid>')
def update_enquiry(eid):
    u = require_crm()
    b = body()
    denied = {}

    def fn(d):
        if not can_edit(u, d):
            denied['x'] = True
            return None
        note = clean_multiline(b.get('note'), 2000)
        entry = {'at': now(), 'by': u['id'], 'byName': u['name'], 'action': 'updated'}
        if b.get('status') in STATUSES and b['status'] != d['status']:
            entry.update(action='status', **{'from': d['status'], 'to': b['status']})
            if not d.get('firstContactAt') and b['status'] != 'new':
                d['firstContactAt'] = now()
            d['status'] = b['status']
        if 'followUpAt' in b:
            d['followUpAt'] = parse_iso(b['followUpAt']).astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z') if b['followUpAt'] else None
        if b.get('priority') in ('low', 'normal', 'high'):
            d['priority'] = b['priority']
        if note:
            entry['note'] = note
        if entry['action'] == 'updated' and not note and 'followUpAt' not in b and not b.get('priority'):
            return d
        if b.get('followUpAt'):
            ist = parse_iso(b['followUpAt']).astimezone(timezone(timedelta(hours=5, minutes=30)))
            entry['note'] = ' · '.join(x for x in [entry.get('note'), 'Follow-up on ' + ist.strftime('%d %b %Y, %I:%M %p')] if x)
        d['history'].append(entry)
        d['updatedAt'] = now()
        return d
    doc = store.update('enquiries', eid, fn)
    if denied:
        raise ApiError(403, 'Take this enquiry into your bucket before updating it.')
    if not doc:
        raise ApiError(404, 'Enquiry not found')
    return jsonify(enquiry=doc)


@app.delete('/api/enquiries/<eid>')
def delete_enquiry(eid):
    require_admin()
    store.remove('enquiries', eid)
    return jsonify(ok=True)


@app.post('/api/enquiries/<eid>/email')
def email_enquiry(eid):
    u = require_crm()
    e = store.get('enquiries', eid)
    if not e or not can_see(u, e):
        raise ApiError(404, 'Enquiry not found')
    if not can_edit(u, e):
        raise ApiError(403, 'Take this enquiry into your bucket before emailing.')
    b = body()
    to = clean(b.get('to') or e.get('email'), 160)
    subject = clean(b.get('subject'), 200)
    text = clean_multiline(b.get('body'), 8000)
    attach = bool(b.get('attachBrochure'))
    if not is_email(to):
        raise ApiError(400, 'This enquiry has no valid email address.')
    if not subject or not text:
        raise ApiError(400, 'Subject and message are required.')
    try:
        r = mailer.send(store, to, subject, text, attach_brochure=attach, sender_name=u['name'], reply_to=u.get('email') or None)
    except mailer.MailError as ex:
        if ex.status == 400:
            raise
        log_email(e['id'], {'by': u['id'], 'byName': u['name'], 'to': to, 'subject': subject, 'attachBrochure': attach, 'ok': False, 'error': str(ex)})
        raise ApiError(502, 'Email could not be sent: ' + str(ex))
    log_email(e['id'], {'by': u['id'], 'byName': u['name'], 'to': to, 'subject': subject, 'attachBrochure': attach, 'ok': True, 'savedToSent': r['savedToSent']})
    if e['status'] == 'new':
        def fn(d):
            d['status'] = 'contacted'
            d['firstContactAt'] = d.get('firstContactAt') or now()
            d['history'].append({'at': now(), 'by': u['id'], 'byName': u['name'], 'action': 'status', 'from': 'new', 'to': 'contacted', 'note': 'Auto-updated after email'})
            return d
        store.update('enquiries', e['id'], fn)
    return jsonify(ok=True, savedToSent=r['savedToSent'], imapError=r['imapError'], enquiry=store.get('enquiries', e['id']))


# ---------------- stats ----------------
def build_stats(lst, users):
    by_status = {s: 0 for s in STATUSES}
    by_type = {t: 0 for t in TYPES}
    for e in lst:
        by_status[e['status']] = by_status.get(e['status'], 0) + 1
        by_type[e['type']] = by_type.get(e['type'], 0) + 1
    won, lost = by_status['won'], by_status['lost']
    days = 30
    start = datetime.now().astimezone().replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=days - 1)
    trend = [{'date': (start + timedelta(days=i)).strftime('%Y-%m-%d'), 'created': 0, 'won': 0} for i in range(days)]

    def idx(iso):
        return int((parse_iso(iso) - start).total_seconds() // 86400)
    for e in lst:
        i = idx(e['createdAt'])
        if 0 <= i < days:
            trend[i]['created'] += 1
        w = next((h for h in e.get('history', []) if h.get('action') == 'status' and h.get('to') == 'won'), None)
        if w:
            j = idx(w['at'])
            if 0 <= j < days:
                trend[j]['won'] += 1
    nowdt = datetime.now(timezone.utc)

    def due(e):
        return e.get('followUpAt') and e['status'] not in CLOSED and parse_iso(e['followUpAt']) <= nowdt
    by_user = []
    for u in users:
        mine = [e for e in lst if e.get('assigneeId') == u['id']]
        if u['role'] != 'telecaller' and not mine:
            continue
        st = {s: sum(1 for e in mine if e['status'] == s) for s in STATUSES}
        resp = [(parse_iso(e['firstContactAt']) - parse_iso(e['claimedAt'])).total_seconds() / 3600 for e in mine if e.get('firstContactAt') and e.get('claimedAt')]
        resp = [h for h in resp if h >= 0]
        closed = st['won'] + st['lost']
        by_user.append({'id': u['id'], 'name': u['name'], 'role': u['role'], 'active': u['active'], 'total': len(mine), 'open': len(mine) - closed, 'byStatus': st,
                        'conversion': round(st['won'] / closed * 100) if closed else None,
                        'avgFirstResponseHrs': round(sum(resp) / len(resp), 1) if resp else None, 'followUpsDue': sum(1 for e in mine if due(e))})
    recent = []
    for e in lst:
        for h in e.get('history', []):
            if h.get('action') in ('claimed', 'assigned', 'released', 'status'):
                recent.append({**h, 'ref': e['ref'], 'enquiryId': e['id'], 'name': e['name'], 'currentStatus': e['status'], 'assigneeName': e.get('assigneeName')})
    recent.sort(key=lambda h: h['at'], reverse=True)
    return {
        'totals': {'total': len(lst), 'unassigned': sum(1 for e in lst if not e.get('assigneeId') and e['status'] not in CLOSED),
                   'inProgress': sum(1 for e in lst if e.get('assigneeId') and e['status'] not in CLOSED), 'won': won, 'lost': lost,
                   'conversion': round(won / (won + lost) * 100) if won + lost else None, 'followUpsDue': sum(1 for e in lst if due(e))},
        'byStatus': by_status, 'byType': by_type, 'typeLabels': TYPES, 'trend': trend, 'byUser': by_user, 'recent': recent[:20],
    }


@app.get('/api/stats')
def stats():
    u = require_crm()
    all_e = store.all('enquiries')
    if u['role'] == 'admin':
        return jsonify(build_stats(all_e, store.all('users')))
    s = build_stats([e for e in all_e if e.get('assigneeId') == u['id']], [u])
    s['totals']['unassigned'] = sum(1 for e in all_e if not e.get('assigneeId') and e['status'] not in CLOSED)
    return jsonify(s)


@app.get('/api/meta')
def meta():
    require_crm()
    return jsonify(statuses=STATUSES, types=TYPES)


# ---------------- users ----------------
@app.get('/api/users')
def list_users():
    u = require_user()
    users = sorted(store.all('users'), key=lambda x: x['name'].lower())
    if u['role'] == 'admin':
        return jsonify(users=[public_user(x) for x in users])
    if u['role'] == 'client':
        return jsonify(users=[])
    return jsonify(users=[{'id': x['id'], 'name': x['name'], 'role': x['role']} for x in users if x.get('active')])


def can_manage(actor, target):
    """Super admins: anyone except the owner account (the one from the environment), which only manages itself.
    Admins: tele-callers, field engineers and clients."""
    if target.get('owner') or (target.get('superAdmin') and not actor.get('superAdmin')):
        return actor['id'] == target['id']
    if actor.get('superAdmin'):
        return True
    return target['role'] in ('telecaller', 'engineer', 'client') or actor['id'] == target['id']


def release_open_enquiries(user_doc, actor, reason):
    released = 0
    for e in store.all('enquiries'):
        if e.get('assigneeId') != user_doc['id'] or e['status'] in CLOSED:
            continue

        def rel(d):
            d['history'].append({'at': now(), 'by': actor['id'], 'byName': actor['name'], 'action': 'released', 'note': f"Returned to open pool - {user_doc['name']} {reason}"})
            d.update(assigneeId=None, assigneeName=None, claimedAt=None, updatedAt=now())
            return d
        store.update('enquiries', e['id'], rel)
        released += 1
    return released


@app.post('/api/users')
def create_user():
    actor = require_admin()
    b = body()
    email = clean(b.get('email'), 160).lower()
    username = clean_username(b.get('username'))
    field = b.get('role') in FIELD_ROLES
    if field:
        # clients and field engineers log in with their email or mobile number
        if not email:
            raise ApiError(400, 'Email is required.')
        username = phone10(b.get('phone'))
        if not username:
            raise ApiError(400, 'Enter a 10-digit mobile number.')
    if not clean(b.get('name')):
        raise ApiError(400, 'Name is required.')
    if not username and not email:
        raise ApiError(400, 'Give the user a username or an email to log in with.')
    if username and not is_username(username):
        raise ApiError(400, 'Username: 3-32 characters, letters, numbers, dot, dash or underscore.')
    if email and not is_email(email):
        raise ApiError(400, 'Please enter a valid email address.')
    if len(str(b.get('password') or '')) < 8:
        raise ApiError(400, 'Password must be at least 8 characters.')
    if b.get('role') == 'admin' and not actor.get('superAdmin'):
        raise ApiError(403, 'Only the super admin can create admin accounts.')
    allu = store.all('users')
    if username and any(x.get('username') == username or x.get('email') == username for x in allu):
        raise ApiError(409, 'A login with this mobile number already exists.' if field else 'This username is already taken.')
    if email and any(x.get('email') == email or x.get('username') == email for x in allu):
        raise ApiError(409, 'A user with this email already exists.')
    role = b.get('role') if b.get('role') in ROLES else 'telecaller'
    if role == 'client' and not clean(b.get('company')):
        raise ApiError(400, 'Company name is required for a client.')
    u = {'id': sec.new_id(), 'name': clean(b['name'], 120), 'username': username, 'email': email, 'phone': clean(b.get('phone'), 40),
         'role': role, 'active': True, 'passHash': sec.hash_password(b['password']), 'createdAt': now(), 'createdBy': actor['name'],
         **profile_from(b)}
    store.insert('users', u)
    return jsonify(user=public_user(u)), 201


IMPORT_FIELDS = ('company', 'name', 'phone', 'email', *PROFILE, *PROFILE_MULTI)


@app.post('/api/users/import')
def import_clients():
    """Bulk add / update client logins from a spreadsheet. rows: [{company, name, phone, email, ..., level1, level2}].
    dryRun only checks. A client whose mobile number or email already exists is updated, not duplicated."""
    actor = require_admin()
    b = body()
    rows = b.get('rows') or []
    if not isinstance(rows, list) or not rows:
        raise ApiError(400, 'No rows to import.')
    if len(rows) > 1000:
        raise ApiError(400, 'Import at most 1000 clients at a time.')
    dry = bool(b.get('dryRun'))
    users = store.all('users')
    engs = [x for x in users if x['role'] in ('engineer', 'admin') and x.get('active')]

    def find_engs(txt):
        ids, bad = [], []
        for part in re.split(r'[;,/\n]+', str(txt or '')):
            p = part.strip().lower()
            if not p:
                continue
            m = next((e for e in engs if (phone10(p) and phone10(e.get('phone')) == phone10(p)) or (e.get('email') or '') == p
                      or e['name'].strip().lower() == p or (e.get('username') or '') == p), None)
            (ids.append(m['id']) if m else bad.append(part.strip()))
        return ids, bad

    results, seen, to_link = [], set(), []
    for i, r in enumerate(rows, 1):
        r = r if isinstance(r, dict) else {}
        res = {'row': i, 'company': clean(r.get('company'), 160), 'name': clean(r.get('name'), 120)}
        try:
            email = clean(r.get('email'), 160).lower()
            mob = phone10(r.get('phone'))
            if not res['company']:
                raise ApiError(400, 'Company name is missing.')
            if not res['name']:
                raise ApiError(400, 'Contact person is missing.')
            if not mob:
                raise ApiError(400, 'Mobile number must have 10 digits.')
            if not email or not is_email(email):
                raise ApiError(400, 'A valid email is required.')
            if mob in seen or email in seen:
                raise ApiError(400, 'Same mobile number or email as an earlier row.')
            seen.update([mob, email])
            data = {k: r[k] for k in IMPORT_FIELDS if k in r and r[k] not in (None, '')}
            l1, bad1 = find_engs(r.get('level1'))
            l2, bad2 = find_engs(r.get('level2'))
            if bad1 or bad2:
                raise ApiError(400, 'Engineer not found: ' + ', '.join(bad1 + bad2) + ' (use the engineer\'s mobile, email or exact name).')
            if l1:
                data['fixedEngineerIds'] = l1
            if l2:
                data['level2EngineerIds'] = l2
            prof = profile_from(data)
            same = [x for x in users if x.get('username') == mob or x.get('email') == email or x.get('username') == email]
            if any(x['role'] != 'client' for x in same):
                raise ApiError(409, 'This mobile number or email belongs to a staff or engineer login.')
            if len({x['id'] for x in same}) > 1:
                raise ApiError(409, 'The mobile number and email belong to two different clients.')
            res['action'] = 'update' if same else 'create'
            res['level1'] = [e['name'] for e in engs if e['id'] in l1]
            res['level2'] = [e['name'] for e in engs if e['id'] in l2]
            if not dry:
                fields = {'name': res['name'], 'phone': clean(r.get('phone'), 40), 'email': email, 'username': mob, **prof}
                if same:
                    doc = store.update('users', same[0]['id'], lambda d: {**d, **fields})
                else:
                    doc = {'id': sec.new_id(), 'role': 'client', 'active': True, 'createdAt': now(), 'createdBy': actor['name'],
                           'passHash': sec.hash_password(secrets.token_urlsafe(18)), **fields}
                    store.insert('users', doc)
                    users.append(doc)
                    to_link.append(doc)
                res['id'] = doc['id']
            res['ok'] = True
        except ApiError as ex:
            res['ok'], res['error'] = False, ex.message if hasattr(ex, 'message') else str(ex)
        results.append(res)
    out = {'results': results, 'created': sum(1 for x in results if x.get('ok') and x['action'] == 'create'),
           'updated': sum(1 for x in results if x.get('ok') and x['action'] == 'update'),
           'failed': sum(1 for x in results if not x.get('ok')), 'dryRun': dry, 'linksQueued': 0}
    if not dry and b.get('sendLinks') and to_link:
        base = request.host_url
        name = actor['name']

        def bg():
            for u in to_link:
                try:
                    send_reset_link(u, name, base)
                except Exception as ex:  # noqa: BLE001
                    app.logger.warning('Welcome email to %s failed: %s', u.get('email'), ex)
        threading.Thread(target=bg, daemon=True).start()
        out['linksQueued'] = len(to_link)
    return jsonify(out)


@app.patch('/api/users/<uid>')
def update_user(uid):
    admin = require_admin()
    b = body()
    target = store.get('users', uid)
    if not target:
        raise ApiError(404, 'User not found')
    if not can_manage(admin, target):
        raise ApiError(403, 'The super admin account can only be changed by the super admin.' if target.get('superAdmin') else 'Only the super admin can manage admin accounts.')
    if target.get('superAdmin') and (b.get('active') is False or (b.get('role') and b['role'] != 'admin')):
        raise ApiError(400, 'The super admin cannot be suspended or demoted.')
    if uid == admin['id'] and (b.get('active') is False or (b.get('role') and b['role'] != 'admin')):
        raise ApiError(400, 'You cannot deactivate or demote your own account.')
    if b.get('role') == 'admin' and target['role'] != 'admin' and not admin.get('superAdmin'):
        raise ApiError(403, 'Only the super admin can make someone an admin.')
    if b.get('password') is not None and len(str(b['password'])) < 8:
        raise ApiError(400, 'Password must be at least 8 characters.')
    if 'superAdmin' in b:
        if not admin.get('superAdmin'):
            raise ApiError(403, 'Only a super admin can grant super admin.')
        if target.get('owner') or uid == admin['id']:
            raise ApiError(400, 'This account keeps its super admin rights.')
        if b['superAdmin'] and (target['role'] != 'admin' and b.get('role') != 'admin'):
            raise ApiError(400, 'Only admins can be made super admin.')
    prof = profile_from(b)
    lc = lambda v: clean(v, 160).lower()  # noqa: E731
    new_role = b.get('role') if b.get('role') in ROLES and not target.get('superAdmin') else target['role']
    field_user = new_role in FIELD_ROLES
    if field_user:
        # clients and field engineers log in with their email or mobile number
        if not (lc(b['email']) if 'email' in b else target.get('email')):
            raise ApiError(400, 'Email is required.')
        b['username'] = phone10(b['phone'] if 'phone' in b else target.get('phone'))
        if not b['username']:
            raise ApiError(400, 'Enter a 10-digit mobile number.')
    if b.get('email') and not is_email(lc(b['email'])):
        raise ApiError(400, 'Please enter a valid email address.')
    if b.get('username') and not is_username(clean_username(b['username'])):
        raise ApiError(400, 'Username: 3-32 characters, letters, numbers, dot, dash or underscore.')
    others = [x for x in store.all('users') if x['id'] != uid]
    if b.get('username') and any(x.get('username') == clean_username(b['username']) or x.get('email') == clean_username(b['username']) for x in others):
        raise ApiError(409, 'A login with this mobile number already exists.' if field_user else 'This username is already taken.')
    if b.get('email') and any(x.get('email') == lc(b['email']) or x.get('username') == lc(b['email']) for x in others):
        raise ApiError(409, 'A user with this email already exists.')

    def fn(u):
        if b.get('name'):
            u['name'] = clean(b['name'], 120)
        if 'phone' in b:
            u['phone'] = clean(b['phone'], 40)
        if 'username' in b:
            u['username'] = clean_username(b['username'])
        if 'email' in b:
            u['email'] = lc(b['email'])
        if not u.get('username') and not u.get('email'):
            return None
        if b.get('role') in ROLES and not u.get('superAdmin'):
            u['role'] = b['role']
        if isinstance(b.get('active'), bool) and b['active'] != u['active'] and not u.get('superAdmin'):
            u['active'] = b['active']
            u['suspendedAt'] = None if b['active'] else now()
            u['suspendedBy'] = None if b['active'] else admin['name']
        if b.get('password'):
            u['passHash'] = sec.hash_password(b['password'])
        u.update(prof)
        if 'superAdmin' in b and not u.get('owner'):
            u['superAdmin'] = bool(b['superAdmin']) and u['role'] == 'admin'
        if u['role'] != 'admin':
            u['superAdmin'] = False
        return u
    doc = store.update('users', uid, fn)
    if not doc:
        raise ApiError(400, 'The user would be left without a username or email.')
    released = release_open_enquiries(doc, admin, 'was suspended') if b.get('active') is False and b.get('releaseOpen') else 0
    return jsonify(user=public_user(doc), released=released)


@app.delete('/api/users/<uid>')
def delete_user(uid):
    actor = require_admin()
    if not actor.get('superAdmin'):
        raise ApiError(403, 'Only the super admin can delete users.')
    target = store.get('users', uid)
    if not target:
        raise ApiError(404, 'User not found')
    if target.get('superAdmin') or uid == actor['id']:
        raise ApiError(400, 'A super admin cannot be deleted. Remove the super admin rights first.')
    released = release_open_enquiries(target, actor, 'was deleted')
    store.remove('users', uid)
    return jsonify(ok=True, released=released)


@app.post('/api/users/<uid>/reset-link')
def user_reset_link(uid):
    actor = require_admin()
    target = store.get('users', uid)
    if not target:
        raise ApiError(404, 'User not found')
    if not can_manage(actor, target):
        raise ApiError(403, 'You cannot manage this account.')
    if not target.get('active'):
        raise ApiError(400, 'Reactivate the account first.')
    sent, link = send_reset_link(target, actor['name'])
    return jsonify(ok=True, sent=sent, to=target.get('email') if sent else None, link=None if sent else link)


# ---------------- media ----------------
@app.get('/api/media')
def list_media():
    require_admin()
    return jsonify(slots=[media.describe(s) for s in media.registry()])


@app.put('/api/media')
def upload_media():
    require_admin()
    slot = media.find_slot(request.args.get('path'))
    if not slot:
        raise ApiError(404, 'Unknown media item')
    data = request.get_data(cache=False)
    if not data:
        raise ApiError(400, 'Empty file')
    return jsonify(slot=media.save(slot, data))


@app.delete('/api/media')
def restore_media():
    require_admin()
    slot = media.find_slot(request.args.get('path'))
    if not slot:
        raise ApiError(404, 'Unknown media item')
    return jsonify(slot=media.restore(slot))


# ---------------- site settings (loader, badges) + visitor counter ----------------
LOADER_STYLES = ['orbit', 'pulse', 'curtain', 'progress', 'ripple', 'flip', 'typewriter', 'tiles', 'particles', 'spotlight', 'zoom-nav']
LOGO_ANIMS = ['spin-in', 'bounce', 'flip-y', 'heartbeat', 'glow', 'swing', 'blur-in', 'float', 'shimmer', 'elastic']
FREQUENCIES = ['always', 'session', 'off']
BADGE_POSITIONS = ['footer', 'contact', 'float-left', 'float-right', 'hidden']
# retired spots (home hero, page banners, the CTA band) now mean hidden
LEGACY_POSITIONS = {'hero': 'hidden', 'banner': 'hidden', 'cta': 'hidden'}
DEFAULT_SITE = {
    'loader': {'style': 'zoom-nav', 'logoAnim': 'elastic', 'frequency': 'session', 'minMs': 1400},
    'badges': [
        {'id': 'badge-1', 'label': 'Services emblem (gold)', 'position': 'hidden', 'source': 'badge', 'enabled': True},
        {'id': 'badge-2', 'label': 'Solution Architect badge', 'position': 'footer', 'source': 'badge', 'enabled': True},
    ],
    'showVisitors': True,
}


def load_site():
    doc = store.get('settings', 'site') or {}
    loader = {**DEFAULT_SITE['loader'], **(doc.get('loader') or {})}
    saved = {b['id']: b for b in (doc.get('badges') or []) if isinstance(b, dict) and b.get('id')}
    badges = [{**b, **{k: v for k, v in saved.get(b['id'], {}).items() if k in ('position', 'source', 'enabled')}} for b in DEFAULT_SITE['badges']]
    for b in badges:
        b['position'] = LEGACY_POSITIONS.get(b['position'], b['position'])
    return {'loader': loader, 'badges': badges, 'showVisitors': doc.get('showVisitors', DEFAULT_SITE['showVisitors']),
            'maxtapScreens': bool(doc.get('maxtapScreens', False))}


# ---------- social media links (super admin) ----------
SOCIAL_NETWORKS = ['facebook', 'x', 'instagram', 'linkedin', 'youtube', 'whatsapp', 'telegram', 'pinterest', 'threads', 'maps', 'email', 'phone', 'website']
DEFAULT_SOCIAL = {
    'links': [
        {'id': 'facebook', 'network': 'facebook', 'url': 'https://www.facebook.com/', 'label': 'Facebook — Motamax India', 'enabled': True, 'footer': True, 'contact': True},
        {'id': 'x', 'network': 'x', 'url': 'https://x.com/Motamax_bbsr', 'label': 'X — @Motamax_bbsr', 'enabled': True, 'footer': True, 'contact': True},
        {'id': 'whatsapp', 'network': 'whatsapp', 'url': 'https://wa.me/919938041356', 'label': 'WhatsApp', 'enabled': True, 'footer': True, 'contact': True},
    ],
    'chat': {'enabled': True, 'number': '919938041356', 'message': 'Hello Motamax, I have an enquiry.'},
}
SOCIAL_URL = re.compile(r'^(https?://[^\s<>\x22\x27`]+\.[^\s<>\x22\x27`]+|mailto:[^\s<>\x22\x27`@]+@[^\s<>\x22\x27`]+|tel:\+?[\d-]{6,20})$', re.I)


def social_url(network, raw):
    s = str(raw or '').strip()
    digits = re.sub(r'\D', '', s)
    if network == 'email' and '@' in s and not s.lower().startswith('mailto:'):
        s = 'mailto:' + s
    elif network == 'phone' and not s.lower().startswith('tel:') and 6 <= len(digits) <= 15:
        s = 'tel:+' + ('91' + digits if len(digits) == 10 else digits)
    elif network == 'whatsapp' and re.fullmatch(r'[\d\s+()-]{8,}', s):
        s = 'https://wa.me/' + ('91' + digits if len(digits) == 10 else digits)
    elif s and not re.match(r'^[a-z][a-z0-9+.-]*:', s, re.I):
        s = 'https://' + s.lstrip('/')
    return s if len(s) <= 500 and SOCIAL_URL.match(s) else None


def load_social():
    doc = store.get('settings', 'social')
    if not doc:
        return {k: (list(v) if isinstance(v, list) else dict(v)) for k, v in DEFAULT_SOCIAL.items()}
    return {'links': doc.get('links') or [], 'chat': {**DEFAULT_SOCIAL['chat'], **(doc.get('chat') or {})}}


@app.put('/api/social')
def put_social():
    u = require_admin()
    if not u.get('superAdmin'):
        raise ApiError(403, 'Only the super admin can change social media links.')
    b = body()
    links, seen = [], set()
    for i, x in enumerate((b.get('links') or [])[:30]):
        if not isinstance(x, dict):
            continue
        network = x.get('network') if x.get('network') in SOCIAL_NETWORKS else 'website'
        url = social_url(network, x.get('url'))
        if not url:
            raise ApiError(400, f'Link {i + 1}: enter a valid address (https://…, an email or a phone number).')
        lid = re.sub(r'[^a-zA-Z0-9_-]', '', str(x.get('id') or ''))[:24]
        if not lid or lid in seen:
            lid = sec.new_id()[:12]
        seen.add(lid)
        links.append({'id': lid, 'network': network, 'url': url, 'label': clean(x.get('label'), 60),
                      'enabled': bool(x.get('enabled', True)), 'footer': bool(x.get('footer', True)), 'contact': bool(x.get('contact', True))})
    c = b.get('chat') or {}
    number = re.sub(r'\D', '', str(c.get('number') or ''))
    if len(number) == 10:
        number = '91' + number
    if c.get('enabled') and not 8 <= len(number) <= 15:
        raise ApiError(400, 'Floating chat button: enter a WhatsApp number with country code.')
    doc = {'id': 'social', 'links': links,
           'chat': {'enabled': bool(c.get('enabled')), 'number': number, 'message': clean(c.get('message'), 200)}}
    if store.get('settings', 'social'):
        store.update('settings', 'social', lambda _: doc)
    else:
        store.insert('settings', doc)
    return jsonify(load_social())


def visitor_counts():
    v = store.get('settings', 'visitors') or {}
    today = datetime.now().strftime('%Y-%m-%d')
    return {'total': v.get('unique', 0), 'pageviews': v.get('pageviews', 0), 'today': (v.get('days') or {}).get(today, 0)}


@app.get('/api/site')
def get_site():
    s = load_site()
    resp = jsonify({**s, 'social': load_social(), 'visitors': visitor_counts() if s['showVisitors'] else None,
                    'options': {'styles': LOADER_STYLES, 'logoAnims': LOGO_ANIMS, 'frequencies': FREQUENCIES, 'positions': BADGE_POSITIONS}})
    resp.headers['Cache-Control'] = 'no-cache'
    return resp


@app.put('/api/site')
def put_site():
    u = require_admin()
    if not u.get('superAdmin'):
        raise ApiError(403, 'Only the super admin can change site appearance.')
    b = body()
    cur = load_site()
    loader = dict(cur['loader'])
    lb = b.get('loader') or {}
    if lb.get('style') in LOADER_STYLES:
        loader['style'] = lb['style']
    if lb.get('logoAnim') in LOGO_ANIMS:
        loader['logoAnim'] = lb['logoAnim']
    if lb.get('frequency') in FREQUENCIES:
        loader['frequency'] = lb['frequency']
    if 'minMs' in lb:
        try:
            loader['minMs'] = max(600, min(6000, int(lb['minMs'])))
        except (TypeError, ValueError):
            pass
    badges = []
    incoming = {x.get('id'): x for x in (b.get('badges') or []) if isinstance(x, dict)}
    for bd in cur['badges']:
        nb = dict(bd)
        x = incoming.get(bd['id'], {})
        if x.get('position') in BADGE_POSITIONS:
            nb['position'] = x['position']
        if x.get('source') in ('badge', 'logo'):
            nb['source'] = x['source']
        if isinstance(x.get('enabled'), bool):
            nb['enabled'] = x['enabled']
        badges.append(nb)
    doc = {'id': 'site', 'loader': loader, 'badges': [{k: v for k, v in x.items() if k in ('id', 'position', 'source', 'enabled')} for x in badges],
           'showVisitors': bool(b.get('showVisitors', cur['showVisitors'])),
           'maxtapScreens': bool(b.get('maxtapScreens', cur['maxtapScreens']))}
    if store.get('settings', 'site'):
        store.update('settings', 'site', lambda _: doc)
    else:
        store.insert('settings', doc)
    return jsonify(load_site())


BOT_RE = re.compile(r'bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|curl|wget|python-requests', re.I)


@app.post('/api/visit')
def visit():
    rate_limit('visit', 60, 60)
    ua = request.headers.get('User-Agent', '')
    if not ua or BOT_RE.search(ua):
        return jsonify(visitor_counts())
    new_visitor = not request.cookies.get('mmx_vid')
    today = datetime.now().strftime('%Y-%m-%d')

    def bump(d):
        d['pageviews'] = d.get('pageviews', 0) + 1
        if new_visitor:
            d['unique'] = d.get('unique', 0) + 1
            days = d.setdefault('days', {})
            days[today] = days.get(today, 0) + 1
            for k in sorted(days)[:-90]:  # keep 90 days
                days.pop(k, None)
        return d
    if not store.get('settings', 'visitors'):
        try:
            store.insert('settings', {'id': 'visitors', 'unique': 0, 'pageviews': 0, 'days': {}})
        except Exception:  # noqa: BLE001 - created concurrently
            pass
    store.update('settings', 'visitors', bump)
    vid = request.cookies.get('mmx_vid') or sec.new_id()
    activity.record_visit(store, request, vid, new_visitor, body(), current_user())
    resp = make_response(jsonify(visitor_counts()))
    if new_visitor:
        resp.set_cookie('mmx_vid', vid, max_age=60 * 60 * 24 * 365, httponly=True, samesite='Lax',
                        secure=request.is_secure or request.headers.get('X-Forwarded-Proto') == 'https', path='/')
    return resp


# ---------------- activity (admins) ----------------
@app.get('/api/activity')
def get_activity():
    require_admin()
    seen_cut = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat(timespec='seconds').replace('+00:00', 'Z')
    users = []
    for u in sorted(store.all('users'), key=lambda x: x.get('lastSeenAt') or x.get('lastLoginAt') or '', reverse=True):
        users.append({**public_user(u), 'lastLogin': u.get('lastLogin'), 'lastSeenAt': u.get('lastSeenAt'),
                      'loginCount': u.get('loginCount', 0), 'online': (u.get('lastSeenAt') or '') >= seen_cut})
    # entries recorded before location lookup existed get it now (local database, fast)
    with_geo = lambda xs: [x if 'geo' in x else {**x, 'geo': geoip.locate(x.get('ip') or '')} for x in xs]  # noqa: E731
    logins = with_geo((store.get('settings', 'loginlog') or {}).get('events') or [])
    visits = with_geo((store.get('settings', 'visitlog') or {}).get('visits') or [])
    for u in users:
        if u.get('lastLogin') and 'geo' not in u['lastLogin']:
            u['lastLogin'] = {**u['lastLogin'], 'geo': geoip.locate(u['lastLogin'].get('ip') or '')}
    # name each visitor where we know who it is: an enquiry sent from that browser
    known = {}
    for e in sorted(store.all('enquiries'), key=lambda x: x.get('createdAt') or ''):
        if e.get('visitorId'):
            known[e['visitorId']] = {'name': e.get('name') or '', 'enquiryId': e['id'], 'ref': e.get('ref'), 'org': e.get('org') or ''}
    counts = {}
    for v in visits:
        counts[v.get('vid')] = counts.get(v.get('vid'), 0) + 1
    recent = []
    for v in visits[-400:][::-1]:
        x = dict(v)
        x['views'] = counts.get(v.get('vid'), 1)
        if not x.get('name') and v.get('vid') in known:
            x.update({'name': known[v['vid']]['name'], 'enquiry': known[v['vid']]})
        recent.append(x)
    resp = jsonify(users=users, logins=logins[-300:][::-1], visits=recent, summary=activity.summary(visits), geo=os.path.exists(geoip.GEO_FILE))
    resp.headers['Cache-Control'] = 'no-store'
    return resp


# ---------------- mail settings ----------------
@app.get('/api/settings/mail')
def get_mail():
    u = require_user()
    s = mailer.load_settings(store)
    if u['role'] != 'admin':
        return jsonify(configured=mailer.is_configured(s))
    return jsonify(mailer.public_settings(s))


@app.put('/api/settings/mail')
def put_mail():
    require_admin()
    return jsonify(mailer.public_settings(mailer.save_settings(store, body())))


@app.post('/api/settings/mail/test')
def test_mail():
    u = require_admin()
    v = mailer.verify(store)
    to = clean(body().get('to') or u.get('email'), 160)
    sent = mailer.send(store, to, 'Motamax portal — test email', 'This is a test email from the Motamax enquiry portal.\n\nIf you can read this, SMTP is working.', sender_name=u['name']) if is_email(to) else None
    return jsonify(ok=True, **v, sentTo=to if sent else None, savedToSent=bool(sent and sent['savedToSent']), imapError=sent['imapError'] if sent else None)


# ---------------- complaints (service tickets) ----------------
# ---------------- complaint mailbox (maxtap@) ----------------
@app.get('/api/complaints/mail')
def get_cmail():
    require_admin()
    return jsonify(mailer.public_settings(mailer.load_settings(store, 'mail-complaints')))


@app.put('/api/complaints/mail')
def put_cmail():
    require_admin()
    return jsonify(mailer.public_settings(mailer.save_settings(store, body(), 'mail-complaints')))


@app.post('/api/complaints/mail/test')
def test_cmail():
    u = require_admin()
    v = mailer.verify(store, 'mail-complaints')
    to = clean(body().get('to') or u.get('email'), 160)
    sent = mailer.send(store, to, 'Motamax service desk — test email', 'This is a test email from the Motamax complaint system.\n\nComplaint notifications will be sent from this mailbox.', key='mail-complaints') if is_email(to) else None
    return jsonify(ok=True, **v, sentTo=to if sent else None, savedToSent=bool(sent and sent['savedToSent']), imapError=sent['imapError'] if sent else None)


def complaint_mail_messages(event, c, actor, cfg, link):
    """[(to, subject, text)] for one complaint event: client side, engineer(s) and the service desk copy."""
    sla = ((store.get('settings', 'complaints') or {}).get('sla') or {}).get(c['priority']) or complaints.DEFAULT_SLA[c['priority']]
    pri = complaints.PRIORITY_LABEL.get(c['priority'], c['priority'])
    users = {x['id']: x for x in store.all('users')}
    client = users.get(c.get('clientId')) if c.get('clientId') else None
    eng = users.get(c.get('engineerId')) if c.get('engineerId') else None
    facts = (f"Complaint no.: {c['ref']}\nComplaint: {c.get('type') or c['title']}\n" + (f"Details: {c['title']}\n" if c.get('type') and c['title'] != c['type'] else '')
             + f"Customer: {c['customer']}{' — ' + c['site'] if c.get('site') else ''}\nSystem: {c.get('category') or ''} {c.get('assetName') or ''}\nPriority: {pri}\n")
    eng_line = f"{eng['name']}{' · ' + eng['phone'] if eng and eng.get('phone') else ''}" if eng else ''
    client_txt = {
        'registered': (f"Complaint {c['ref']} registered", f"Your complaint has been registered.\n\n{facts}Registered: {complaints.fmt_ist(c['reportedAt'])}\n\n"
                       f"Our target: response within {sla['response']:g} h and resolution within {sla['resolve']:g} h.\nWe will share the engineer details as soon as one is assigned."),
        'assigned': (f"Engineer assigned to complaint {c['ref']}", f"An engineer has been assigned to your complaint.\n\n{facts}Engineer: {eng_line}\n"
                     + (f"Planned visit: {complaints.fmt_ist(c['plannedAt'])}\n" if c.get('plannedAt') else '')),
        'resolved': (f"Complaint {c['ref']} resolved", f"Your complaint has been resolved.\n\n{facts}Action taken: {c.get('actionTaken') or ''}\nResolved: {complaints.fmt_ist(c.get('resolvedAt'))}\n\n"
                     "Please confirm in the portal (Confirm & close) or reply to this email if the problem is not fixed."),
        'closed': (f"Complaint {c['ref']} closed", f"Your complaint has been closed. Thank you for confirming.\n\n{facts}" + (f"Rating: {c['rating']}/5\n" if c.get('rating') else '')),
    }.get(event)
    esc = (c.get('escalations') or [{}])[-1]
    eng_txt = {
        'assigned': (f"Complaint {c['ref']} assigned to you — {c['customer']}", f"Complaint {c['ref']} has been assigned to you by {actor['name']}.\n\n{facts}"
                     f"Contact: {c.get('contactName') or ''} {c.get('contactPhone') or ''}\nAddress: {c.get('address') or ''}\n"
                     f"Description: {c.get('description') or '—'}\n\nPlease acknowledge and plan the visit."),
        'resolved': (f"Complaint {c['ref']} marked resolved", f"Complaint {c['ref']} was marked resolved by {actor['name']}.\n\n{facts}"),
        'closed': (f"Complaint {c['ref']} closed", f"Complaint {c['ref']} has been closed by {actor['name']}.\n\n{facts}" + (f"Customer rating: {c['rating']}/5\n" if c.get('rating') else '')),
        'escalated': (f"Escalated (Level {esc.get('level', 2)}): complaint {c['ref']} — {c['customer']}",
                      f"Complaint {c['ref']} has been escalated to Level {esc.get('level', 2)} by {actor['name']}.\n\nReason: {esc.get('note') or ''}\n\n{facts}"
                      f"Engineer on it: {eng_line or 'not assigned'}\nContact: {c.get('contactName') or ''} {c.get('contactPhone') or ''}\nAddress: {c.get('address') or ''}\n"
                      f"Description: {c.get('description') or '—'}\n\nPlease take this up as the Level 2 engineer for this client."),
    }.get(event)
    out, seen = [], set()

    def add(to, name, subj, txt):
        to = (to or '').strip().lower()
        if to and is_email(to) and to not in seen:
            seen.add(to)
            out.append((to, subj, f"Dear {name},\n\n{txt}\n\nTrack it here: {link}\n\nMotamax Service Desk"))
    if cfg['mailClient'] and client_txt:
        if client:
            add(client.get('email'), client['name'], *client_txt)
            for cc in (client.get('ccEmails') or '').split(','):
                add(cc, client.get('company') or client['name'], *client_txt)
        add(c.get('contactEmail'), c.get('contactName') or 'Customer', *client_txt)
    if cfg['mailEngineer'] and eng_txt and not (eng and eng['id'] == actor['id']):
        add(eng.get('email') if eng else None, eng['name'] if eng else '', *eng_txt)
        if event == 'escalated':
            for sid in (client.get('level2EngineerIds') or []) if client else []:
                s = users.get(sid)
                if s and s['id'] != actor['id']:
                    add(s.get('email'), s['name'], *eng_txt)
        if event == 'assigned':
            for sid in c.get('supportIds') or []:
                s = users.get(sid)
                if s:
                    add(s.get('email'), s['name'], f"Complaint {c['ref']}: you are support engineer", eng_txt[1])
    for d in (cfg['mailDesk'] or '').split(','):
        add(d, 'Service desk', f"[{event.title()}] {c['ref']} — {c['customer']}", f"{facts}Engineer: {eng_line or 'not assigned'}\nBy: {actor['name']}")
    return out


def notify_complaint(event, c, actor):
    """Email the client, engineer and service desk on registered / assigned / resolved / closed (in the background)."""
    doc = store.get('settings', 'complaints') or {}
    ev = doc.get('mailEvents') or {}
    if not ev.get(event, True):
        return
    cfg = {'mailClient': doc.get('mailClient', True), 'mailEngineer': doc.get('mailEngineer', True), 'mailDesk': doc.get('mailDesk') or ''}
    key = 'mail-complaints' if mailer.is_configured(mailer.load_settings(store, 'mail-complaints')) else 'mail'
    if not mailer.is_configured(mailer.load_settings(store, key)):
        return
    msgs = complaint_mail_messages(event, c, actor, cfg, f"{request.host_url}portal/#/complaint/{c['id']}")

    def bg():
        for to, subj, txt in msgs:
            try:
                mailer.send(store, to, subj, txt, key=key)
            except Exception as ex:  # noqa: BLE001
                app.logger.warning('Complaint email to %s failed: %s', to, ex)
    if msgs:
        threading.Thread(target=bg, daemon=True).start()


complaints.init(app, store, {
    'ApiError': ApiError, 'require_user': require_user, 'clean': clean, 'clean_multiline': clean_multiline, 'now': now,
    'body': body, 'parse_iso': parse_iso, 'new_id': sec.new_id, 'is_email': is_email, 'notify': notify_complaint,
})


@app.route('/api/<path:_>', methods=['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
def api_404(_):
    raise ApiError(404, 'Not found')


# ---------------- start-up ----------------
def bootstrap_admin():
    users = store.all('users')
    username = clean_username(os.environ.get('ADMIN_USERNAME'))
    email = (os.environ.get('ADMIN_EMAIL') or '').strip().lower()
    password = os.environ.get('ADMIN_PASSWORD')
    if (username or email) and not password:
        existing = next((u for u in users if (username and u.get('username') == username) or (email and u.get('email') == email)), None)
        if existing and not (existing.get('superAdmin') and existing.get('owner')):
            store.update('users', existing['id'], lambda d: {**d, 'superAdmin': True, 'owner': True, 'role': 'admin', 'active': True, 'suspendedAt': None})
    if (not username and not email) or not password:
        if not users:
            app.logger.warning('No users yet. Set ADMIN_USERNAME (or ADMIN_EMAIL) and ADMIN_PASSWORD to create the first admin account.')
        return
    existing = next((u for u in users if (username and u.get('username') == username) or (email and u.get('email') == email)), None)
    if existing:
        # the environment-defined admin is always the super admin (never changes the password)
        if not existing.get('superAdmin') or not existing.get('owner') or existing['role'] != 'admin' or not existing.get('active'):
            store.update('users', existing['id'], lambda d: {**d, 'superAdmin': True, 'owner': True, 'role': 'admin', 'active': True, 'suspendedAt': None})
        return
    store.insert('users', {'id': sec.new_id(), 'name': os.environ.get('ADMIN_NAME') or 'Administrator', 'username': username, 'email': email,
                           'phone': '', 'role': 'admin', 'superAdmin': True, 'owner': True, 'active': True, 'passHash': sec.hash_password(password), 'createdAt': now()})


bootstrap_admin()

if __name__ == '__main__':
    app.run(host='127.0.0.1', port=int(os.environ.get('PORT', '5520')), debug=False)
