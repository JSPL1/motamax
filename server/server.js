'use strict';
/*
 * Motamax website + enquiry portal server.
 *   - Serves the static website (whitelisted folders/pages only)
 *   - Public:  POST /api/enquiries
 *   - Staff:   /api/auth/*, /api/enquiries/*, /api/stats, /api/users, /api/settings/mail
 *
 * Env: PORT, NODE_ENV, SESSION_SECRET (required in production), DATABASE_URL (optional, Postgres),
 *      ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME (creates the first admin when no users exist).
 */
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

// minimal .env loader for local runs (no dependency)
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const express = require('express');
const createStore = require('./store');
const sec = require('./security');
const mailer = require('./mailer');
const media = require('./media');
const activity = require('./activity');
const geoip = require('./geoip');
const initComplaints = require('./complaints');

const ROOT = path.join(__dirname, '..');
const PROD = process.env.NODE_ENV === 'production';
const SESSION_TTL = 1000 * 60 * 60 * 12; // 12 hours
const COOKIE = 'mmx_session';

const STATUSES = ['new', 'contacted', 'follow_up', 'site_visit', 'quoted', 'won', 'lost'];
const CLOSED = new Set(['won', 'lost']);
const ROLES = ['admin', 'telecaller', 'engineer', 'client'];
const FIELD_ROLES = ['engineer', 'client']; // use only the Complaints module
// extra profile fields for clients and engineers (all optional): name -> max length
const PROFILE = { company: 160, designation: 80, altPhone: 40, address: 300, city: 80, state: 80, pincode: 12, gstin: 20, employeeCode: 40, area: 160, contract: 60, contractFrom: 10, contractTo: 10, ccEmails: 400 };
const PROFILE_MULTI = { sites: 1500, notes: 1500 };
const RESET_TTL_H = 48;
let BASE_URL = 'http://localhost:' + (Number(process.env.PORT) || 5510) + '/';
const TYPES = {
  quote: 'Request a quotation', survey: 'Free site survey', callback: 'Call-back request',
  support: 'AMC / service support', brochure: 'Brochure request', partner: 'Vendor / partner', general: 'General enquiry',
};

const store = createStore();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

/* ---------------- security headers ---------------- */
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  if (PROD && req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

/* ---------------- static website (whitelist) ---------------- */
const PAGES = new Set(['index', 'about', 'services', 'solutions', 'maxtap', 'industries', 'stories', 'clients', 'work', 'contact', 'login', 'reset']);
// admin-uploaded replacement images / brochure are served in place of the originals
app.use(media.serveOverrides);
app.use('/assets', express.static(path.join(ROOT, 'assets'), { maxAge: 0, etag: true }));
for (const dir of ['css', 'js']) app.use('/' + dir, express.static(path.join(ROOT, dir), { maxAge: '7d' }));
app.use('/brochure', express.static(path.join(ROOT, 'brochure'), { maxAge: 0, index: 'brochure.html' }));
app.use('/portal', express.static(path.join(ROOT, 'portal'), { maxAge: 0 }));
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/favicon.ico', (req, res) => res.sendFile(path.join(ROOT, 'favicon.ico'), { maxAge: '7d' }));
app.get('/:page.html', (req, res, next) => (PAGES.has(req.params.page) ? res.sendFile(path.join(ROOT, req.params.page + '.html')) : next()));
app.get('/brochure', (req, res) => res.redirect('/assets/Motamax-Company-Profile.pdf'));

/* ---------------- api plumbing ---------------- */
app.use('/api', (req, res, next) => { BASE_URL = `${req.protocol}://${req.get('host')}/`; next(); });
app.use('/api', express.json({ limit: '64kb' }));

// CSRF guard: state-changing API calls must be JSON and same-origin
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.method === 'PUT' && (req.path === '/media' || /^\/complaints\/[A-Za-z0-9_-]+\/photos$/.test(req.path))) {
    // binary upload: require an explicit same-origin Origin header instead of a JSON body
    try { if (new URL(req.get('origin') || '').host === req.get('host')) return next(); } catch { /* fall through */ }
    return res.status(403).json({ error: 'Cross-origin upload blocked' });
  }
  if (!req.is('application/json')) return res.status(415).json({ error: 'JSON body required' });
  const origin = req.get('origin');
  if (origin) {
    const host = req.get('host');
    try { if (new URL(origin).host !== host) return res.status(403).json({ error: 'Cross-origin request blocked' }); } catch { return res.status(403).json({ error: 'Bad origin' }); }
  }
  next();
});

const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const setSession = (res, token, maxAge) => res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge, path: '/' });

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });

async function currentUser(req) {
  const s = sec.readSession(cookies(req)[COOKIE]);
  if (!s) return null;
  const u = await store.get('users', s.uid);
  if (!u || !u.active) return null;
  await activity.touchSeen(store, u);
  return u;
}
const requireUser = wrap(async (req, res, next) => {
  const u = await currentUser(req);
  if (!u) throw fail(401, 'Please log in');
  req.user = u; next();
});
// Enquiry CRM: admins and tele-callers (field engineers only use the Complaints module)
const requireCrm = (req, res, next) => (FIELD_ROLES.includes(req.user?.role) ? next(fail(403, 'Field engineers and clients use the Complaints module.')) : next());
const requireAdmin = (req, res, next) => (req.user?.role === 'admin' ? next() : next(fail(403, 'Admins only')));
const publicUser = (u) => ({ id: u.id, name: u.name, username: u.username || '', email: u.email || '', suspendedAt: u.suspendedAt || null, phone: u.phone || '', role: u.role, active: u.active, superAdmin: Boolean(u.superAdmin), availability: u.availability || 'available', createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null,
  owner: Boolean(u.owner), ...Object.fromEntries([...Object.keys(PROFILE), ...Object.keys(PROFILE_MULTI)].map((k) => [k, u[k] || ''])), fixedEngineerIds: u.fixedEngineerIds || [], level2EngineerIds: u.level2EngineerIds || [], skills: u.skills || [] });
async function profileFrom(b) {
  const out = {};
  for (const [k, n] of Object.entries(PROFILE)) if (k in b) out[k] = clean(b[k], n);
  for (const [k, n] of Object.entries(PROFILE_MULTI)) if (k in b) out[k] = cleanMultiline(b[k], n);
  if ('ccEmails' in out) {
    const lst = out.ccEmails.replace(/;/g, ',').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (!lst.every(isEmail)) throw fail(400, 'CC emails: enter valid addresses separated by commas.');
    out.ccEmails = lst.join(', ');
  }
  for (const k of ['contractFrom', 'contractTo']) if (out[k] && !/^\d{4}-\d{2}-\d{2}$/.test(out[k])) throw fail(400, 'Contract dates: use the date picker.');
  if (out.gstin) { out.gstin = out.gstin.toUpperCase(); if (!/^[0-9A-Z]{15}$/.test(out.gstin)) throw fail(400, 'GSTIN must be 15 letters / digits.'); }
  // Level 1 engineers (fixedEngineerIds) get the client's complaints first; Level 2 engineers take escalations
  let engs = null;
  for (const k of ['fixedEngineerIds', 'level2EngineerIds']) {
    if (!(k in b)) continue;
    engs = engs || new Set((await store.all('users')).filter((x) => ['engineer', 'admin'].includes(x.role)).map((x) => x.id));
    out[k] = [...new Set((b[k] || []).map(String))].filter((x) => engs.has(x)).slice(0, 5);
  }
  if ('skills' in b) out.skills = (b.skills || []).map((x) => clean(x, 80)).slice(0, 30);
  return out;
}

/* simple in-memory rate limiter */
function limiter(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip; const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ error: 'Too many requests. Please try again a little later.' });
    arr.push(now); hits.set(key, arr); next();
  };
}

const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
const cleanMultiline = (v, max = 4000) => String(v ?? '').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').trim().slice(0, max);
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const cleanUsername = (v) => String(v ?? '').trim().toLowerCase();
const isUsername = (v) => /^[a-z0-9][a-z0-9._-]{2,31}$/.test(v);
// last 10 digits of an Indian mobile number (+91 / 0 / spaces dropped), or '' if it is not one
const phone10 = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
// what a typed login id is matched against: a mobile number typed with +91 or spaces becomes its 10 digits
const loginKey = (v) => { const s = clean(v, 160).toLowerCase(); return /^[+\d\s()-]{10,}$/.test(s) ? phone10(s) : s; };
const now = () => new Date().toISOString();

