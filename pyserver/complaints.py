"""
Complaint (service ticket) management: registration, assignment, field-engineer workflow, holds with the party
that has the next action, visits, photos, escalation and SLA settings. Mirrors server/complaints.js.

The server stores facts (timestamps, "who has it" segments, visits, history). TAT, escalation levels and the MIS
reports are computed from those facts in portal/complaints.js, so both servers stay identical.
"""
import os
import re
from datetime import datetime, timedelta, timezone

from flask import jsonify, request, send_file

from .config import DATA_DIR

PRIORITIES = ['P1', 'P2', 'P3', 'P4']
STATUSES = ['new', 'assigned', 'acknowledged', 'travelling', 'at_site', 'on_hold', 'restored', 'resolved', 'closed', 'cancelled']
OPEN = {'new', 'assigned', 'acknowledged', 'travelling', 'at_site', 'on_hold', 'restored'}
DONE = {'resolved', 'closed', 'cancelled'}
PARTIES = ['coordinator', 'engineer', 'stores', 'oem', 'customer']
HOLD_REASONS = {
    'spares': ('Spares / material awaited from Stores', 'stores'),
    'procurement': ('Purchase / PO approval pending', 'coordinator'),
    'oem': ('OEM support / RMA / replacement awaited', 'oem'),
    'customer_access': ('Site access / permit / shutdown not given', 'customer'),
    'customer_approval': ('Customer approval or quotation pending', 'customer'),
    'customer_unavailable': ('Customer contact not available', 'customer'),
    'customer_infra': ('Power / civil / network work by customer', 'customer'),
    'engineer': ('Engineer not available / reassignment', 'engineer'),
    'tools': ('Tools / vehicle / logistics', 'coordinator'),
    'other': ('Other', None),
}
CATEGORIES = ['CCTV / surveillance', 'Body-worn camera', 'Switch automation / smart home', 'Smart door lock', 'Access control',
              'Networking / Wi-Fi', 'Fire alarm / PA', 'Electrical (HT / LT)', 'Solar / UPS / battery', 'Telecom / radio',
              'Video wall / control room', 'MaxTap attendance', 'Software / IT', 'Other']
SOURCES = ['Phone call', 'WhatsApp', 'Email', 'Site visit / walk-in', 'Customer portal / website', 'Internal (preventive)']
CONTRACTS = ['AMC', 'Warranty', 'Chargeable', 'Project (under installation)', 'Free service']
DEFAULT_SLA = {
    'P1': {'response': 1, 'attend': 4, 'restore': 8, 'resolve': 24},
    'P2': {'response': 2, 'attend': 8, 'restore': 24, 'resolve': 48},
    'P3': {'response': 4, 'attend': 24, 'restore': 48, 'resolve': 72},
    'P4': {'response': 8, 'attend': 48, 'restore': 96, 'resolve': 120},
}
# predefined complaint types shown to clients: (id, name, category, default priority, common = shown in the top 10)
DEFAULT_TYPES = [
    ('cctv-down', 'CCTV camera not working / no video', 'CCTV / surveillance', 'P2', True),
    ('nvr-rec', 'NVR / DVR not recording or no playback', 'CCTV / surveillance', 'P2', True),
    ('remote-view', 'Mobile / remote view not working', 'CCTV / surveillance', 'P3', True),
    ('net-down', 'Network / internet down', 'Networking / Wi-Fi', 'P2', True),
    ('wifi', 'Wi-Fi slow or not connecting', 'Networking / Wi-Fi', 'P3', True),
    ('automation', 'Smart switch / home automation not responding', 'Switch automation / smart home', 'P3', True),
    ('door-lock', 'Smart door lock not opening / battery issue', 'Smart door lock', 'P2', True),
    ('access', 'Biometric / access control not working', 'Access control', 'P2', True),
    ('ups', 'UPS / battery backup failure', 'Solar / UPS / battery', 'P2', True),
    ('maxtap', 'MaxTap app login / attendance issue', 'MaxTap attendance', 'P3', True),
    ('cctv-image', 'Camera picture blurred / night vision problem', 'CCTV / surveillance', 'P3', False),
    ('cctv-damage', 'Camera damaged / needs relocation', 'CCTV / surveillance', 'P3', False),
    ('hdd', 'Hard disk full / HDD error', 'CCTV / surveillance', 'P2', False),
    ('bwc', 'Body-worn camera charging / upload issue', 'Body-worn camera', 'P3', False),
    ('fire-alarm', 'Fire alarm panel fault / false alarm', 'Fire alarm / PA', 'P1', False),
    ('pa', 'PA system / speaker not working', 'Fire alarm / PA', 'P3', False),
    ('power', 'Power failure / MCB tripping', 'Electrical (HT / LT)', 'P1', False),
    ('earthing', 'Earthing / voltage fluctuation', 'Electrical (HT / LT)', 'P2', False),
    ('solar', 'Solar generation low / inverter error', 'Solar / UPS / battery', 'P3', False),
    ('videowall', 'Video wall / display not working', 'Video wall / control room', 'P2', False),
    ('vms', 'Control room / VMS software issue', 'Software / IT', 'P2', False),
    ('telecom', 'Telephone / radio / intercom not working', 'Telecom / radio', 'P3', False),
    ('boom', 'Boom barrier / gate automation fault', 'Access control', 'P2', False),
    ('fibre', 'Fibre / cable cut', 'Networking / Wi-Fi', 'P1', False),
    ('router', 'Router / firewall configuration change', 'Networking / Wi-Fi', 'P4', False),
    ('user-access', 'Password reset / user access request', 'Software / IT', 'P4', False),
    ('firmware', 'Software update / firmware upgrade', 'Software / IT', 'P4', False),
    ('new-device', 'Additional device / new installation request', 'Other', 'P4', False),
    ('pm-visit', 'Preventive maintenance visit request', 'Other', 'P4', False),
    ('other', 'Other issue', 'Other', 'P3', False),
]
MAIL_EVENTS = ['registered', 'assigned', 'escalated', 'resolved', 'closed']
PRIORITY_LABEL = {'P1': 'P1 · Critical', 'P2': 'P2 · High', 'P3': 'P3 · Medium', 'P4': 'P4 · Low'}
PHOTO_TYPES = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp'}
MAX_PHOTO = 8 * 1024 * 1024
MAX_PHOTOS = 30
PHOTO_DIR = os.path.join(DATA_DIR, 'complaint-photos')