/* ---------------- public: enquiries ---------------- */
app.post('/api/enquiries', limiter(8, 10 * 60 * 1000), wrap(async (req, res) => {
  const b = req.body || {};
  if (b.company_website) return res.json({ ok: true, ref: 'MMX' }); // honeypot: silently accept bots
  const type = TYPES[b.type] ? b.type : 'general';
  const e = {
    name: clean(b.name, 120), org: clean(b.org, 160), email: clean(b.email, 160).toLowerCase(), phone: clean(b.phone, 40),
    city: clean(b.city, 80), interest: clean(b.interest, 160), preferredTime: clean(b.preferredTime, 80),
    message: cleanMultiline(b.message, 4000), source: clean(b.source, 120),
  };
  e.visitorId = String(cookies(req).mmx_vid || '').slice(0, 10); // links website visits to this enquiry
  if (!e.name) throw fail(400, 'Please enter your name.');
  if (!e.phone && !e.email) throw fail(400, 'Please enter a phone number or email so we can reach you.');
  if (e.email && !isEmail(e.email)) throw fail(400, 'Please enter a valid email address.');
  if (type === 'brochure' && !e.email) throw fail(400, 'Please enter your email to receive the brochure.');

  const created = await createEnquiry({ ...e, type }, { id: null, name: 'Website' }, 'website');

  // brochure requests are answered automatically when email is configured
  if (type === 'brochure') {
    const s = await mailer.loadSettings(store);
    if (s.autoBrochure && mailer.isConfigured(s)) {
      const subject = 'Motamax India — Company Profile';
      const text = `Dear ${e.name},\n\nThank you for your interest in Motamax India. Please find our company profile attached.\n\nWe deliver end-to-end Solution Architecture, Automation and Infrastructure Development — from requirement analysis to commissioning and maintenance.\n\nOur team will be glad to discuss your requirement. Simply reply to this email or call +91 99380 41356.\n\nWarm regards,`;
      mailer.send(store, { to: e.email, subject, text, attachBrochure: true })
        .then((r) => logEmail(created.id, { by: null, byName: 'Auto-reply', to: e.email, subject, attachBrochure: true, ok: true, savedToSent: r.savedToSent }))
        .catch((err) => logEmail(created.id, { by: null, byName: 'Auto-reply', to: e.email, subject, attachBrochure: true, ok: false, error: err.message }));
    }
  }
  res.status(201).json({ ok: true, ref: created.ref });
}));

async function createEnquiry(e, actor, channel) {
  const seq = await store.nextSeq('enquiry');
  const yy = String(new Date().getFullYear()).slice(2);
  const doc = {
    id: sec.newId(), ref: `MMX-${yy}-${String(seq).padStart(4, '0')}`,
    ...e, typeLabel: TYPES[e.type], channel,
    status: 'new', priority: 'normal', assigneeId: null, assigneeName: null, claimedAt: null,
    followUpAt: null, firstContactAt: null, createdAt: now(), updatedAt: now(),
    history: [{ at: now(), by: actor.id, byName: actor.name, action: 'created', note: channel === 'website' ? `Submitted from ${e.source || 'website'}` : 'Added by staff' }],
    emails: [],
  };
  return store.insert('enquiries', doc);
}

async function logEmail(id, entry) {
  await store.update('enquiries', id, (d) => {
    d.emails = d.emails || [];
    d.emails.push({ at: now(), ...entry });
    d.history.push({ at: now(), by: entry.by, byName: entry.byName, action: entry.ok ? 'email_sent' : 'email_failed', note: `${entry.subject} → ${entry.to}${entry.attachBrochure ? ' (brochure attached)' : ''}${entry.error ? ' — ' + entry.error : ''}` });
    d.updatedAt = now();
    return d;
  });
}

/* ---------------- auth ---------------- */
app.post('/api/auth/login', limiter(10, 5 * 60 * 1000), wrap(async (req, res) => {
  const login = loginKey(req.body?.login ?? req.body?.email);
  const password = String(req.body?.password || '');
  const users = await store.all('users');
  const u = login && users.find((x) => x.email === login || x.username === login);
  if (!u || !sec.verifyPassword(password, u.passHash)) {
    await activity.recordLogin(store, req, u, login, false, u ? 'Wrong password' : 'Unknown user');
    throw fail(401, 'Incorrect username/email or password.');
  }
  if (!u.active) {
    await activity.recordLogin(store, req, u, login, false, 'Account suspended');
    throw fail(403, 'This account is suspended. Please contact your administrator.');
  }
  await activity.recordLogin(store, req, u, login, true);
  const ttl = req.body?.remember ? SESSION_TTL * 14 : SESSION_TTL;
  setSession(res, sec.signSession({ uid: u.id }, ttl), ttl);
  res.json({ user: publicUser(u) });
}));
app.post('/api/auth/logout', (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.json({ ok: true }); });
app.get('/api/auth/me', requireUser, (req, res) => res.json({ user: publicUser(req.user) }));
app.post('/api/auth/password', requireUser, wrap(async (req, res) => {
  const { current, next } = req.body || {};
  if (!sec.verifyPassword(current, req.user.passHash)) throw fail(400, 'Current password is incorrect.');
  if (String(next || '').length < 8) throw fail(400, 'New password must be at least 8 characters.');
  await store.update('users', req.user.id, (d) => { d.passHash = sec.hashPassword(next); return d; });
  res.json({ ok: true });
}));
const tokenHash = (t) => crypto.createHash('sha256').update('mmx-reset:' + String(t)).digest('hex');
/* One-time reset link (48 h), emailed to the user. Returns { sent, link }; the link goes back to admins only when email fails. */
async function sendResetLink(target, actorName) {
  const token = crypto.randomBytes(32).toString('base64url');
  const exp = new Date(Date.now() + RESET_TTL_H * 3600000).toISOString();
  await store.update('users', target.id, (d) => ({ ...d, resetHash: tokenHash(token), resetExp: exp }));
  const link = `${BASE_URL}reset.html?t=${token}`;
  if (!target.email) return { sent: false, link };
  const key = mailer.isConfigured(await mailer.loadSettings(store, 'mail-complaints')) ? 'mail-complaints' : 'mail';
  if (!mailer.isConfigured(await mailer.loadSettings(store, key))) return { sent: false, link };
  const login = [...new Set([target.email, target.username].filter(Boolean))].join(' or ');
  // an account that has never logged in gets a welcome with the link to set its first password
  const welcome = actorName && !target.lastLoginAt;
  const subject = welcome ? 'Your Motamax service portal login' : 'Reset your Motamax portal password';
  const text = welcome
    ? `Dear ${target.name},\n\nA login has been created for you${target.company ? ' (' + target.company + ')' : ''} on the Motamax service portal, where you can register complaints and follow them until they are resolved.\n\n`
      + `Set your password here (the link works once and expires in ${RESET_TTL_H} hours):\n${link}\n\nYour login: ${login}\n\nMotamax Service Desk`
    : `Dear ${target.name},\n\nA password reset was requested for your Motamax portal account${actorName ? ' by ' + actorName : ''}.\n\n`
      + `Set a new password here (the link works once and expires in ${RESET_TTL_H} hours):\n${link}\n\nYour login: ${login}\n\nIf you did not ask for this, you can ignore this email.\n\nMotamax Service Desk`;
  try { await mailer.send(store, { to: target.email, subject, text, key }); return { sent: true, link }; }
  catch (e) { console.warn('[mail] reset email failed:', e.message); return { sent: false, link }; }
}
app.post('/api/auth/forgot', limiter(5, 15 * 60 * 1000), wrap(async (req, res) => {
  const login = loginKey(req.body?.login);
  const u = login && (await store.all('users')).find((x) => x.email === login || x.username === login);
  if (u && u.active && u.email) await sendResetLink(u);
  // same answer either way, so the form does not reveal which accounts exist
  res.json({ ok: true });
}));
app.post('/api/auth/reset', limiter(10, 15 * 60 * 1000), wrap(async (req, res) => {
  const t = String(req.body?.token || ''); const pw = String(req.body?.password || '');
  if (pw.length < 8) throw fail(400, 'Password must be at least 8 characters.');
  const hsh = tokenHash(t);
  const u = t && (await store.all('users')).find((x) => x.resetHash && x.resetHash.length === hsh.length && crypto.timingSafeEqual(Buffer.from(x.resetHash), Buffer.from(hsh)));
  if (!u || !u.active || new Date(u.resetExp) < new Date()) throw fail(400, 'This reset link is invalid or has expired. Ask your administrator for a new one.');
  await store.update('users', u.id, (d) => ({ ...d, passHash: sec.hashPassword(pw), resetHash: null, resetExp: null }));
  res.json({ ok: true, login: u.username || u.email });
}));

/* ---------------- enquiries (staff) ---------------- */
const canSee = (u, e) => u.role === 'admin' || !e.assigneeId || e.assigneeId === u.id;
const canEdit = (u, e) => u.role === 'admin' || e.assigneeId === u.id;
const summary = (e) => {
  const { history, emails, ...rest } = e;
  return { ...rest, emailCount: (emails || []).length, lastActivityAt: history?.[history.length - 1]?.at || e.createdAt };
};

app.get('/api/enquiries', requireUser, requireCrm, wrap(async (req, res) => {
  const scope = req.query.scope || (req.user.role === 'admin' ? 'all' : 'mine');
  const q = clean(req.query.q, 80).toLowerCase();
  let list = (await store.all('enquiries')).filter((e) => canSee(req.user, e));
  if (scope === 'pool') list = list.filter((e) => !e.assigneeId && !CLOSED.has(e.status));
  if (scope === 'mine') list = list.filter((e) => e.assigneeId === req.user.id);
  if (req.query.status) list = list.filter((e) => e.status === req.query.status);
  if (req.query.type) list = list.filter((e) => e.type === req.query.type);
  if (req.query.assignee) list = list.filter((e) => (req.query.assignee === 'none' ? !e.assigneeId : e.assigneeId === req.query.assignee));
  if (q) list = list.filter((e) => [e.ref, e.name, e.org, e.email, e.phone, e.city, e.interest, e.message].join(' ').toLowerCase().includes(q));
  list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json({ enquiries: list.map(summary) });
}));

app.post('/api/enquiries/manual', requireUser, requireCrm, wrap(async (req, res) => {
  const b = req.body || {};
  const type = TYPES[b.type] ? b.type : 'general';
  const e = { name: clean(b.name, 120), org: clean(b.org, 160), email: clean(b.email, 160).toLowerCase(), phone: clean(b.phone, 40), city: clean(b.city, 80), interest: clean(b.interest, 160), preferredTime: clean(b.preferredTime, 80), message: cleanMultiline(b.message), source: clean(b.source || 'Phone / walk-in', 120), type };
  if (!e.name || (!e.phone && !e.email)) throw fail(400, 'Name and a phone or email are required.');
  let doc = await createEnquiry(e, req.user, 'manual');
  if (b.claim) doc = await claim(doc.id, req.user);
  res.status(201).json({ enquiry: doc });
}));

app.get('/api/enquiries/export.csv', requireUser, requireAdmin, wrap(async (req, res) => {
  const list = (await store.all('enquiries')).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const cols = ['ref', 'createdAt', 'typeLabel', 'status', 'assigneeName', 'claimedAt', 'name', 'org', 'phone', 'email', 'city', 'interest', 'preferredTime', 'followUpAt', 'source', 'message'];
  const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  // neutralise spreadsheet formulas
  const safe = (v) => { const s = String(v ?? ''); return /^[=+\-@]/.test(s) ? "'" + s : s; };
  const csv = [cols.join(','), ...list.map((e) => cols.map((c) => cell(safe(e[c]))).join(','))].join('\n');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="motamax-enquiries-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('﻿' + csv);
}));

app.get('/api/enquiries/:id', requireUser, requireCrm, wrap(async (req, res) => {
  const e = await store.get('enquiries', req.params.id);
  if (!e || !canSee(req.user, e)) throw fail(404, 'Enquiry not found');
  res.json({ enquiry: e });
}));

async function claim(id, user) {
  let conflict = null;
  const doc = await store.update('enquiries', id, (d) => {
    if (d.assigneeId && d.assigneeId !== user.id) { conflict = d.assigneeName; return null; }
    if (d.assigneeId === user.id) return d;
    d.assigneeId = user.id; d.assigneeName = user.name; d.claimedAt = now(); d.updatedAt = now();
    d.history.push({ at: now(), by: user.id, byName: user.name, action: 'claimed', note: `Taken into ${user.name}'s bucket` });
    return d;
  });
  if (conflict) throw fail(409, `Already taken by ${conflict}.`);
  if (!doc) throw fail(404, 'Enquiry not found');
  return doc;
}

app.post('/api/enquiries/:id/claim', requireUser, requireCrm, wrap(async (req, res) => res.json({ enquiry: await claim(req.params.id, req.user) })));

app.post('/api/enquiries/:id/release', requireUser, requireCrm, wrap(async (req, res) => {
  let denied = false;
  const doc = await store.update('enquiries', req.params.id, (d) => {
    if (!canEdit(req.user, d)) { denied = true; return null; }
    if (!d.assigneeId) return d;
    d.history.push({ at: now(), by: req.user.id, byName: req.user.name, action: 'released', note: `Returned to open pool from ${d.assigneeName}'s bucket` });
    d.assigneeId = null; d.assigneeName = null; d.claimedAt = null; d.updatedAt = now();
    return d;
  });
  if (denied) throw fail(403, 'Only the owner or an admin can release this enquiry.');
  if (!doc) throw fail(404, 'Enquiry not found');
  res.json({ enquiry: doc });
}));

app.post('/api/enquiries/:id/assign', requireUser, requireAdmin, wrap(async (req, res) => {
  const target = await store.get('users', String(req.body?.userId || ''));
  if (!target || !target.active) throw fail(400, 'Choose an active user.');
  const doc = await store.update('enquiries', req.params.id, (d) => {
    d.history.push({ at: now(), by: req.user.id, byName: req.user.name, action: 'assigned', note: `Assigned to ${target.name}${d.assigneeName ? ` (was ${d.assigneeName})` : ''}` });
    d.assigneeId = target.id; d.assigneeName = target.name; d.claimedAt = now(); d.updatedAt = now();
    return d;
  });
  if (!doc) throw fail(404, 'Enquiry not found');
  res.json({ enquiry: doc });
}));

app.patch('/api/enquiries/:id', requireUser, requireCrm, wrap(async (req, res) => {
  const b = req.body || {};
  let denied = false;
  const doc = await store.update('enquiries', req.params.id, (d) => {
    if (!canEdit(req.user, d)) { denied = true; return null; }
    const note = cleanMultiline(b.note, 2000);
    const entry = { at: now(), by: req.user.id, byName: req.user.name, action: 'updated' };
    if (b.status && STATUSES.includes(b.status) && b.status !== d.status) {
      entry.action = 'status'; entry.from = d.status; entry.to = b.status;
      if (!d.firstContactAt && b.status !== 'new') d.firstContactAt = now();
      d.status = b.status;
    }
    if (b.followUpAt !== undefined) d.followUpAt = b.followUpAt ? new Date(b.followUpAt).toISOString() : null;
    if (b.priority && ['low', 'normal', 'high'].includes(b.priority)) d.priority = b.priority;
    if (note) entry.note = note;
    if (entry.action === 'updated' && !note && b.followUpAt === undefined && !b.priority) return d;
    if (b.followUpAt) entry.note = [entry.note, `Follow-up on ${new Date(b.followUpAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}`].filter(Boolean).join(' · ');
    d.history.push(entry); d.updatedAt = now();
    return d;
  });
  if (denied) throw fail(403, 'Take this enquiry into your bucket before updating it.');
  if (!doc) throw fail(404, 'Enquiry not found');
  res.json({ enquiry: doc });
}));

app.delete('/api/enquiries/:id', requireUser, requireAdmin, wrap(async (req, res) => {
  await store.remove('enquiries', req.params.id); res.json({ ok: true });
}));