def init(app, store, h):
    """h: helpers from app.py (ApiError, require_user, clean, clean_multiline, now, body, parse_iso, new_id, notify)."""
    ApiError, clean, cleanm, now, body = h['ApiError'], h['clean'], h['clean_multiline'], h['now'], h['body']

    def require_user():
        return h['require_user']()

    def is_admin(u):
        return u['role'] == 'admin'

    def on_team(u, c):
        return c.get('engineerId') == u['id'] or u['id'] in (c.get('supportIds') or [])

    def can_view(u, c):
        if u['role'] == 'client':
            return c.get('clientId') == u['id']
        if u['role'] in ('admin', 'telecaller'):
            return True
        if on_team(u, c) or c.get('createdBy') == u['id']:
            return True
        # Level 1 / Level 2 engineers of the client see all of that client's complaints
        cl = store.get('users', c['clientId']) if c.get('clientId') else None
        return bool(cl and u['id'] in (cl.get('fixedEngineerIds') or []) + (cl.get('level2EngineerIds') or []))

    def load_settings():
        doc = store.get('settings', 'complaints') or {}
        sla = {p: {**DEFAULT_SLA[p], **((doc.get('sla') or {}).get(p) or {})} for p in PRIORITIES}
        types = doc.get('types') or [{'id': t[0], 'name': t[1], 'category': t[2], 'priority': t[3], 'common': t[4]} for t in DEFAULT_TYPES]
        ev = doc.get('mailEvents') or {}
        return {'sla': sla, 'repeatDays': int(doc.get('repeatDays') or 90), 'pauseOnCustomer': doc.get('pauseOnCustomer', True),
                'categories': doc.get('categories') or CATEGORIES, 'types': types,
                'mailEvents': {k: ev.get(k, True) for k in MAIL_EVENTS}, 'mailClient': doc.get('mailClient', True),
                'mailEngineer': doc.get('mailEngineer', True), 'mailDesk': doc.get('mailDesk') or ''}

    def clients():
        return [x for x in store.all('users') if x.get('active') and x['role'] == 'client']

    def client_card(x):
        return {'id': x['id'], 'name': x['name'], 'company': x.get('company') or '', 'phone': x.get('phone') or '', 'email': x.get('email') or '',
                'address': ', '.join(v for v in [x.get('address'), x.get('city'), x.get('state'), x.get('pincode')] if v),
                'sites': [l.strip() for l in (x.get('sites') or '').split('\n') if l.strip()], 'contract': x.get('contract') or '',
                'fixedEngineerIds': x.get('fixedEngineerIds') or [], 'level2EngineerIds': x.get('level2EngineerIds') or []}

    def get_or_404(cid, u):
        c = store.get('complaints', cid)
        if not c or not can_view(u, c):
            raise ApiError(404, 'Complaint not found')
        return c

    def engineers():
        return [x for x in store.all('users') if x.get('active') and x['role'] in ('engineer', 'admin')]

    def default_party(status):
        return {'new': 'coordinator', 'resolved': 'coordinator', 'closed': None, 'cancelled': None}.get(status, 'engineer')

    def set_state(d, status, party, by, note=None):
        """Move to a status / party, closing the running 'who has it' segment so waiting time can be measured."""
        t = now()
        segs = d.setdefault('segments', [])
        if segs and not segs[-1].get('to'):
            if segs[-1]['party'] == party and segs[-1]['status'] == status:
                d['status'] = status
                return
            segs[-1]['to'] = t
        if party:
            segs.append({'party': party, 'status': status, 'from': t, 'to': None,
                         'holdReason': d.get('holdReason') if status == 'on_hold' else None})
        d['status'], d['party'], d['updatedAt'] = status, party, t

    def log(d, u, action, note='', **extra):
        d.setdefault('history', []).append({'at': now(), 'by': u['id'] if u else None, 'byName': u['name'] if u else 'System',
                                            'action': action, 'note': note, **extra})
        d['updatedAt'] = now()

    def iso_or_none(v):
        if not v:
            return None
        try:
            return h['parse_iso'](v).astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        except (TypeError, ValueError):
            raise ApiError(400, 'Invalid date / time.')

    def norm(s):
        return re.sub(r'\s+', ' ', str(s or '').strip().lower())

    def find_repeat(doc, settings):
        """Same customer + site + asset (serial number when given) + category, resolved within the repeat window."""
        cut = datetime.now(timezone.utc) - timedelta(days=settings['repeatDays'])
        key_serial = norm(doc.get('assetSerial'))
        best = None
        for c in store.all('complaints'):
            if c['id'] == doc['id'] or c['status'] == 'cancelled' or not c.get('resolvedAt'):
                continue
            if norm(c.get('customer')) != norm(doc.get('customer')) or c.get('category') != doc.get('category'):
                continue
            same = (key_serial and norm(c.get('assetSerial')) == key_serial) or (
                not key_serial and norm(c.get('site')) == norm(doc.get('site')) and norm(c.get('assetName')) == norm(doc.get('assetName')))
            if not same or h['parse_iso'](c['resolvedAt']) < cut:
                continue
            if not best or c['resolvedAt'] > best['resolvedAt']:
                best = c
        return best

    def fields_from(b):
        f = {
            'customer': clean(b.get('customer'), 160), 'site': clean(b.get('site'), 160), 'address': clean(b.get('address'), 300),
            'contactName': clean(b.get('contactName'), 120), 'contactPhone': clean(b.get('contactPhone'), 40),
            'contactEmail': clean(b.get('contactEmail'), 160).lower(),
            'category': clean(b.get('category'), 80), 'assetName': clean(b.get('assetName'), 160), 'assetModel': clean(b.get('assetModel'), 120),
            'assetSerial': clean(b.get('assetSerial'), 80), 'assetLocation': clean(b.get('assetLocation'), 160),
            'title': clean(b.get('title'), 200), 'description': cleanm(b.get('description'), 4000),
            'priority': b.get('priority') if b.get('priority') in PRIORITIES else 'P3',
            'source': clean(b.get('source'), 60), 'contract': clean(b.get('contract'), 60),
            'reportedBy': clean(b.get('reportedBy'), 120),
        }
        return f

    # ---------------- meta / settings ----------------
    @app.get('/api/complaints/meta')
    def c_meta():
        u = require_user()
        s = load_settings()
        engs = [{'id': x['id'], 'name': x['name'], 'role': x['role'], 'phone': x.get('phone') or '',
                 'availability': x.get('availability') or 'available', 'availabilityNote': x.get('availabilityNote') or '',
                 'availabilityAt': x.get('availabilityAt')} for x in engineers()]
        engs.sort(key=lambda x: (x['role'] != 'engineer', x['name'].lower()))
        if u['role'] == 'client':
            engs = []
        cl = [client_card(u)] if u['role'] == 'client' else [client_card(x) for x in clients()]
        cl.sort(key=lambda x: (x['company'] or x['name']).lower())
        return jsonify(priorities=PRIORITIES, priorityLabels=PRIORITY_LABEL, statuses=STATUSES, parties=PARTIES,
                       holdReasons={k: {'label': v[0], 'party': v[1]} for k, v in HOLD_REASONS.items()},
                       categories=s['categories'], sources=SOURCES, contracts=CONTRACTS, sla=s['sla'], repeatDays=s['repeatDays'],
                       pauseOnCustomer=s['pauseOnCustomer'], engineers=engs, me={'role': u['role']}, types=s['types'], clients=cl,
                       notify={k: s[k] for k in ('mailEvents', 'mailClient', 'mailEngineer', 'mailDesk')} if is_admin(u) else None)

    @app.put('/api/complaints/settings')
    def c_settings():
        u = require_user()
        if not is_admin(u):
            raise ApiError(403, 'Admins only')
        b = body()
        cur = load_settings()
        sla = {}
        for p in PRIORITIES:
            row = (b.get('sla') or {}).get(p) or {}
            sla[p] = {}
            for k in ('response', 'attend', 'restore', 'resolve'):
                try:
                    v = float(row.get(k, cur['sla'][p][k]))
                except (TypeError, ValueError):
                    raise ApiError(400, f'{p} {k}: enter hours as a number.')
                if not 0.25 <= v <= 2000:
                    raise ApiError(400, f'{p} {k}: between 0.25 and 2000 hours.')
                sla[p][k] = v
            if not sla[p]['response'] <= sla[p]['attend'] <= sla[p]['restore'] <= sla[p]['resolve']:
                raise ApiError(400, f'{p}: response ≤ attendance ≤ restoration ≤ resolution.')
        cats = [clean(x, 80) for x in (b.get('categories') or cur['categories']) if clean(x, 80)][:40] or CATEGORIES
        try:
            repeat = max(7, min(365, int(b.get('repeatDays', cur['repeatDays']))))
        except (TypeError, ValueError):
            repeat = cur['repeatDays']
        types = cur['types']
        if isinstance(b.get('types'), list):
            types, seen = [], set()
            for t in b['types'][:60]:
                name = clean((t or {}).get('name'), 120)
                if not name:
                    continue
                tid = clean(t.get('id'), 40) or h['new_id']()
                if tid in seen:
                    tid = h['new_id']()
                seen.add(tid)
                types.append({'id': tid, 'name': name, 'category': clean(t.get('category'), 80) or 'Other',
                              'priority': t.get('priority') if t.get('priority') in PRIORITIES else 'P3', 'common': bool(t.get('common'))})
            if not types:
                raise ApiError(400, 'Keep at least one complaint type.')
        desk = ', '.join(x for x in (clean(v, 160).lower() for v in str(b.get('mailDesk', cur['mailDesk']) or '').replace(';', ',').split(',')) if x)
        if desk and not all(h['is_email'](x.strip()) for x in desk.split(',')):
            raise ApiError(400, 'Service desk copy: enter valid email addresses, separated by commas.')
        ev = b.get('mailEvents') if isinstance(b.get('mailEvents'), dict) else cur['mailEvents']
        doc = {'id': 'complaints', 'sla': sla, 'repeatDays': repeat, 'pauseOnCustomer': bool(b.get('pauseOnCustomer', cur['pauseOnCustomer'])),
               'categories': list(dict.fromkeys(cats)), 'types': types, 'mailEvents': {k: bool(ev.get(k, True)) for k in MAIL_EVENTS},
               'mailClient': bool(b.get('mailClient', cur['mailClient'])), 'mailEngineer': bool(b.get('mailEngineer', cur['mailEngineer'])), 'mailDesk': desk}
        if store.get('settings', 'complaints'):
            store.update('settings', 'complaints', lambda _: doc)
        else:
            store.insert('settings', doc)
        return jsonify(load_settings())

    @app.post('/api/me/availability')
    def c_availability():
        u = require_user()
        b = body()
        a = b.get('availability')
        if a not in ('available', 'on_site', 'travelling', 'leave', 'off_duty'):
            raise ApiError(400, 'Choose a valid availability.')
        target = u
        if b.get('userId') and b['userId'] != u['id']:
            if not is_admin(u):
                raise ApiError(403, 'Admins only')
            target = store.get('users', str(b['userId'])) or {}
            if not target:
                raise ApiError(404, 'User not found')
        store.update('users', target['id'], lambda d: {**d, 'availability': a, 'availabilityNote': clean(b.get('note'), 120), 'availabilityAt': now()})
        return jsonify(ok=True)

    # ---------------- list / read ----------------
    def summary(c):
        r = {k: v for k, v in c.items() if k not in ('history',)}
        r['historyCount'] = len(c.get('history') or [])
        r['lastNote'] = next((x for x in reversed(c.get('history') or []) if x.get('note')), None)
        return r

    @app.get('/api/complaints')
    def c_list():
        u = require_user()
        lst = [c for c in store.all('complaints') if can_view(u, c)]
        if request.args.get('scope') == 'mine':
            lst = [c for c in lst if on_team(u, c) or c.get('createdBy') == u['id']]
        lst.sort(key=lambda c: c['createdAt'], reverse=True)
        return jsonify(complaints=[summary(c) for c in lst])

    @app.get('/api/complaints/<cid>')
    def c_get(cid):
        u = require_user()
        return jsonify(complaint=get_or_404(cid, u))

    # ---------------- create / edit ----------------
    @app.post('/api/complaints')
    def c_create():
        u = require_user()
        b = body()
        settings = load_settings()
        ctype = next((t for t in settings['types'] if t['id'] == b.get('typeId')), None)
        client = None
        if u['role'] == 'client':
            client = u
            b['priority'] = ctype['priority'] if ctype else 'P3'
            b['source'] = 'Customer portal / website'
            b['customer'] = u.get('company') or u['name']
            b['reportedBy'] = b.get('reportedBy') or u['name']
            b.pop('reportedAt', None)
        elif b.get('clientId'):
            client = store.get('users', str(b['clientId']))
            if not client or client['role'] != 'client':
                raise ApiError(400, 'Choose a valid client account.')
            b['customer'] = b.get('customer') or client.get('company') or client['name']
        if client:
            addr = ', '.join(v for v in [client.get('address'), client.get('city'), client.get('state'), client.get('pincode')] if v)
            for k, v in (('address', addr), ('contactName', client['name']), ('contactPhone', client.get('phone')),
                         ('contactEmail', client.get('email')), ('contract', client.get('contract'))):
                if not b.get(k) and v:
                    b[k] = v
        if ctype:
            b['category'] = b.get('category') or ctype['category']
            b['title'] = b.get('title') or ctype['name']
            if not b.get('priority'):
                b['priority'] = ctype['priority']
        f = fields_from(b)
        if not f['customer'] or not f['title']:
            raise ApiError(400, 'Customer and the fault summary are required.')
        if not f['category']:
            raise ApiError(400, 'Choose the system / category.')
        if f['contactEmail'] and not h['is_email'](f['contactEmail']):
            raise ApiError(400, 'Please enter a valid contact email.')
        reported = iso_or_none(b.get('reportedAt')) or now()
        if h['parse_iso'](reported) > datetime.now(timezone.utc) + timedelta(minutes=5):
            raise ApiError(400, 'Reported time cannot be in the future.')
        seq = store.next_seq('complaint')
        yy = str(datetime.now().year)[2:]
        doc = {'id': h['new_id'](), 'ref': f'CMP-{yy}-{seq:04d}', **f, 'reportedAt': reported, 'createdAt': now(), 'updatedAt': now(),
               'createdBy': u['id'], 'createdByName': u['name'], 'status': 'new', 'party': 'coordinator',
               'engineerId': None, 'engineerName': None, 'supportIds': [], 'supportNames': [],
               'plannedAt': None, 'followUpAt': None, 'nextAction': 'Assign an engineer', 'holdReason': None, 'holdNote': '',
               'acknowledgedAt': None, 'travelAt': None, 'attendedAt': None, 'restoredAt': None, 'resolvedAt': None, 'closedAt': None,
               'rootCause': '', 'actionTaken': '', 'partsUsed': '', 'testedBy': '', 'testResult': '', 'pendingWork': '',
               'customerConfirmedBy': '', 'rating': None, 'feedback': '', 'reopenCount': 0, 'repeatOf': None, 'repeatOfRef': None,
               'escalations': [], 'visits': [], 'photos': [], 'segments': [{'party': 'coordinator', 'status': 'new', 'from': reported, 'to': None}],
               'linkedEnquiryId': clean(b.get('enquiryId'), 20) or None, 'history': [],
               'clientId': client['id'] if client else None, 'typeId': ctype['id'] if ctype else None, 'type': ctype['name'] if ctype else ''}
        rep = find_repeat(doc, settings)
        if rep:
            doc['repeatOf'], doc['repeatOfRef'] = rep['id'], rep['ref']
        log(doc, u, 'created', f"Registered by {u['name']}" + (f" · repeat of {rep['ref']}" if rep else ''))
        store.insert('complaints', doc)
        if h.get('notify'):
            h['notify']('registered', doc, u)
        eng = b.get('engineerId')
        # Level 1 engineer first; if none is active, the Level 2 engineer
        lv = ((client.get('fixedEngineerIds') or []) + (client.get('level2EngineerIds') or [])) if client else []
        fixed = next((e for e in (store.get('users', i) for i in lv) if e and e.get('active') and e['role'] in ('engineer', 'admin')), None)
        if eng and is_admin(u):
            doc = do_action(doc['id'], u, {'action': 'assign', 'engineerId': eng, 'plannedAt': b.get('plannedAt'), 'note': ''})
        elif u['role'] == 'engineer' and b.get('selfAssign'):
            doc = do_action(doc['id'], u, {'action': 'assign', 'engineerId': u['id'], 'plannedAt': b.get('plannedAt'), 'note': 'Self-assigned by engineer'}, allow_self=True)
        elif fixed:
            doc = do_action(doc['id'], {'id': '_auto', 'name': 'Auto-assign', 'role': 'system'},
                            {'action': 'assign', 'engineerId': fixed['id'],
                      'note': 'Level 1 engineer for this client' if fixed['id'] in (client.get('fixedEngineerIds') or []) else 'Level 2 engineer for this client (no Level 1 available)'},
                     allow_self=True)
        return jsonify(complaint=doc), 201

    @app.patch('/api/complaints/<cid>')
    def c_edit(cid):
        u = require_user()
        c = get_or_404(cid, u)
        if not (is_admin(u) or c.get('createdBy') == u['id']):
            raise ApiError(403, 'Only an admin or the person who registered it can edit the details.')
        b = body()
        if u['role'] == 'client':
            for k in ('customer', 'priority', 'source', 'contract', 'reportedAt'):
                b.pop(k, None)
        f = fields_from({**c, **b})
        if not f['customer'] or not f['title']:
            raise ApiError(400, 'Customer and the fault summary are required.')

        def fn(d):
            changed = [k for k in f if (d.get(k) or '') != (f[k] or '')]
            if 'reportedAt' in b and is_admin(u):
                r = iso_or_none(b['reportedAt'])
                if r and r != d['reportedAt']:
                    d['reportedAt'] = r
                    if d.get('segments'):
                        d['segments'][0]['from'] = r
                    changed.append('reportedAt')
            if not changed:
                return d
            d.update(f)
            log(d, u, 'edited', 'Changed: ' + ', '.join(changed))
            return d
        return jsonify(complaint=store.update('complaints', cid, fn))

    @app.delete('/api/complaints/<cid>')
    def c_delete(cid):
        u = require_user()
        if not u.get('superAdmin'):
            raise ApiError(403, 'Only the super admin can delete complaints. Use Cancel instead.')
        c = store.get('complaints', cid)
        if c:
            for p in c.get('photos') or []:
                try:
                    os.remove(os.path.join(PHOTO_DIR, cid, p['file']))
                except OSError:
                    pass
        store.remove('complaints', cid)
        return jsonify(ok=True)

    # ---------------- workflow actions ----------------
    def do_action(cid, u, b, allow_self=False):
        a = b.get('action')
        note = cleanm(b.get('note'), 2000)
        err = {}
        eng_target = None
        support = []
        if a == 'assign':
            if not is_admin(u) and not allow_self:
                raise ApiError(403, 'Only an admin can assign engineers.')
            eng_target = store.get('users', str(b.get('engineerId') or ''))
            if not eng_target or not eng_target.get('active'):
                raise ApiError(400, 'Choose an active engineer.')
            for sid in (b.get('supportIds') or [])[:5]:
                s = store.get('users', str(sid))
                if s and s.get('active') and s['id'] != eng_target['id']:
                    support.append(s)

        def fn(d):
            team = on_team(u, d)
            admin = is_admin(u)

            def need(cond, msg):
                if not cond:
                    err['e'] = (403, msg)
                    raise _Stop()

            def state(cond, msg):
                if not cond:
                    err['e'] = (409, msg)
                    raise _Stop()
            try:
                if a == 'assign':
                    state(d['status'] in OPEN, 'Only open complaints can be (re)assigned. Reopen it first.')
                    was = d.get('engineerName')
                    d.update(engineerId=eng_target['id'], engineerName=eng_target['name'],
                             supportIds=[s['id'] for s in support], supportNames=[s['name'] for s in support])
                    if b.get('plannedAt'):
                        d['plannedAt'] = iso_or_none(b['plannedAt'])
                    if d['status'] in ('new', 'assigned'):
                        d['nextAction'] = f"{eng_target['name']} to acknowledge and plan the visit"
                        set_state(d, 'assigned', 'engineer', u)
                    txt = f"Assigned to {eng_target['name']}" + (f" (was {was})" if was and was != eng_target['name'] else '')
                    if support:
                        txt += ' · support: ' + ', '.join(s['name'] for s in support)
                    if d.get('plannedAt') and b.get('plannedAt'):
                        txt += ' · visit planned ' + fmt_ist(d['plannedAt'])
                    log(d, u, 'assigned', ' · '.join(x for x in [txt, note] if x), engineerId=eng_target['id'])
                elif a == 'accept':
                    need(team or admin, 'Only the assigned engineer can acknowledge.')
                    state(d['status'] == 'assigned', 'Already acknowledged.')
                    d['acknowledgedAt'] = d.get('acknowledgedAt') or now()
                    if b.get('plannedAt'):
                        d['plannedAt'] = iso_or_none(b['plannedAt'])
                    d['nextAction'] = 'Visit site' + (' on ' + fmt_ist(d['plannedAt']) if d.get('plannedAt') else '')
                    set_state(d, 'acknowledged', 'engineer', u)
                    log(d, u, 'acknowledged', ' · '.join(x for x in [note, ('Visit planned ' + fmt_ist(d['plannedAt'])) if d.get('plannedAt') else ''] if x))
                elif a == 'travel':
                    need(team or admin, 'Only the assigned engineer can update the visit.')
                    state(d['status'] in ('assigned', 'acknowledged', 'on_hold', 'restored'), 'Cannot start travel from the current status.')
                    d['acknowledgedAt'] = d.get('acknowledgedAt') or now()
                    d['travelAt'] = now()
                    d['nextAction'] = 'Reach site and start work'
                    set_state(d, 'travelling', 'engineer', u)
                    log(d, u, 'travelling', note or 'On the way to site')
                elif a == 'reach':
                    need(team or admin, 'Only the assigned engineer can check in at site.')
                    state(d['status'] in ('assigned', 'acknowledged', 'travelling', 'on_hold', 'restored'), 'Cannot check in from the current status.')
                    d['acknowledgedAt'] = d.get('acknowledgedAt') or now()
                    d['attendedAt'] = d.get('attendedAt') or now()
                    d.setdefault('visits', []).append({'id': h['new_id'](), 'engineerId': u['id'], 'engineerName': u['name'], 'arrivedAt': now(),
                                                       'leftAt': None, 'workDone': '', 'outcome': None, 'lat': num(b.get('lat')), 'lng': num(b.get('lng'))})
                    d['nextAction'] = 'Diagnose and rectify at site'
                    set_state(d, 'at_site', 'engineer', u)
                    log(d, u, 'at_site', note or 'Reached site, work started')
                elif a == 'hold':
                    need(team or admin, 'Only the assigned engineer or an admin can put this on hold.')
                    state(d['status'] in OPEN, 'Only open complaints can be put on hold.')
                    reason = b.get('reason') if b.get('reason') in HOLD_REASONS else None
                    state(reason, 'Choose why it is pending.')
                    party = b.get('party') if b.get('party') in PARTIES else HOLD_REASONS[reason][1]
                    state(party, 'Choose who has the next action.')
                    state(note, 'Describe what is pending.')
                    close_visit(d, u, note, 'hold')
                    d['holdReason'], d['holdNote'], d['holdSince'] = reason, note, now()
                    d['holdPrev'] = d['status'] if d['status'] != 'on_hold' else d.get('holdPrev')
                    d['followUpAt'] = iso_or_none(b.get('followUpAt')) or d.get('followUpAt')
                    d['nextAction'] = clean(b.get('nextAction'), 200) or HOLD_REASONS[reason][0]
                    set_state(d, 'on_hold', party, u)
                    log(d, u, 'hold', note, reason=reason, party=party,
                        followUpAt=d.get('followUpAt'))
                elif a == 'resume':
                    need(team or admin, 'Only the assigned engineer or an admin can resume.')
                    state(d['status'] == 'on_hold', 'This complaint is not on hold.')
                    back = d.get('holdPrev') if d.get('holdPrev') in ('assigned', 'acknowledged', 'restored') else ('restored' if d.get('restoredAt') else 'acknowledged')
                    d['holdReason'], d['holdNote'], d['holdSince'] = None, '', None
                    d['nextAction'] = 'Visit site and complete the work'
                    set_state(d, back, 'engineer', u)
                    log(d, u, 'resumed', note or 'Pending item cleared')
                elif a == 'restore':
                    need(team or admin, 'Only the assigned engineer can mark restoration.')
                    state(d['status'] in ('at_site', 'travelling', 'acknowledged', 'on_hold'), 'Check in at site first.')
                    d['restoredAt'] = d.get('restoredAt') or now()
                    d['attendedAt'] = d.get('attendedAt') or now()
                    d['acknowledgedAt'] = d.get('acknowledgedAt') or now()
                    d['actionTaken'] = cleanm(b.get('actionTaken'), 2000) or d.get('actionTaken')
                    d['pendingWork'] = cleanm(b.get('pendingWork'), 1000)
                    d['followUpAt'] = iso_or_none(b.get('followUpAt')) or d.get('followUpAt')
                    d['nextAction'] = 'Permanent fix: ' + (d['pendingWork'] or 'complete the rectification')
                    close_visit(d, u, note or d['actionTaken'], 'restored')
                    d['holdReason'], d['holdNote'] = None, ''
                    set_state(d, 'restored', 'engineer', u)
                    log(d, u, 'restored', ' · '.join(x for x in [note, d.get('actionTaken'), ('Pending: ' + d['pendingWork']) if d['pendingWork'] else ''] if x))
                elif a == 'resolve':
                    need(team or admin, 'Only the assigned engineer or an admin can resolve.')
                    state(d['status'] in OPEN and d['status'] != 'new', 'Assign an engineer first.')
                    action_taken = cleanm(b.get('actionTaken'), 2000)
                    state(action_taken, 'Describe what was rectified.')
                    state(clean(b.get('testedBy'), 120), 'Enter who tested it.')
                    t = now()
                    d.update(rootCause=cleanm(b.get('rootCause'), 1000), actionTaken=action_taken, partsUsed=cleanm(b.get('partsUsed'), 1000),
                             testedBy=clean(b.get('testedBy'), 120), testResult=cleanm(b.get('testResult'), 500),
                             pendingWork=cleanm(b.get('pendingWork'), 1000), resolvedAt=t)
                    d['acknowledgedAt'] = d.get('acknowledgedAt') or t
                    d['attendedAt'] = d.get('attendedAt') or t
                    d['restoredAt'] = d.get('restoredAt') or t
                    d['holdReason'], d['holdNote'] = None, ''
                    d['nextAction'] = 'Confirm with customer and close'
                    close_visit(d, u, action_taken, 'resolved')
                    set_state(d, 'resolved', 'coordinator', u)
                    log(d, u, 'resolved', ' · '.join(x for x in [action_taken, ('Tested by ' + d['testedBy']) if d['testedBy'] else '', note] if x))
                elif a == 'close':
                    need(admin or u['role'] in ('telecaller', 'client'), 'Only an admin, the service desk or the client can close.')
                    state(d['status'] == 'resolved', 'Resolve the complaint before closing.')
                    d['customerConfirmedBy'] = clean(b.get('customerConfirmedBy'), 120)
                    try:
                        r = int(b.get('rating') or 0)
                    except (TypeError, ValueError):
                        r = 0
                    d['rating'] = r if 1 <= r <= 5 else None
                    d['feedback'] = cleanm(b.get('feedback'), 1000)
                    if u['role'] == 'client':
                        d['customerConfirmedBy'] = d['customerConfirmedBy'] or u['name']
                    d['closedAt'] = now()
                    d['nextAction'] = ''
                    d['followUpAt'] = None
                    set_state(d, 'closed', None, u)
                    log(d, u, 'closed', ' · '.join(x for x in [('Confirmed by ' + d['customerConfirmedBy']) if d['customerConfirmedBy'] else '',
                                                                ('Rating ' + str(d['rating']) + '/5') if d['rating'] else '', d['feedback'], note] if x))
                elif a == 'reopen':
                    need(admin or (u['role'] == 'client' and d['status'] == 'resolved'), 'Only an admin can reopen.')
                    state(d['status'] in ('resolved', 'closed'), 'Only resolved or closed complaints can be reopened.')
                    state(note, 'Give the reason for reopening.')
                    d['reopenCount'] = d.get('reopenCount', 0) + 1
                    d.update(resolvedAt=None, closedAt=None, rating=None)
                    d['nextAction'] = 'Re-attend: ' + note
                    set_state(d, 'assigned' if d.get('engineerId') else 'new', 'engineer' if d.get('engineerId') else 'coordinator', u)
                    log(d, u, 'reopened', note)
                elif a == 'cancel':
                    need(admin, 'Only an admin can cancel.')
                    state(d['status'] not in ('closed', 'cancelled'), 'Already closed.')
                    state(note, 'Give the reason for cancelling.')
                    d['nextAction'] = ''
                    d['closedAt'] = now()
                    set_state(d, 'cancelled', None, u)
                    log(d, u, 'cancelled', note)
                elif a == 'escalate':
                    need(u['role'] != 'client', 'Please add a note; the service desk will escalate it.')
                    state(d['status'] in OPEN, 'Only open complaints can be escalated.')
                    state(note, 'Describe why it is escalated.')
                    try:
                        lvl = max(1, min(3, int(b.get('level') or 1)))
                    except (TypeError, ValueError):
                        lvl = 1
                    to = clean(b.get('to'), 120)
                    cl = store.get('users', d['clientId']) if d.get('clientId') else None
                    l2 = [e for e in (store.get('users', i) for i in ((cl.get('level2EngineerIds') or []) if cl else [])) if e and e.get('active')]
                    if lvl >= 2 and l2:
                        # the client's Level 2 engineers join the complaint as support engineers
                        for e in l2:
                            if e['id'] != d.get('engineerId') and e['id'] not in (d.get('supportIds') or []):
                                d.setdefault('supportIds', []).append(e['id'])
                                d.setdefault('supportNames', []).append(e['name'])
                        to = to or ', '.join(e['name'] for e in l2)
                    d.setdefault('escalations', []).append({'at': now(), 'by': u['id'], 'byName': u['name'], 'level': lvl,
                                                            'to': to, 'note': note})
                    log(d, u, 'escalated', f'Level {lvl}' + (f" to {to}" if to else '') + ' · ' + note, level=lvl)
                elif a == 'note':
                    state(note or b.get('followUpAt') or b.get('nextAction') is not None, 'Write a note.')
                    if 'followUpAt' in b:
                        d['followUpAt'] = iso_or_none(b.get('followUpAt'))
                    if b.get('nextAction') is not None and (admin or team):
                        d['nextAction'] = clean(b.get('nextAction'), 200)
                    if 'plannedAt' in b and (admin or team):
                        d['plannedAt'] = iso_or_none(b.get('plannedAt'))
                    extra = []
                    if b.get('followUpAt'):
                        extra.append('Follow-up ' + fmt_ist(d['followUpAt']))
                    if b.get('plannedAt'):
                        extra.append('Visit planned ' + fmt_ist(d['plannedAt']))
                    if b.get('nextAction'):
                        extra.append('Next action: ' + d['nextAction'])
                    log(d, u, 'note', ' · '.join(x for x in [note, *extra] if x))
                elif a == 'priority':
                    need(admin, 'Only an admin can change the priority.')
                    p = b.get('priority')
                    state(p in PRIORITIES and p != d['priority'], 'Choose a different priority.')
                    log(d, u, 'priority', f"{d['priority']} → {p}" + (f' · {note}' if note else ''))
                    d['priority'] = p
                else:
                    err['e'] = (400, 'Unknown action')
                    raise _Stop()
            except _Stop:
                return None
            return d
        doc = store.update('complaints', cid, fn)
        if err:
            raise ApiError(*err['e'])
        if not doc:
            raise ApiError(404, 'Complaint not found')
        if a in ('assign', 'resolve', 'close', 'escalate') and h.get('notify'):
            h['notify']({'assign': 'assigned', 'resolve': 'resolved', 'close': 'closed', 'escalate': 'escalated'}[a], doc, u)
        return doc

    def close_visit(d, u, work, outcome):
        for v in reversed(d.get('visits') or []):
            if not v.get('leftAt'):
                v.update(leftAt=now(), workDone=(work or '')[:2000], outcome=outcome)
                break

    @app.post('/api/complaints/<cid>/action')
    def c_action(cid):
        u = require_user()
        get_or_404(cid, u)
        return jsonify(complaint=do_action(cid, u, body()))

    # ---------------- photos ----------------
    @app.put('/api/complaints/<cid>/photos')
    def c_photo_up(cid):
        u = require_user()
        c = get_or_404(cid, u)
        if u['role'] == 'telecaller' and c.get('createdBy') != u['id']:
            raise ApiError(403, 'Only the engineers on this complaint or an admin can add photos.')
        ctype = (request.headers.get('Content-Type') or '').split(';')[0].strip().lower()
        if ctype not in PHOTO_TYPES:
            raise ApiError(400, 'Upload a JPG, PNG or WebP photo.')
        data = request.get_data(cache=False)
        if not data:
            raise ApiError(400, 'Empty file')
        if len(data) > MAX_PHOTO:
            raise ApiError(400, 'Photo is too large (max 8 MB).')
        if len(c.get('photos') or []) >= MAX_PHOTOS:
            raise ApiError(400, f'A complaint can hold {MAX_PHOTOS} photos.')
        sig = data[:12]
        if not (sig.startswith(b'\xff\xd8\xff') or sig.startswith(b'\x89PNG') or (sig[:4] == b'RIFF' and sig[8:12] == b'WEBP')):
            raise ApiError(400, 'This file is not a valid image.')
        pid = h['new_id']()
        fname = f'{pid}.{PHOTO_TYPES[ctype]}'
        os.makedirs(os.path.join(PHOTO_DIR, cid), exist_ok=True)
        with open(os.path.join(PHOTO_DIR, cid, fname), 'wb') as fh:
            fh.write(data)
        caption = clean(request.args.get('caption'), 120)
        stage = clean(request.args.get('stage'), 20) or 'during'

        def fn(d):
            d.setdefault('photos', []).append({'id': pid, 'file': fname, 'type': ctype, 'size': len(data), 'caption': caption,
                                               'stage': stage if stage in ('before', 'during', 'after') else 'during',
                                               'at': now(), 'by': u['id'], 'byName': u['name']})
            log(d, u, 'photo', f'Photo added ({stage})' + (f': {caption}' if caption else ''))
            return d
        return jsonify(complaint=store.update('complaints', cid, fn))

    @app.get('/api/complaints/<cid>/photos/<pid>')
    def c_photo(cid, pid):
        u = require_user()
        c = get_or_404(cid, u)
        p = next((x for x in c.get('photos') or [] if x['id'] == pid), None)
        if not p:
            raise ApiError(404, 'Photo not found')
        path = os.path.join(PHOTO_DIR, cid, p['file'])
        if not os.path.isfile(path):
            raise ApiError(404, 'Photo file missing')
        resp = send_file(path, mimetype=p['type'], max_age=86400)
        resp.headers['Cache-Control'] = 'private, max-age=86400'
        return resp

    @app.delete('/api/complaints/<cid>/photos/<pid>')
    def c_photo_del(cid, pid):
        u = require_user()
        c = get_or_404(cid, u)
        p = next((x for x in c.get('photos') or [] if x['id'] == pid), None)
        if not p:
            raise ApiError(404, 'Photo not found')
        if not (is_admin(u) or p.get('by') == u['id']):
            raise ApiError(403, 'Only the person who added it or an admin can remove a photo.')
        try:
            os.remove(os.path.join(PHOTO_DIR, cid, p['file']))
        except OSError:
            pass

        def fn(d):
            d['photos'] = [x for x in d.get('photos') or [] if x['id'] != pid]
            log(d, u, 'photo', 'Photo removed')
            return d
        return jsonify(complaint=store.update('complaints', cid, fn))


class _Stop(Exception):
    pass


def num(v):
    try:
        return round(float(v), 6) if v not in (None, '') else None
    except (TypeError, ValueError):
        return None


def fmt_ist(iso):
    try:
        t = datetime.fromisoformat(str(iso).replace('Z', '+00:00')).astimezone(timezone(timedelta(hours=5, minutes=30)))
        return t.strftime('%d %b %Y, %I:%M %p')
    except (TypeError, ValueError):
        return str(iso)