app.post('/api/enquiries/:id/email', requireUser, requireCrm, wrap(async (req, res) => {
  const e = await store.get('enquiries', req.params.id);
  if (!e || !canSee(req.user, e)) throw fail(404, 'Enquiry not found');
  if (!canEdit(req.user, e)) throw fail(403, 'Take this enquiry into your bucket before emailing.');
  const to = clean(req.body?.to || e.email, 160);
  const subject = clean(req.body?.subject, 200);
  const text = cleanMultiline(req.body?.body, 8000);
  if (!isEmail(to)) throw fail(400, 'This enquiry has no valid email address.');
  if (!subject || !text) throw fail(400, 'Subject and message are required.');
  try {
    const r = await mailer.send(store, { to, subject, text, attachBrochure: Boolean(req.body?.attachBrochure), senderName: req.user.name, replyTo: req.user.email });
    await logEmail(e.id, { by: req.user.id, byName: req.user.name, to, subject, attachBrochure: Boolean(req.body?.attachBrochure), ok: true, savedToSent: r.savedToSent });
    if (e.status === 'new' && canEdit(req.user, e)) {
      await store.update('enquiries', e.id, (d) => { d.status = 'contacted'; d.firstContactAt ||= now(); d.history.push({ at: now(), by: req.user.id, byName: req.user.name, action: 'status', from: 'new', to: 'contacted', note: 'Auto-updated after email' }); return d; });
    }
    res.json({ ok: true, savedToSent: r.savedToSent, imapError: r.imapError, enquiry: await store.get('enquiries', e.id) });
  } catch (err) {
    if (err.status) throw err;
    await logEmail(e.id, { by: req.user.id, byName: req.user.name, to, subject, attachBrochure: Boolean(req.body?.attachBrochure), ok: false, error: err.message });
    throw fail(502, 'Email could not be sent: ' + err.message);
  }
}));

/* ---------------- stats ---------------- */
function buildStats(list, users) {
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const byType = Object.fromEntries(Object.keys(TYPES).map((t) => [t, 0]));
  for (const e of list) { byStatus[e.status] = (byStatus[e.status] || 0) + 1; byType[e.type] = (byType[e.type] || 0) + 1; }
  const won = byStatus.won, lost = byStatus.lost;
  const days = 30; const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - (days - 1));
  const trend = Array.from({ length: days }, (_, i) => { const d = new Date(start); d.setDate(d.getDate() + i); return { date: d.toISOString().slice(0, 10), created: 0, won: 0 }; });
  const idx = (iso) => Math.floor((new Date(iso) - start) / 86400000);
  for (const e of list) {
    const i = idx(e.createdAt); if (i >= 0 && i < days) trend[i].created++;
    const w = e.history?.find((h) => h.action === 'status' && h.to === 'won');
    if (w) { const j = idx(w.at); if (j >= 0 && j < days) trend[j].won++; }
  }
  const byUser = users.filter((u) => u.role === 'telecaller' || list.some((e) => e.assigneeId === u.id)).map((u) => {
    const mine = list.filter((e) => e.assigneeId === u.id);
    const st = Object.fromEntries(STATUSES.map((s) => [s, mine.filter((e) => e.status === s).length]));
    const resp = mine.filter((e) => e.firstContactAt && e.claimedAt).map((e) => (new Date(e.firstContactAt) - new Date(e.claimedAt)) / 3600000).filter((h) => h >= 0);
    const closed = st.won + st.lost;
    return { id: u.id, name: u.name, role: u.role, active: u.active, total: mine.length, open: mine.length - closed, byStatus: st, conversion: closed ? Math.round((st.won / closed) * 100) : null, avgFirstResponseHrs: resp.length ? +(resp.reduce((a, b) => a + b, 0) / resp.length).toFixed(1) : null, followUpsDue: mine.filter((e) => e.followUpAt && !CLOSED.has(e.status) && new Date(e.followUpAt) <= new Date()).length };
  });
  const recent = list.flatMap((e) => (e.history || []).filter((h) => ['claimed', 'assigned', 'released', 'status'].includes(h.action)).map((h) => ({ ...h, ref: e.ref, enquiryId: e.id, name: e.name, currentStatus: e.status, assigneeName: e.assigneeName })))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20);
  return {
    totals: { total: list.length, unassigned: list.filter((e) => !e.assigneeId && !CLOSED.has(e.status)).length, inProgress: list.filter((e) => e.assigneeId && !CLOSED.has(e.status)).length, won, lost, conversion: won + lost ? Math.round((won / (won + lost)) * 100) : null, followUpsDue: list.filter((e) => e.followUpAt && !CLOSED.has(e.status) && new Date(e.followUpAt) <= new Date()).length },
    byStatus, byType, typeLabels: TYPES, trend, byUser, recent,
  };
}

app.get('/api/stats', requireUser, requireCrm, wrap(async (req, res) => {
  const all = await store.all('enquiries');
  const users = await store.all('users');
  if (req.user.role === 'admin') return res.json(buildStats(all, users));
  const mine = all.filter((e) => e.assigneeId === req.user.id);
  const s = buildStats(mine, [req.user]);
  s.totals.unassigned = all.filter((e) => !e.assigneeId && !CLOSED.has(e.status)).length;
  res.json(s);
}));

app.get('/api/meta', requireUser, requireCrm, (req, res) => res.json({ statuses: STATUSES, types: TYPES }));

/* ---------------- users (admin) ---------------- */
app.get('/api/users', requireUser, wrap(async (req, res) => {
  const users = (await store.all('users')).sort((a, b) => a.name.localeCompare(b.name));
  // telecallers see only names (for display); admins get full records
  if (req.user.role === 'client') return res.json({ users: [] });
  res.json({ users: req.user.role === 'admin' ? users.map(publicUser) : users.filter((u) => u.active).map((u) => ({ id: u.id, name: u.name, role: u.role })) });
}));
// Super admins: anyone except the owner account (from the environment), which only manages itself.
// Admins: tele-callers, field engineers and clients.
const canManage = (actor, target) => {
  if (target.owner || (target.superAdmin && !actor.superAdmin)) return actor.id === target.id;
  if (actor.superAdmin) return true;
  return ['telecaller', 'engineer', 'client'].includes(target.role) || actor.id === target.id;
};
async function releaseOpenEnquiries(userDoc, actor, reason) {
  let released = 0;
  for (const e of await store.all('enquiries')) {
    if (e.assigneeId !== userDoc.id || CLOSED.has(e.status)) continue;
    await store.update('enquiries', e.id, (d) => {
      d.history.push({ at: now(), by: actor.id, byName: actor.name, action: 'released', note: `Returned to open pool - ${userDoc.name} ${reason}` });
      d.assigneeId = null; d.assigneeName = null; d.claimedAt = null; d.updatedAt = now();
      return d;
    });
    released++;
  }
  return released;
}

app.post('/api/users', requireUser, requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const email = clean(b.email, 160).toLowerCase();
  let username = cleanUsername(b.username);
  const field = FIELD_ROLES.includes(b.role);
  if (field) {
    // clients and field engineers log in with their email or mobile number
    if (!email) throw fail(400, 'Email is required.');
    username = phone10(b.phone);
    if (!username) throw fail(400, 'Enter a 10-digit mobile number.');
  }
  if (!clean(b.name)) throw fail(400, 'Name is required.');
  if (!username && !email) throw fail(400, 'Give the user a username or an email to log in with.');
  if (username && !isUsername(username)) throw fail(400, 'Username: 3-32 characters, letters, numbers, dot, dash or underscore.');
  if (email && !isEmail(email)) throw fail(400, 'Please enter a valid email address.');
  if (String(b.password || '').length < 8) throw fail(400, 'Password must be at least 8 characters.');
  if (b.role === 'admin' && !req.user.superAdmin) throw fail(403, 'Only the super admin can create admin accounts.');
  const all = await store.all('users');
  if (username && all.some((u) => u.username === username || u.email === username)) throw fail(409, field ? 'A login with this mobile number already exists.' : 'This username is already taken.');
  if (email && all.some((u) => u.email === email || u.username === email)) throw fail(409, 'A user with this email already exists.');
  const role = ROLES.includes(b.role) ? b.role : 'telecaller';
  if (role === 'client' && !clean(b.company)) throw fail(400, 'Company name is required for a client.');
  const u = { id: sec.newId(), name: clean(b.name, 120), username, email, phone: clean(b.phone, 40), role, active: true, passHash: sec.hashPassword(b.password), createdAt: now(), createdBy: req.user.name, ...(await profileFrom(b)) };
  await store.insert('users', u);
  res.status(201).json({ user: publicUser(u) });
}));
app.patch('/api/users/:id', requireUser, requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const target = await store.get('users', req.params.id);
  if (!target) throw fail(404, 'User not found');
  if (!canManage(req.user, target)) throw fail(403, target.superAdmin ? 'The super admin account can only be changed by the super admin.' : 'Only the super admin can manage admin accounts.');
  if (target.superAdmin && (b.active === false || (b.role && b.role !== 'admin'))) throw fail(400, 'The super admin cannot be suspended or demoted.');
  if (req.params.id === req.user.id && (b.active === false || (b.role && b.role !== 'admin'))) throw fail(400, 'You cannot deactivate or demote your own account.');
  if (b.role === 'admin' && target.role !== 'admin' && !req.user.superAdmin) throw fail(403, 'Only the super admin can make someone an admin.');
  if (b.password !== undefined && String(b.password).length < 8) throw fail(400, 'Password must be at least 8 characters.');
  if ('superAdmin' in b) {
    if (!req.user.superAdmin) throw fail(403, 'Only a super admin can grant super admin.');
    if (target.owner || target.id === req.user.id) throw fail(400, 'This account keeps its super admin rights.');
    if (b.superAdmin && target.role !== 'admin' && b.role !== 'admin') throw fail(400, 'Only admins can be made super admin.');
  }
  const prof = await profileFrom(b);
  const lc = (v) => clean(v, 160).toLowerCase();
  const newRole = ROLES.includes(b.role) && !target.superAdmin ? b.role : target.role;
  const fieldUser = FIELD_ROLES.includes(newRole);
  if (fieldUser) {
    // clients and field engineers log in with their email or mobile number
    if (!(b.email !== undefined ? lc(b.email) : target.email)) throw fail(400, 'Email is required.');
    b.username = phone10(b.phone !== undefined ? b.phone : target.phone);
    if (!b.username) throw fail(400, 'Enter a 10-digit mobile number.');
  }
  if (b.email && !isEmail(lc(b.email))) throw fail(400, 'Please enter a valid email address.');
  if (b.username && !isUsername(cleanUsername(b.username))) throw fail(400, 'Username: 3-32 characters, letters, numbers, dot, dash or underscore.');
  const others = (await store.all('users')).filter((u) => u.id !== req.params.id);
  if (b.username && others.some((u) => u.username === cleanUsername(b.username) || u.email === cleanUsername(b.username))) throw fail(409, fieldUser ? 'A login with this mobile number already exists.' : 'This username is already taken.');
  if (b.email && others.some((u) => u.email === lc(b.email) || u.username === lc(b.email))) throw fail(409, 'A user with this email already exists.');
  const doc = await store.update('users', req.params.id, (u) => {
    if (b.name) u.name = clean(b.name, 120);
    if (b.phone !== undefined) u.phone = clean(b.phone, 40);
    if (b.username !== undefined) u.username = cleanUsername(b.username);
    if (b.email !== undefined) u.email = lc(b.email);
    if (!u.username && !u.email) return null;
    if (b.role && ROLES.includes(b.role) && !u.superAdmin) u.role = b.role;
    if (typeof b.active === 'boolean' && b.active !== u.active && !u.superAdmin) {
      u.active = b.active;
      u.suspendedAt = b.active ? null : now();
      u.suspendedBy = b.active ? null : req.user.name;
    }
    if (b.password) u.passHash = sec.hashPassword(b.password);
    Object.assign(u, prof);
    if ('superAdmin' in b && !u.owner) u.superAdmin = Boolean(b.superAdmin) && u.role === 'admin';
    if (u.role !== 'admin') u.superAdmin = false;
    return u;
  });
  if (!doc) throw fail(400, 'The user would be left without a username or email.');
  const released = b.active === false && b.releaseOpen ? await releaseOpenEnquiries(doc, req.user, 'was suspended') : 0;
  res.json({ user: publicUser(doc), released });
}));
app.delete('/api/users/:id', requireUser, requireAdmin, wrap(async (req, res) => {
  if (!req.user.superAdmin) throw fail(403, 'Only the super admin can delete users.');
  const target = await store.get('users', req.params.id);
  if (!target) throw fail(404, 'User not found');
  if (target.superAdmin || target.id === req.user.id) throw fail(400, 'A super admin cannot be deleted. Remove the super admin rights first.');
  const released = await releaseOpenEnquiries(target, req.user, 'was deleted');
  await store.remove('users', target.id);
  res.json({ ok: true, released });
}));
/* Bulk add / update client logins from a spreadsheet. rows: [{company, name, phone, email, ..., level1, level2}].
   dryRun only checks. A client whose mobile number or email already exists is updated, not duplicated. */
const IMPORT_FIELDS = ['company', 'name', 'phone', 'email', ...Object.keys(PROFILE), ...Object.keys(PROFILE_MULTI)];
app.post('/api/users/import', requireUser, requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) throw fail(400, 'No rows to import.');
  if (rows.length > 1000) throw fail(400, 'Import at most 1000 clients at a time.');
  const dry = Boolean(b.dryRun);
  const users = await store.all('users');
  const engs = users.filter((x) => ['engineer', 'admin'].includes(x.role) && x.active);
  const findEngs = (txt) => {
    const ids = []; const bad = [];
    for (const part of String(txt ?? '').split(/[;,/\n]+/)) {
      const p = part.trim().toLowerCase(); if (!p) continue;
      const m = engs.find((e) => (phone10(p) && phone10(e.phone) === phone10(p)) || (e.email || '') === p || e.name.trim().toLowerCase() === p || (e.username || '') === p);
      if (m) ids.push(m.id); else bad.push(part.trim());
    }
    return { ids, bad };
  };
  const results = []; const seen = new Set(); const toLink = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] && typeof rows[i] === 'object' ? rows[i] : {};
    const out = { row: i + 1, company: clean(r.company, 160), name: clean(r.name, 120) };
    try {
      const email = clean(r.email, 160).toLowerCase(); const mob = phone10(r.phone);
      if (!out.company) throw fail(400, 'Company name is missing.');
      if (!out.name) throw fail(400, 'Contact person is missing.');
      if (!mob) throw fail(400, 'Mobile number must have 10 digits.');
      if (!email || !isEmail(email)) throw fail(400, 'A valid email is required.');
      if (seen.has(mob) || seen.has(email)) throw fail(400, 'Same mobile number or email as an earlier row.');
      seen.add(mob); seen.add(email);
      const data = Object.fromEntries(IMPORT_FIELDS.filter((k) => r[k] !== undefined && r[k] !== null && r[k] !== '').map((k) => [k, r[k]]));
      const l1 = findEngs(r.level1); const l2 = findEngs(r.level2);
      if (l1.bad.length || l2.bad.length) throw fail(400, `Engineer not found: ${[...l1.bad, ...l2.bad].join(', ')} (use the engineer's mobile, email or exact name).`);
      if (l1.ids.length) data.fixedEngineerIds = l1.ids;
      if (l2.ids.length) data.level2EngineerIds = l2.ids;
      const prof = await profileFrom(data);
      const same = users.filter((x) => x.username === mob || x.email === email || x.username === email);
      if (same.some((x) => x.role !== 'client')) throw fail(409, 'This mobile number or email belongs to a staff or engineer login.');
      if (new Set(same.map((x) => x.id)).size > 1) throw fail(409, 'The mobile number and email belong to two different clients.');
      out.action = same.length ? 'update' : 'create';
      out.level1 = engs.filter((e) => l1.ids.includes(e.id)).map((e) => e.name);
      out.level2 = engs.filter((e) => l2.ids.includes(e.id)).map((e) => e.name);
      if (!dry) {
        const fields = { name: out.name, phone: clean(r.phone, 40), email, username: mob, ...prof };
        let doc;
        if (same.length) doc = await store.update('users', same[0].id, (d) => ({ ...d, ...fields }));
        else {
          doc = { id: sec.newId(), role: 'client', active: true, createdAt: now(), createdBy: req.user.name, passHash: sec.hashPassword(crypto.randomBytes(18).toString('base64url')), ...fields };
          await store.insert('users', doc); users.push(doc); toLink.push(doc);
        }
        out.id = doc.id;
      }
      out.ok = true;
    } catch (e) {
      if (!e.status) throw e;
      out.ok = false; out.error = e.message;
    }
    results.push(out);
  }
  const resp = { results, created: results.filter((x) => x.ok && x.action === 'create').length, updated: results.filter((x) => x.ok && x.action === 'update').length,
    failed: results.filter((x) => !x.ok).length, dryRun: dry, linksQueued: 0 };
  if (!dry && b.sendLinks && toLink.length) {
    const name = req.user.name;
    (async () => { for (const u of toLink) { try { await sendResetLink(u, name); } catch (e) { console.warn('[mail] welcome email failed:', e.message); } } })();
    resp.linksQueued = toLink.length;
  }
  res.json(resp);
}));
app.post('/api/users/:id/reset-link', requireUser, requireAdmin, wrap(async (req, res) => {
  const target = await store.get('users', req.params.id);
  if (!target) throw fail(404, 'User not found');
  if (!canManage(req.user, target)) throw fail(403, 'You cannot manage this account.');
  if (!target.active) throw fail(400, 'Reactivate the account first.');
  const { sent, link } = await sendResetLink(target, req.user.name);
  res.json({ ok: true, sent, to: sent ? target.email : null, link: sent ? null : link });
}));

/* ---------------- site settings (loader, badges) + visitor counter ---------------- */
const LOADER_STYLES = ['orbit', 'pulse', 'curtain', 'progress', 'ripple', 'flip', 'typewriter', 'tiles', 'particles', 'spotlight', 'zoom-nav'];
const LOGO_ANIMS = ['spin-in', 'bounce', 'flip-y', 'heartbeat', 'glow', 'swing', 'blur-in', 'float', 'shimmer', 'elastic'];
const FREQUENCIES = ['always', 'session', 'off'];
const BADGE_POSITIONS = ['footer', 'contact', 'float-left', 'float-right', 'hidden'];
// retired spots (home hero, page banners, the CTA band) now mean hidden
const LEGACY_POSITIONS = { hero: 'hidden', banner: 'hidden', cta: 'hidden' };
const DEFAULT_SITE = {
  loader: { style: 'zoom-nav', logoAnim: 'elastic', frequency: 'session', minMs: 1400 },
  badges: [
    { id: 'badge-1', label: 'Services emblem (gold)', position: 'hidden', source: 'badge', enabled: true },
    { id: 'badge-2', label: 'Solution Architect badge', position: 'footer', source: 'badge', enabled: true },
  ],
  showVisitors: true,
};
async function loadSite() {
  const doc = (await store.get('settings', 'site')) || {};
  const saved = Object.fromEntries((doc.badges || []).filter((b) => b && b.id).map((b) => [b.id, b]));
  const badges = DEFAULT_SITE.badges.map((b) => {
    const s = saved[b.id] || {};
    const merged = { ...b, ...Object.fromEntries(Object.entries(s).filter(([k]) => ['position', 'source', 'enabled'].includes(k))) };
    merged.position = LEGACY_POSITIONS[merged.position] || merged.position;
    return merged;
  });
  return { loader: { ...DEFAULT_SITE.loader, ...(doc.loader || {}) }, badges, showVisitors: doc.showVisitors ?? DEFAULT_SITE.showVisitors, maxtapScreens: Boolean(doc.maxtapScreens) };
}
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
async function visitorCounts() {
  const v = (await store.get('settings', 'visitors')) || {};
  return { total: v.unique || 0, pageviews: v.pageviews || 0, today: (v.days || {})[todayKey()] || 0 };
}
app.get('/api/site', wrap(async (req, res) => {
  const s = await loadSite();
  res.set('Cache-Control', 'no-cache');
  res.json({ ...s, social: await loadSocial(), visitors: s.showVisitors ? await visitorCounts() : null, options: { styles: LOADER_STYLES, logoAnims: LOGO_ANIMS, frequencies: FREQUENCIES, positions: BADGE_POSITIONS } });
}));
app.put('/api/site', requireUser, requireAdmin, wrap(async (req, res) => {
  if (!req.user.superAdmin) throw fail(403, 'Only the super admin can change site appearance.');
  const b = req.body || {};
  const cur = await loadSite();
  const loader = { ...cur.loader };
  const lb = b.loader || {};
  if (LOADER_STYLES.includes(lb.style)) loader.style = lb.style;
  if (LOGO_ANIMS.includes(lb.logoAnim)) loader.logoAnim = lb.logoAnim;
  if (FREQUENCIES.includes(lb.frequency)) loader.frequency = lb.frequency;
  if (lb.minMs !== undefined && Number.isFinite(+lb.minMs)) loader.minMs = Math.max(600, Math.min(6000, Math.round(+lb.minMs)));
  const incoming = Object.fromEntries((b.badges || []).filter((x) => x && x.id).map((x) => [x.id, x]));
  const badges = cur.badges.map((bd) => {
    const x = incoming[bd.id] || {};
    return {
      id: bd.id,
      position: BADGE_POSITIONS.includes(x.position) ? x.position : bd.position,
      source: ['badge', 'logo'].includes(x.source) ? x.source : bd.source,
      enabled: typeof x.enabled === 'boolean' ? x.enabled : bd.enabled,
    };
  });
  const doc = { id: 'site', loader, badges, showVisitors: b.showVisitors !== undefined ? Boolean(b.showVisitors) : cur.showVisitors,
    maxtapScreens: b.maxtapScreens !== undefined ? Boolean(b.maxtapScreens) : cur.maxtapScreens };
  if (await store.get('settings', 'site')) await store.update('settings', 'site', () => doc); else await store.insert('settings', doc);
  res.json(await loadSite());
}));
// ---------- social media links (super admin) ----------
const SOCIAL_NETWORKS = ['facebook', 'x', 'instagram', 'linkedin', 'youtube', 'whatsapp', 'telegram', 'pinterest', 'threads', 'maps', 'email', 'phone', 'website'];
const DEFAULT_SOCIAL = {
  links: [
    { id: 'facebook', network: 'facebook', url: 'https://www.facebook.com/', label: 'Facebook — Motamax India', enabled: true, footer: true, contact: true },
    { id: 'x', network: 'x', url: 'https://x.com/Motamax_bbsr', label: 'X — @Motamax_bbsr', enabled: true, footer: true, contact: true },
    { id: 'whatsapp', network: 'whatsapp', url: 'https://wa.me/919938041356', label: 'WhatsApp', enabled: true, footer: true, contact: true },
  ],
  chat: { enabled: true, number: '919938041356', message: 'Hello Motamax, I have an enquiry.' },
};
const SOCIAL_URL = /^(https?:\/\/[^\s<>"'`]+\.[^\s<>"'`]+|mailto:[^\s<>"'`@]+@[^\s<>"'`]+|tel:\+?[\d-]{6,20})$/i;
function socialUrl(network, raw) {
  let s = String(raw ?? '').trim();
  const digits = s.replace(/\D/g, '');
  const intl = (d) => (d.length === 10 ? '91' + d : d);
  if (network === 'email' && s.includes('@') && !/^mailto:/i.test(s)) s = 'mailto:' + s;
  else if (network === 'phone' && !/^tel:/i.test(s) && digits.length >= 6 && digits.length <= 15) s = 'tel:+' + intl(digits);
  else if (network === 'whatsapp' && /^[\d\s+()-]{8,}$/.test(s)) s = 'https://wa.me/' + intl(digits);
  else if (s && !/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  return s.length <= 500 && SOCIAL_URL.test(s) ? s : null;
}
async function loadSocial() {
  const doc = await store.get('settings', 'social');
  if (!doc) return JSON.parse(JSON.stringify(DEFAULT_SOCIAL));
  return { links: doc.links || [], chat: { ...DEFAULT_SOCIAL.chat, ...(doc.chat || {}) } };
}
app.put('/api/social', requireUser, requireAdmin, wrap(async (req, res) => {
  if (!req.user.superAdmin) throw fail(403, 'Only the super admin can change social media links.');
  const b = req.body || {};
  const seen = new Set();
  const links = (Array.isArray(b.links) ? b.links : []).slice(0, 30).filter((x) => x && typeof x === 'object').map((x, i) => {
    const network = SOCIAL_NETWORKS.includes(x.network) ? x.network : 'website';
    const url = socialUrl(network, x.url);
    if (!url) throw fail(400, `Link ${i + 1}: enter a valid address (https://…, an email or a phone number).`);
    let id = String(x.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    if (!id || seen.has(id)) id = sec.newId().slice(0, 12);
    seen.add(id);
    return { id, network, url, label: clean(x.label, 60), enabled: x.enabled !== false, footer: x.footer !== false, contact: x.contact !== false };
  });
  const c = b.chat || {};
  let number = String(c.number || '').replace(/\D/g, '');
  if (number.length === 10) number = '91' + number;
  if (c.enabled && (number.length < 8 || number.length > 15)) throw fail(400, 'Floating chat button: enter a WhatsApp number with country code.');
  const doc = { id: 'social', links, chat: { enabled: Boolean(c.enabled), number, message: clean(c.message, 200) } };
  if (await store.get('settings', 'social')) await store.update('settings', 'social', () => doc); else await store.insert('settings', doc);
  res.json(await loadSocial());
}));

const BOT_RE = /bot|crawl|spider|slurp|preview|monitor|headless|lighthouse|curl|wget|python-requests/i;
app.post('/api/visit', limiter(60, 60 * 1000), wrap(async (req, res) => {
  const ua = req.get('user-agent') || '';
  if (!ua || BOT_RE.test(ua)) return res.json(await visitorCounts());
  const isNew = !cookies(req).mmx_vid;
  const day = todayKey();
  if (!(await store.get('settings', 'visitors'))) await store.insert('settings', { id: 'visitors', unique: 0, pageviews: 0, days: {} }).catch(() => {});
  await store.update('settings', 'visitors', (d) => {
    d.pageviews = (d.pageviews || 0) + 1;
    if (isNew) {
      d.unique = (d.unique || 0) + 1;
      d.days = d.days || {};
      d.days[day] = (d.days[day] || 0) + 1;
      for (const k of Object.keys(d.days).sort().slice(0, -90)) delete d.days[k];
    }
    return d;
  });
  const vid = cookies(req).mmx_vid || sec.newId();
  await activity.recordVisit(store, req, vid, isNew, req.body || {}, await currentUser(req));
  if (isNew) res.cookie('mmx_vid', vid, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 1000 * 60 * 60 * 24 * 365, path: '/' });
  res.json(await visitorCounts());
}));

/* ---------------- activity (admins) ---------------- */
app.get('/api/activity', requireUser, requireAdmin, wrap(async (req, res) => {
  const seenCut = new Date(Date.now() - 5 * 60000).toISOString();
  const users = (await store.all('users'))
    .sort((a, b) => String(b.lastSeenAt || b.lastLoginAt || '').localeCompare(String(a.lastSeenAt || a.lastLoginAt || '')))
    .map((u) => ({ ...publicUser(u), lastLogin: u.lastLogin || null, lastSeenAt: u.lastSeenAt || null, loginCount: u.loginCount || 0, online: (u.lastSeenAt || '') >= seenCut.replace(/\.\d{3}Z$/, 'Z') }));
  // entries recorded before location lookup existed get it now (local database, fast)
  const withGeo = (xs) => xs.map((x) => ('geo' in x ? x : { ...x, geo: geoip.locate(x.ip || '') }));
  const logins = withGeo(((await store.get('settings', 'loginlog')) || {}).events || []);
  const visits = withGeo(((await store.get('settings', 'visitlog')) || {}).visits || []);
  for (const u of users) if (u.lastLogin && !('geo' in u.lastLogin)) u.lastLogin = { ...u.lastLogin, geo: geoip.locate(u.lastLogin.ip || '') };
  // name each visitor where we know who it is: an enquiry sent from that browser
  const known = {};
  for (const e of (await store.all('enquiries')).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    if (e.visitorId) known[e.visitorId] = { name: e.name || '', enquiryId: e.id, ref: e.ref, org: e.org || '' };
  }
  const counts = {}; for (const v of visits) counts[v.vid] = (counts[v.vid] || 0) + 1;
  const recent = visits.slice(-400).reverse().map((v) => {
    const x = { ...v, views: counts[v.vid] || 1 };
    if (!x.name && known[v.vid]) Object.assign(x, { name: known[v.vid].name, enquiry: known[v.vid] });
    return x;
  });
  res.set('Cache-Control', 'no-store');
  res.json({ users, logins: logins.slice(-300).reverse(), visits: recent, summary: activity.summary(visits), geo: fs.existsSync(geoip.GEO_FILE) });
}));

/* ---------------- media (admin) ---------------- */
app.get('/api/media', requireUser, requireAdmin, (req, res) => res.json({ slots: media.registry().map(media.describe) }));
app.put('/api/media', requireUser, requireAdmin, express.raw({ type: () => true, limit: '25mb' }), (req, res, next) => {
  try {
    const slot = media.findSlot(req.query.path);
    if (!slot) throw fail(404, 'Unknown media item');
    if (!req.body?.length) throw fail(400, 'Empty file');
    res.json({ slot: media.save(slot, req.body) });
  } catch (e) { next(e); }
});
app.delete('/api/media', requireUser, requireAdmin, (req, res, next) => {
  const slot = media.findSlot(req.query.path);
  if (!slot) return next(fail(404, 'Unknown media item'));
  res.json({ slot: media.restore(slot) });
});

/* ---------------- mail settings (admin) ---------------- */
app.get('/api/settings/mail', requireUser, wrap(async (req, res) => {
  const s = await mailer.loadSettings(store);
  if (req.user.role !== 'admin') return res.json({ configured: mailer.isConfigured(s) });
  res.json(mailer.publicSettings(s));
}));
app.put('/api/settings/mail', requireUser, requireAdmin, wrap(async (req, res) => res.json(mailer.publicSettings(await mailer.saveSettings(store, req.body || {})))));
app.post('/api/settings/mail/test', requireUser, requireAdmin, wrap(async (req, res) => {
  try {
    const v = await mailer.verify(store);
    const to = clean(req.body?.to || req.user.email, 160);
    let sent = null;
    if (isEmail(to)) sent = await mailer.send(store, { to, subject: 'Motamax portal — test email', text: `This is a test email from the Motamax enquiry portal.\n\nIf you can read this, SMTP is working.`, senderName: req.user.name });
    res.json({ ok: true, ...v, sentTo: sent ? to : null, savedToSent: sent?.savedToSent || false, imapError: sent?.imapError || null });
  } catch (e) { throw fail(e.status || 502, e.message); }
}));

/* ---------------- complaints (service tickets) ---------------- */
/* complaint mailbox (maxtap@) */
app.get('/api/complaints/mail', requireUser, requireAdmin, wrap(async (req, res) => res.json(mailer.publicSettings(await mailer.loadSettings(store, 'mail-complaints')))));
app.put('/api/complaints/mail', requireUser, requireAdmin, wrap(async (req, res) => res.json(mailer.publicSettings(await mailer.saveSettings(store, req.body || {}, 'mail-complaints')))));
app.post('/api/complaints/mail/test', requireUser, requireAdmin, wrap(async (req, res) => {
  try {
    const v = await mailer.verify(store, 'mail-complaints');
    const to = clean(req.body?.to || req.user.email, 160);
    const sent = isEmail(to) ? await mailer.send(store, { to, subject: 'Motamax service desk — test email', text: 'This is a test email from the Motamax complaint system.\n\nComplaint notifications will be sent from this mailbox.', key: 'mail-complaints' }) : null;
    res.json({ ok: true, ...v, sentTo: sent ? to : null, savedToSent: sent?.savedToSent || false, imapError: sent?.imapError || null });
  } catch (e) { throw fail(e.status || 502, e.message); }
}));

let CX = null; // complaints module exports (labels, SLA, date format)
async function complaintMailMessages(event, c, actor, cfg, link) {
  const sla = ((await store.get('settings', 'complaints'))?.sla || {})[c.priority] || CX.DEFAULT_SLA[c.priority];
  const pri = CX.PRIORITY_LABEL[c.priority] || c.priority;
  const users = Object.fromEntries((await store.all('users')).map((x) => [x.id, x]));
  const client = c.clientId ? users[c.clientId] : null;
  const eng = c.engineerId ? users[c.engineerId] : null;
  const facts = `Complaint no.: ${c.ref}\nComplaint: ${c.type || c.title}\n${c.type && c.title !== c.type ? `Details: ${c.title}\n` : ''}`
    + `Customer: ${c.customer}${c.site ? ' — ' + c.site : ''}\nSystem: ${c.category || ''} ${c.assetName || ''}\nPriority: ${pri}\n`;
  const engLine = eng ? `${eng.name}${eng.phone ? ' · ' + eng.phone : ''}` : '';
  const clientTxt = {
    registered: [`Complaint ${c.ref} registered`, `Your complaint has been registered.\n\n${facts}Registered: ${CX.fmtIst(c.reportedAt)}\n\nOur target: response within ${sla.response} h and resolution within ${sla.resolve} h.\nWe will share the engineer details as soon as one is assigned.`],
    assigned: [`Engineer assigned to complaint ${c.ref}`, `An engineer has been assigned to your complaint.\n\n${facts}Engineer: ${engLine}\n${c.plannedAt ? `Planned visit: ${CX.fmtIst(c.plannedAt)}\n` : ''}`],
    resolved: [`Complaint ${c.ref} resolved`, `Your complaint has been resolved.\n\n${facts}Action taken: ${c.actionTaken || ''}\nResolved: ${CX.fmtIst(c.resolvedAt)}\n\nPlease confirm in the portal (Confirm & close) or reply to this email if the problem is not fixed.`],
    closed: [`Complaint ${c.ref} closed`, `Your complaint has been closed. Thank you for confirming.\n\n${facts}${c.rating ? `Rating: ${c.rating}/5\n` : ''}`],
  }[event];
  const esc = (c.escalations || []).slice(-1)[0] || {};
  const engTxt = {
    assigned: [`Complaint ${c.ref} assigned to you — ${c.customer}`, `Complaint ${c.ref} has been assigned to you by ${actor.name}.\n\n${facts}Contact: ${c.contactName || ''} ${c.contactPhone || ''}\nAddress: ${c.address || ''}\nDescription: ${c.description || '—'}\n\nPlease acknowledge and plan the visit.`],
    resolved: [`Complaint ${c.ref} marked resolved`, `Complaint ${c.ref} was marked resolved by ${actor.name}.\n\n${facts}`],
    closed: [`Complaint ${c.ref} closed`, `Complaint ${c.ref} has been closed by ${actor.name}.\n\n${facts}${c.rating ? `Customer rating: ${c.rating}/5\n` : ''}`],
    escalated: [`Escalated (Level ${esc.level || 2}): complaint ${c.ref} — ${c.customer}`,
      `Complaint ${c.ref} has been escalated to Level ${esc.level || 2} by ${actor.name}.\n\nReason: ${esc.note || ''}\n\n${facts}Engineer on it: ${engLine || 'not assigned'}\nContact: ${c.contactName || ''} ${c.contactPhone || ''}\nAddress: ${c.address || ''}\nDescription: ${c.description || '—'}\n\nPlease take this up as the Level 2 engineer for this client.`],
  }[event];
  const out = []; const seen = new Set();
  const add = (to, name, subj, txt) => {
    to = String(to || '').trim().toLowerCase();
    if (to && isEmail(to) && !seen.has(to)) { seen.add(to); out.push([to, subj, `Dear ${name},\n\n${txt}\n\nTrack it here: ${link}\n\nMotamax Service Desk`]); }
  };
  if (cfg.mailClient && clientTxt) {
    if (client) {
      add(client.email, client.name, ...clientTxt);
      for (const cc of String(client.ccEmails || '').split(',')) add(cc, client.company || client.name, ...clientTxt);
    }
    add(c.contactEmail, c.contactName || 'Customer', ...clientTxt);
  }
  if (cfg.mailEngineer && engTxt && !(eng && eng.id === actor.id)) {
    if (eng) add(eng.email, eng.name, ...engTxt);
    if (event === 'escalated') for (const sid of (client && client.level2EngineerIds) || []) { const x = users[sid]; if (x && x.id !== actor.id) add(x.email, x.name, ...engTxt); }
    if (event === 'assigned') for (const sid of c.supportIds || []) { const x = users[sid]; if (x) add(x.email, x.name, `Complaint ${c.ref}: you are support engineer`, engTxt[1]); }
  }
  for (const d of String(cfg.mailDesk || '').split(',')) add(d, 'Service desk', `[${event[0].toUpperCase() + event.slice(1)}] ${c.ref} — ${c.customer}`, `${facts}Engineer: ${engLine || 'not assigned'}\nBy: ${actor.name}`);
  return out;
}
/* Email the client, engineer and service desk on registered / assigned / resolved / closed. */
async function notifyComplaint(event, c, actor) {
  const doc = (await store.get('settings', 'complaints')) || {};
  if ((doc.mailEvents || {})[event] === false) return;
  const cfg = { mailClient: doc.mailClient ?? true, mailEngineer: doc.mailEngineer ?? true, mailDesk: doc.mailDesk || '' };
  const key = mailer.isConfigured(await mailer.loadSettings(store, 'mail-complaints')) ? 'mail-complaints' : 'mail';
  if (!mailer.isConfigured(await mailer.loadSettings(store, key))) return;
  const msgs = await complaintMailMessages(event, c, actor, cfg, `${BASE_URL}portal/#/complaint/${c.id}`);
  for (const [to, subject, text] of msgs) {
    try { await mailer.send(store, { to, subject, text, key }); } catch (e) { console.warn(`[mail] complaint email to ${to} failed:`, e.message); }
  }
}
CX = initComplaints(app, store, { fail, wrap, requireUser, clean, cleanMultiline, now, isEmail, newId: sec.newId,
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  notify: (event, c, actor) => { notifyComplaint(event, c, actor).catch((e) => console.warn('[mail] complaint email failed:', e.message)); } });

/* ---------------- errors ---------------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  if (req.path.startsWith('/api')) return res.status(status).json({ error: status >= 500 && !err.status ? 'Something went wrong' : err.message });
  res.status(status).send(err.message);
});
app.use((req, res) => res.status(404).sendFile(path.join(ROOT, 'index.html')));

/* ---------------- start ---------------- */
/* Creates the admin account named in the environment if it doesn't exist yet.
   It never overwrites an existing account, so a password changed in the portal is kept. */
async function bootstrapAdmin() {
  const users = await store.all('users');
  const username = cleanUsername(process.env.ADMIN_USERNAME);
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  // the environment-defined admin is always the super admin (password is never overwritten)
  const existing = users.find((u) => (username && u.username === username) || (email && u.email === email));
  if (existing) {
    if (!existing.superAdmin || !existing.owner || existing.role !== 'admin' || !existing.active) {
      await store.update('users', existing.id, (d) => ({ ...d, superAdmin: true, owner: true, role: 'admin', active: true, suspendedAt: null }));
    }
    return;
  }
  if ((!username && !email) || !password) {
    if (!users.length) console.warn('[setup] No users yet. Set ADMIN_USERNAME (or ADMIN_EMAIL) and ADMIN_PASSWORD to create the first admin account.');
    return;
  }
  await store.insert('users', { id: sec.newId(), name: process.env.ADMIN_NAME || 'Administrator', username, email, phone: '', role: 'admin', superAdmin: true, owner: true, active: true, passHash: sec.hashPassword(password), createdAt: now() });
  console.log(`[setup] Created admin account ${username || email}`);
}

(async () => {
  await store.init();
  await bootstrapAdmin();
  const port = Number(process.env.PORT) || 5510;
  app.listen(port, () => console.log(`Motamax server on http://localhost:${port} (store: ${store.kind})`));
})().catch((e) => { console.error(e); process.exit(1); });
