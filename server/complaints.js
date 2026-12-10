'use strict';
/*
 * Complaint (service ticket) management — mirrors pyserver/complaints.py.
 * The server stores facts (timestamps, "who has it" segments, visits, history); TAT, escalation levels and
 * MIS reports are computed from them in portal/complaints.js.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const STATUSES = ['new', 'assigned', 'acknowledged', 'travelling', 'at_site', 'on_hold', 'restored', 'resolved', 'closed', 'cancelled'];
const OPEN = new Set(['new', 'assigned', 'acknowledged', 'travelling', 'at_site', 'on_hold', 'restored']);
const PARTIES = ['coordinator', 'engineer', 'stores', 'oem', 'customer'];
const HOLD_REASONS = {
  spares: ['Spares / material awaited from Stores', 'stores'],
  procurement: ['Purchase / PO approval pending', 'coordinator'],
  oem: ['OEM support / RMA / replacement awaited', 'oem'],
  customer_access: ['Site access / permit / shutdown not given', 'customer'],
  customer_approval: ['Customer approval or quotation pending', 'customer'],
  customer_unavailable: ['Customer contact not available', 'customer'],
  customer_infra: ['Power / civil / network work by customer', 'customer'],
  engineer: ['Engineer not available / reassignment', 'engineer'],
  tools: ['Tools / vehicle / logistics', 'coordinator'],
  other: ['Other', null],
};
const CATEGORIES = ['CCTV / surveillance', 'Body-worn camera', 'Switch automation / smart home', 'Smart door lock', 'Access control',
  'Networking / Wi-Fi', 'Fire alarm / PA', 'Electrical (HT / LT)', 'Solar / UPS / battery', 'Telecom / radio',
  'Video wall / control room', 'MaxTap attendance', 'Software / IT', 'Other'];
const SOURCES = ['Phone call', 'WhatsApp', 'Email', 'Site visit / walk-in', 'Customer portal / website', 'Internal (preventive)'];
const CONTRACTS = ['AMC', 'Warranty', 'Chargeable', 'Project (under installation)', 'Free service'];
const DEFAULT_SLA = {
  P1: { response: 1, attend: 4, restore: 8, resolve: 24 },
  P2: { response: 2, attend: 8, restore: 24, resolve: 48 },
  P3: { response: 4, attend: 24, restore: 48, resolve: 72 },
  P4: { response: 8, attend: 48, restore: 96, resolve: 120 },
};
// predefined complaint types shown to clients: [id, name, category, default priority, common = shown in the top 10]
const DEFAULT_TYPES = [
  ['cctv-down', 'CCTV camera not working / no video', 'CCTV / surveillance', 'P2', true],
  ['nvr-rec', 'NVR / DVR not recording or no playback', 'CCTV / surveillance', 'P2', true],
  ['remote-view', 'Mobile / remote view not working', 'CCTV / surveillance', 'P3', true],
  ['net-down', 'Network / internet down', 'Networking / Wi-Fi', 'P2', true],
  ['wifi', 'Wi-Fi slow or not connecting', 'Networking / Wi-Fi', 'P3', true],
  ['automation', 'Smart switch / home automation not responding', 'Switch automation / smart home', 'P3', true],
  ['door-lock', 'Smart door lock not opening / battery issue', 'Smart door lock', 'P2', true],
  ['access', 'Biometric / access control not working', 'Access control', 'P2', true],
  ['ups', 'UPS / battery backup failure', 'Solar / UPS / battery', 'P2', true],
  ['maxtap', 'MaxTap app login / attendance issue', 'MaxTap attendance', 'P3', true],
  ['cctv-image', 'Camera picture blurred / night vision problem', 'CCTV / surveillance', 'P3', false],
  ['cctv-damage', 'Camera damaged / needs relocation', 'CCTV / surveillance', 'P3', false],
  ['hdd', 'Hard disk full / HDD error', 'CCTV / surveillance', 'P2', false],
  ['bwc', 'Body-worn camera charging / upload issue', 'Body-worn camera', 'P3', false],
  ['fire-alarm', 'Fire alarm panel fault / false alarm', 'Fire alarm / PA', 'P1', false],
  ['pa', 'PA system / speaker not working', 'Fire alarm / PA', 'P3', false],
  ['power', 'Power failure / MCB tripping', 'Electrical (HT / LT)', 'P1', false],
  ['earthing', 'Earthing / voltage fluctuation', 'Electrical (HT / LT)', 'P2', false],
  ['solar', 'Solar generation low / inverter error', 'Solar / UPS / battery', 'P3', false],
  ['videowall', 'Video wall / display not working', 'Video wall / control room', 'P2', false],
  ['vms', 'Control room / VMS software issue', 'Software / IT', 'P2', false],
  ['telecom', 'Telephone / radio / intercom not working', 'Telecom / radio', 'P3', false],
  ['boom', 'Boom barrier / gate automation fault', 'Access control', 'P2', false],
  ['fibre', 'Fibre / cable cut', 'Networking / Wi-Fi', 'P1', false],
  ['router', 'Router / firewall configuration change', 'Networking / Wi-Fi', 'P4', false],
  ['user-access', 'Password reset / user access request', 'Software / IT', 'P4', false],
  ['firmware', 'Software update / firmware upgrade', 'Software / IT', 'P4', false],
  ['new-device', 'Additional device / new installation request', 'Other', 'P4', false],
  ['pm-visit', 'Preventive maintenance visit request', 'Other', 'P4', false],
  ['other', 'Other issue', 'Other', 'P3', false],
];
const MAIL_EVENTS = ['registered', 'assigned', 'escalated', 'resolved', 'closed'];
const PRIORITY_LABEL = { P1: 'P1 · Critical', P2: 'P2 · High', P3: 'P3 · Medium', P4: 'P4 · Low' };
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MAX_PHOTO = 8 * 1024 * 1024;
const MAX_PHOTOS = 30;

const fmtIst = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
};
const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 1e6) / 1e6);
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

module.exports = function initComplaints(app, store, h) {
  const { fail, wrap, requireUser, clean, cleanMultiline: cleanm, now, isEmail, newId, dataDir } = h;
  const PHOTO_DIR = path.join(dataDir, 'complaint-photos');
  const isAdmin = (u) => u.role === 'admin';
  const onTeam = (u, c) => c.engineerId === u.id || (c.supportIds || []).includes(u.id);
  // cmap: clientId -> client, so Level 1 / Level 2 engineers of a client see all of that client's complaints
  const canView = (u, c, cmap) => {
    if (u.role === 'client') return c.clientId === u.id;
    if (['admin', 'telecaller'].includes(u.role) || onTeam(u, c) || c.createdBy === u.id) return true;
    const cl = cmap && c.clientId && cmap[c.clientId];
    return Boolean(cl && [...(cl.fixedEngineerIds || []), ...(cl.level2EngineerIds || [])].includes(u.id));
  };
  const clientMap = async (u) => (u.role === 'engineer' || u.role === 'admin' ? Object.fromEntries((await store.all('users')).filter((x) => x.role === 'client').map((x) => [x.id, x])) : null);
  const clientCard = (x) => ({ id: x.id, name: x.name, company: x.company || '', phone: x.phone || '', email: x.email || '',
    address: [x.address, x.city, x.state, x.pincode].filter(Boolean).join(', '),
    sites: String(x.sites || '').split('\n').map((l) => l.trim()).filter(Boolean), contract: x.contract || '', fixedEngineerIds: x.fixedEngineerIds || [], level2EngineerIds: x.level2EngineerIds || [] });

  async function loadSettings() {
    const doc = (await store.get('settings', 'complaints')) || {};
    const sla = Object.fromEntries(PRIORITIES.map((p) => [p, { ...DEFAULT_SLA[p], ...((doc.sla || {})[p] || {}) }]));
    const types = doc.types || DEFAULT_TYPES.map(([id, name, category, priority, common]) => ({ id, name, category, priority, common }));
    const ev = doc.mailEvents || {};
    return { sla, repeatDays: Number(doc.repeatDays) || 90, pauseOnCustomer: doc.pauseOnCustomer ?? true, categories: doc.categories || CATEGORIES, types,
      mailEvents: Object.fromEntries(MAIL_EVENTS.map((k) => [k, ev[k] ?? true])), mailClient: doc.mailClient ?? true, mailEngineer: doc.mailEngineer ?? true, mailDesk: doc.mailDesk || '' };
  }
  async function getOr404(id, u) {
    const c = await store.get('complaints', id);
    if (!c || !canView(u, c, await clientMap(u))) throw fail(404, 'Complaint not found');
    return c;
  }
  function setState(d, status, party) {
    const t = now();
    d.segments = d.segments || [];
    const last = d.segments[d.segments.length - 1];
    if (last && !last.to) {
      if (last.party === party && last.status === status) { d.status = status; return; }
      last.to = t;
    }
    if (party) d.segments.push({ party, status, from: t, to: null, holdReason: status === 'on_hold' ? d.holdReason : null });
    d.status = status; d.party = party; d.updatedAt = t;
  }
  function log(d, u, action, note = '', extra = {}) {
    (d.history = d.history || []).push({ at: now(), by: u ? u.id : null, byName: u ? u.name : 'System', action, note, ...extra });
    d.updatedAt = now();
  }
  function isoOrNull(v) {
    if (!v) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw fail(400, 'Invalid date / time.');
    return d.toISOString();
  }
  async function findRepeat(doc, settings) {
    const cut = Date.now() - settings.repeatDays * 86400000;
    const serial = norm(doc.assetSerial);
    let best = null;
    for (const c of await store.all('complaints')) {
      if (c.id === doc.id || c.status === 'cancelled' || !c.resolvedAt) continue;
      if (norm(c.customer) !== norm(doc.customer) || c.category !== doc.category) continue;
      const same = serial ? norm(c.assetSerial) === serial : norm(c.site) === norm(doc.site) && norm(c.assetName) === norm(doc.assetName);
      if (!same || new Date(c.resolvedAt).getTime() < cut) continue;
      if (!best || c.resolvedAt > best.resolvedAt) best = c;
    }
    return best;
  }
  const fieldsFrom = (b) => ({
    customer: clean(b.customer, 160), site: clean(b.site, 160), address: clean(b.address, 300),
    contactName: clean(b.contactName, 120), contactPhone: clean(b.contactPhone, 40), contactEmail: clean(b.contactEmail, 160).toLowerCase(),
    category: clean(b.category, 80), assetName: clean(b.assetName, 160), assetModel: clean(b.assetModel, 120),
    assetSerial: clean(b.assetSerial, 80), assetLocation: clean(b.assetLocation, 160),
    title: clean(b.title, 200), description: cleanm(b.description, 4000),
    priority: PRIORITIES.includes(b.priority) ? b.priority : 'P3',
    source: clean(b.source, 60), contract: clean(b.contract, 60), reportedBy: clean(b.reportedBy, 120),
  });

  /* ---------------- meta / settings ---------------- */
  app.get('/api/complaints/meta', requireUser, wrap(async (req, res) => {
    const s = await loadSettings();
    const users = await store.all('users');
    const engineers = req.user.role === 'client' ? [] : users.filter((x) => x.active && ['engineer', 'admin'].includes(x.role))
      .map((x) => ({ id: x.id, name: x.name, role: x.role, phone: x.phone || '', availability: x.availability || 'available', availabilityNote: x.availabilityNote || '', availabilityAt: x.availabilityAt || null }))
      .sort((a, b) => (a.role !== 'engineer') - (b.role !== 'engineer') || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    res.json({ priorities: PRIORITIES, priorityLabels: PRIORITY_LABEL, statuses: STATUSES, parties: PARTIES,
      holdReasons: Object.fromEntries(Object.entries(HOLD_REASONS).map(([k, v]) => [k, { label: v[0], party: v[1] }])),
      categories: s.categories, sources: SOURCES, contracts: CONTRACTS, sla: s.sla, repeatDays: s.repeatDays, pauseOnCustomer: s.pauseOnCustomer,
      engineers, me: { role: req.user.role }, types: s.types,
      notify: isAdmin(req.user) ? { mailEvents: s.mailEvents, mailClient: s.mailClient, mailEngineer: s.mailEngineer, mailDesk: s.mailDesk } : null,
      clients: (req.user.role === 'client' ? [req.user] : users.filter((x) => x.active && x.role === 'client')).map(clientCard)
        .sort((a, b) => (a.company || a.name).toLowerCase().localeCompare((b.company || b.name).toLowerCase())) });
  }));

  app.put('/api/complaints/settings', requireUser, wrap(async (req, res) => {
    if (!isAdmin(req.user)) throw fail(403, 'Admins only');
    const b = req.body || {};
    const cur = await loadSettings();
    const sla = {};
    for (const p of PRIORITIES) {
      const row = (b.sla || {})[p] || {};
      sla[p] = {};
      for (const k of ['response', 'attend', 'restore', 'resolve']) {
        const v = Number(row[k] ?? cur.sla[p][k]);
        if (Number.isNaN(v)) throw fail(400, `${p} ${k}: enter hours as a number.`);
        if (v < 0.25 || v > 2000) throw fail(400, `${p} ${k}: between 0.25 and 2000 hours.`);
        sla[p][k] = v;
      }
      if (!(sla[p].response <= sla[p].attend && sla[p].attend <= sla[p].restore && sla[p].restore <= sla[p].resolve)) throw fail(400, `${p}: response ≤ attendance ≤ restoration ≤ resolution.`);
    }
    let cats = (b.categories || cur.categories).map((x) => clean(x, 80)).filter(Boolean).slice(0, 40);
    if (!cats.length) cats = CATEGORIES;
    const r = parseInt(b.repeatDays ?? cur.repeatDays, 10);
    let types = cur.types;
    if (Array.isArray(b.types)) {
      types = []; const seen = new Set();
      for (const t of b.types.slice(0, 60)) {
        const name = clean(t?.name, 120);
        if (!name) continue;
        let id = clean(t.id, 40) || newId();
        if (seen.has(id)) id = newId();
        seen.add(id);
        types.push({ id, name, category: clean(t.category, 80) || 'Other', priority: PRIORITIES.includes(t.priority) ? t.priority : 'P3', common: Boolean(t.common) });
      }
      if (!types.length) throw fail(400, 'Keep at least one complaint type.');
    }
    const desk = String(b.mailDesk ?? cur.mailDesk ?? '').replace(/;/g, ',').split(',').map((x) => clean(x, 160).toLowerCase()).filter(Boolean);
    if (!desk.every(isEmail)) throw fail(400, 'Service desk copy: enter valid email addresses, separated by commas.');
    const ev = b.mailEvents && typeof b.mailEvents === 'object' ? b.mailEvents : cur.mailEvents;
    const doc = { id: 'complaints', sla, repeatDays: Number.isNaN(r) ? cur.repeatDays : Math.max(7, Math.min(365, r)),
      pauseOnCustomer: Boolean(b.pauseOnCustomer ?? cur.pauseOnCustomer), categories: [...new Set(cats)], types,
      mailEvents: Object.fromEntries(MAIL_EVENTS.map((k) => [k, Boolean(ev[k] ?? true)])), mailClient: Boolean(b.mailClient ?? cur.mailClient),
      mailEngineer: Boolean(b.mailEngineer ?? cur.mailEngineer), mailDesk: desk.join(', ') };
    if (await store.get('settings', 'complaints')) await store.update('settings', 'complaints', () => doc); else await store.insert('settings', doc);
    res.json(await loadSettings());
  }));

  app.post('/api/me/availability', requireUser, wrap(async (req, res) => {
    const b = req.body || {};
    if (!['available', 'on_site', 'travelling', 'leave', 'off_duty'].includes(b.availability)) throw fail(400, 'Choose a valid availability.');
    let target = req.user;
    if (b.userId && b.userId !== req.user.id) {
      if (!isAdmin(req.user)) throw fail(403, 'Admins only');
      target = await store.get('users', String(b.userId));
      if (!target) throw fail(404, 'User not found');
    }
    await store.update('users', target.id, (d) => ({ ...d, availability: b.availability, availabilityNote: clean(b.note, 120), availabilityAt: now() }));
    res.json({ ok: true });
  }));

  /* ---------------- list / read ---------------- */
  const summary = (c) => {
    const { history, ...r } = c;
    r.historyCount = (history || []).length;
    r.lastNote = [...(history || [])].reverse().find((x) => x.note) || null;
    return r;
  };
  app.get('/api/complaints', requireUser, wrap(async (req, res) => {
    const u = req.user;
    const cmap = await clientMap(u);
    let list = (await store.all('complaints')).filter((c) => canView(u, c, cmap));
    if (req.query.scope === 'mine') list = list.filter((c) => onTeam(u, c) || c.createdBy === u.id);
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ complaints: list.map(summary) });
  }));
  app.get('/api/complaints/:id', requireUser, wrap(async (req, res) => res.json({ complaint: await getOr404(req.params.id, req.user) })));

  /* ---------------- create / edit ---------------- */
  app.post('/api/complaints', requireUser, wrap(async (req, res) => {
    const u = req.user; const b = { ...(req.body || {}) };
    const settings = await loadSettings();
    const ctype = settings.types.find((t) => t.id === b.typeId) || null;
    let client = null;
    if (u.role === 'client') {
      client = u;
      b.priority = ctype ? ctype.priority : 'P3';
      b.source = 'Customer portal / website';
      b.customer = u.company || u.name;
      b.reportedBy = b.reportedBy || u.name;
      delete b.reportedAt;
    } else if (b.clientId) {
      client = await store.get('users', String(b.clientId));
      if (!client || client.role !== 'client') throw fail(400, 'Choose a valid client account.');
      b.customer = b.customer || client.company || client.name;
    }
    if (client) {
      const addr = [client.address, client.city, client.state, client.pincode].filter(Boolean).join(', ');
      for (const [k, v] of [['address', addr], ['contactName', client.name], ['contactPhone', client.phone], ['contactEmail', client.email], ['contract', client.contract]]) if (!b[k] && v) b[k] = v;
    }
    if (ctype) {
      b.category = b.category || ctype.category;
      b.title = b.title || ctype.name;
      if (!b.priority) b.priority = ctype.priority;
    }
    const f = fieldsFrom(b);
    if (!f.customer || !f.title) throw fail(400, 'Customer and the fault summary are required.');
    if (!f.category) throw fail(400, 'Choose the system / category.');
    if (f.contactEmail && !isEmail(f.contactEmail)) throw fail(400, 'Please enter a valid contact email.');
    const reported = isoOrNull(b.reportedAt) || now();
    if (new Date(reported).getTime() > Date.now() + 5 * 60000) throw fail(400, 'Reported time cannot be in the future.');
    const seq = await store.nextSeq('complaint');
    const yy = String(new Date().getFullYear()).slice(2);
    let doc = { id: newId(), ref: `CMP-${yy}-${String(seq).padStart(4, '0')}`, ...f, reportedAt: reported, createdAt: now(), updatedAt: now(),
      createdBy: u.id, createdByName: u.name, status: 'new', party: 'coordinator',
      engineerId: null, engineerName: null, supportIds: [], supportNames: [],
      plannedAt: null, followUpAt: null, nextAction: 'Assign an engineer', holdReason: null, holdNote: '',
      acknowledgedAt: null, travelAt: null, attendedAt: null, restoredAt: null, resolvedAt: null, closedAt: null,
      rootCause: '', actionTaken: '', partsUsed: '', testedBy: '', testResult: '', pendingWork: '',
      customerConfirmedBy: '', rating: null, feedback: '', reopenCount: 0, repeatOf: null, repeatOfRef: null,
      escalations: [], visits: [], photos: [], segments: [{ party: 'coordinator', status: 'new', from: reported, to: null }],
      linkedEnquiryId: clean(b.enquiryId, 20) || null, history: [],
      clientId: client ? client.id : null, typeId: ctype ? ctype.id : null, type: ctype ? ctype.name : '' };
    const rep = await findRepeat(doc, settings);
    if (rep) { doc.repeatOf = rep.id; doc.repeatOfRef = rep.ref; }
    log(doc, u, 'created', `Registered by ${u.name}${rep ? ' · repeat of ' + rep.ref : ''}`);
    await store.insert('complaints', doc);
    if (h.notify) h.notify('registered', doc, u);
    // Level 1 engineer first; if none is active, the Level 2 engineer
    let fixed = null;
    for (const id of client ? [...(client.fixedEngineerIds || []), ...(client.level2EngineerIds || [])] : []) {
      const e = await store.get('users', id);
      if (e && e.active && ['engineer', 'admin'].includes(e.role)) { fixed = e; break; }
    }
    if (b.engineerId && isAdmin(u)) doc = await doAction(doc.id, u, { action: 'assign', engineerId: b.engineerId, plannedAt: b.plannedAt, note: '' });
    else if (u.role === 'engineer' && b.selfAssign) doc = await doAction(doc.id, u, { action: 'assign', engineerId: u.id, plannedAt: b.plannedAt, note: 'Self-assigned by engineer' }, true);
    else if (fixed) doc = await doAction(doc.id, { id: '_auto', name: 'Auto-assign', role: 'system' }, { action: 'assign', engineerId: fixed.id, note: (client.fixedEngineerIds || []).includes(fixed.id) ? 'Level 1 engineer for this client' : 'Level 2 engineer for this client (no Level 1 available)' }, true);
    res.status(201).json({ complaint: doc });
  }));

  app.patch('/api/complaints/:id', requireUser, wrap(async (req, res) => {
    const u = req.user; const b = { ...(req.body || {}) };
    const c = await getOr404(req.params.id, u);
    if (!(isAdmin(u) || c.createdBy === u.id)) throw fail(403, 'Only an admin or the person who registered it can edit the details.');
    if (u.role === 'client') for (const k of ['customer', 'priority', 'source', 'contract', 'reportedAt']) delete b[k];
    const f = fieldsFrom({ ...c, ...b });
    if (!f.customer || !f.title) throw fail(400, 'Customer and the fault summary are required.');
    const reported = 'reportedAt' in b && isAdmin(u) ? isoOrNull(b.reportedAt) : null;
    const doc = await store.update('complaints', c.id, (d) => {
      const changed = Object.keys(f).filter((k) => (d[k] || '') !== (f[k] || ''));
      if (reported && reported !== d.reportedAt) {
        d.reportedAt = reported;
        if (d.segments?.length) d.segments[0].from = reported;
        changed.push('reportedAt');
      }
      if (!changed.length) return d;
      Object.assign(d, f);
      log(d, u, 'edited', 'Changed: ' + changed.join(', '));
      return d;
    });
    res.json({ complaint: doc });
  }));

  app.delete('/api/complaints/:id', requireUser, wrap(async (req, res) => {
    if (!req.user.superAdmin) throw fail(403, 'Only the super admin can delete complaints. Use Cancel instead.');
    const c = await store.get('complaints', req.params.id);
    if (c) fs.rmSync(path.join(PHOTO_DIR, path.basename(c.id)), { recursive: true, force: true });
    await store.remove('complaints', req.params.id);
    res.json({ ok: true });
  }));

  /* ---------------- workflow actions ---------------- */
  function closeVisit(d, work, outcome) {
    const v = [...(d.visits || [])].reverse().find((x) => !x.leftAt);
    if (v) Object.assign(v, { leftAt: now(), workDone: String(work || '').slice(0, 2000), outcome });
  }

  async function doAction(id, u, b, allowSelf = false) {
    const a = b.action;
    const note = cleanm(b.note, 2000);
    let engTarget = null; const support = [];
    if (a === 'assign') {
      if (!isAdmin(u) && !allowSelf) throw fail(403, 'Only an admin can assign engineers.');
      engTarget = await store.get('users', String(b.engineerId || ''));
      if (!engTarget || !engTarget.active) throw fail(400, 'Choose an active engineer.');
      for (const sid of (b.supportIds || []).slice(0, 5)) {
        const s = await store.get('users', String(sid));
        if (s && s.active && s.id !== engTarget.id) support.push(s);
      }
    }
    let l2 = [];
    if (a === 'escalate') {
      const cur = await store.get('complaints', id);
      const cl = cur && cur.clientId ? await store.get('users', cur.clientId) : null;
      for (const i of (cl && cl.level2EngineerIds) || []) { const e = await store.get('users', i); if (e && e.active) l2.push(e); }
    }
    // pre-validate dates so the update function never throws mid-transaction
    const planned = b.plannedAt ? isoOrNull(b.plannedAt) : null;
    const follow = b.followUpAt ? isoOrNull(b.followUpAt) : null;
    let err = null;
    const doc = await store.update('complaints', id, (d) => {
      const team = onTeam(u, d); const admin = isAdmin(u);
      const need = (cond, msg) => { if (!cond) { err = [403, msg]; } return !cond; };
      const state = (cond, msg) => { if (!cond) { err = [409, msg]; } return !cond; };
      const t = now();
      switch (a) {
        case 'assign': {
          if (state(OPEN.has(d.status), 'Only open complaints can be (re)assigned. Reopen it first.')) return null;
          const was = d.engineerName;
          Object.assign(d, { engineerId: engTarget.id, engineerName: engTarget.name, supportIds: support.map((s) => s.id), supportNames: support.map((s) => s.name) });
          if (planned) d.plannedAt = planned;
          if (['new', 'assigned'].includes(d.status)) { d.nextAction = `${engTarget.name} to acknowledge and plan the visit`; setState(d, 'assigned', 'engineer'); }
          let txt = `Assigned to ${engTarget.name}${was && was !== engTarget.name ? ` (was ${was})` : ''}`;
          if (support.length) txt += ' · support: ' + support.map((s) => s.name).join(', ');
          if (planned) txt += ' · visit planned ' + fmtIst(planned);
          log(d, u, 'assigned', [txt, note].filter(Boolean).join(' · '), { engineerId: engTarget.id });
          break;
        }
        case 'accept':
          if (need(team || admin, 'Only the assigned engineer can acknowledge.') || state(d.status === 'assigned', 'Already acknowledged.')) return null;
          d.acknowledgedAt = d.acknowledgedAt || t;
          if (planned) d.plannedAt = planned;
          d.nextAction = 'Visit site' + (d.plannedAt ? ' on ' + fmtIst(d.plannedAt) : '');
          setState(d, 'acknowledged', 'engineer');
          log(d, u, 'acknowledged', [note, d.plannedAt ? 'Visit planned ' + fmtIst(d.plannedAt) : ''].filter(Boolean).join(' · '));
          break;
        case 'travel':
          if (need(team || admin, 'Only the assigned engineer can update the visit.') || state(['assigned', 'acknowledged', 'on_hold', 'restored'].includes(d.status), 'Cannot start travel from the current status.')) return null;
          d.acknowledgedAt = d.acknowledgedAt || t; d.travelAt = t; d.nextAction = 'Reach site and start work';
          setState(d, 'travelling', 'engineer');
          log(d, u, 'travelling', note || 'On the way to site');
          break;
        case 'reach':
          if (need(team || admin, 'Only the assigned engineer can check in at site.') || state(['assigned', 'acknowledged', 'travelling', 'on_hold', 'restored'].includes(d.status), 'Cannot check in from the current status.')) return null;
          d.acknowledgedAt = d.acknowledgedAt || t; d.attendedAt = d.attendedAt || t;
          (d.visits = d.visits || []).push({ id: newId(), engineerId: u.id, engineerName: u.name, arrivedAt: t, leftAt: null, workDone: '', outcome: null, lat: num(b.lat), lng: num(b.lng) });
          d.nextAction = 'Diagnose and rectify at site';
          setState(d, 'at_site', 'engineer');
          log(d, u, 'at_site', note || 'Reached site, work started');
          break;
        case 'hold': {
          if (need(team || admin, 'Only the assigned engineer or an admin can put this on hold.') || state(OPEN.has(d.status), 'Only open complaints can be put on hold.')) return null;
          const reason = HOLD_REASONS[b.reason] ? b.reason : null;
          if (state(reason, 'Choose why it is pending.')) return null;
          const party = PARTIES.includes(b.party) ? b.party : HOLD_REASONS[reason][1];
          if (state(party, 'Choose who has the next action.') || state(note, 'Describe what is pending.')) return null;
          closeVisit(d, note, 'hold');
          d.holdPrev = d.status !== 'on_hold' ? d.status : d.holdPrev;
          Object.assign(d, { holdReason: reason, holdNote: note, holdSince: t, followUpAt: follow || d.followUpAt, nextAction: clean(b.nextAction, 200) || HOLD_REASONS[reason][0] });
          setState(d, 'on_hold', party);
          log(d, u, 'hold', note, { reason, party, followUpAt: d.followUpAt });
          break;
        }
        case 'resume': {
          if (need(team || admin, 'Only the assigned engineer or an admin can resume.') || state(d.status === 'on_hold', 'This complaint is not on hold.')) return null;
          const back = ['assigned', 'acknowledged', 'restored'].includes(d.holdPrev) ? d.holdPrev : (d.restoredAt ? 'restored' : 'acknowledged');
          Object.assign(d, { holdReason: null, holdNote: '', holdSince: null, nextAction: 'Visit site and complete the work' });
          setState(d, back, 'engineer');
          log(d, u, 'resumed', note || 'Pending item cleared');
          break;
        }
        case 'restore':
          if (need(team || admin, 'Only the assigned engineer can mark restoration.') || state(['at_site', 'travelling', 'acknowledged', 'on_hold'].includes(d.status), 'Check in at site first.')) return null;
          d.restoredAt = d.restoredAt || t; d.attendedAt = d.attendedAt || t; d.acknowledgedAt = d.acknowledgedAt || t;
          d.actionTaken = cleanm(b.actionTaken, 2000) || d.actionTaken;
          d.pendingWork = cleanm(b.pendingWork, 1000);
          d.followUpAt = follow || d.followUpAt;
          d.nextAction = 'Permanent fix: ' + (d.pendingWork || 'complete the rectification');
          closeVisit(d, note || d.actionTaken, 'restored');
          d.holdReason = null; d.holdNote = '';
          setState(d, 'restored', 'engineer');
          log(d, u, 'restored', [note, d.actionTaken, d.pendingWork ? 'Pending: ' + d.pendingWork : ''].filter(Boolean).join(' · '));
          break;
        case 'resolve': {
          if (need(team || admin, 'Only the assigned engineer or an admin can resolve.') || state(OPEN.has(d.status) && d.status !== 'new', 'Assign an engineer first.')) return null;
          const actionTaken = cleanm(b.actionTaken, 2000);
          if (state(actionTaken, 'Describe what was rectified.') || state(clean(b.testedBy, 120), 'Enter who tested it.')) return null;
          Object.assign(d, { rootCause: cleanm(b.rootCause, 1000), actionTaken, partsUsed: cleanm(b.partsUsed, 1000), testedBy: clean(b.testedBy, 120),
            testResult: cleanm(b.testResult, 500), pendingWork: cleanm(b.pendingWork, 1000), resolvedAt: t });
          d.acknowledgedAt = d.acknowledgedAt || t; d.attendedAt = d.attendedAt || t; d.restoredAt = d.restoredAt || t;
          d.holdReason = null; d.holdNote = ''; d.nextAction = 'Confirm with customer and close';
          closeVisit(d, actionTaken, 'resolved');
          setState(d, 'resolved', 'coordinator');
          log(d, u, 'resolved', [actionTaken, d.testedBy ? 'Tested by ' + d.testedBy : '', note].filter(Boolean).join(' · '));
          break;
        }
        case 'close': {
          if (need(admin || ['telecaller', 'client'].includes(u.role), 'Only an admin, the service desk or the client can close.') || state(d.status === 'resolved', 'Resolve the complaint before closing.')) return null;
          d.customerConfirmedBy = clean(b.customerConfirmedBy, 120) || (u.role === 'client' ? u.name : '');
          const r = parseInt(b.rating, 10);
          d.rating = r >= 1 && r <= 5 ? r : null;
          d.feedback = cleanm(b.feedback, 1000);
          d.closedAt = t; d.nextAction = ''; d.followUpAt = null;
          setState(d, 'closed', null);
          log(d, u, 'closed', [d.customerConfirmedBy ? 'Confirmed by ' + d.customerConfirmedBy : '', d.rating ? `Rating ${d.rating}/5` : '', d.feedback, note].filter(Boolean).join(' · '));
          break;
        }
        case 'reopen':
          if (need(admin || (u.role === 'client' && d.status === 'resolved'), 'Only an admin can reopen.') || state(['resolved', 'closed'].includes(d.status), 'Only resolved or closed complaints can be reopened.') || state(note, 'Give the reason for reopening.')) return null;
          d.reopenCount = (d.reopenCount || 0) + 1;
          Object.assign(d, { resolvedAt: null, closedAt: null, rating: null, nextAction: 'Re-attend: ' + note });
          setState(d, d.engineerId ? 'assigned' : 'new', d.engineerId ? 'engineer' : 'coordinator');
          log(d, u, 'reopened', note);
          break;
        case 'cancel':
          if (need(admin, 'Only an admin can cancel.') || state(!['closed', 'cancelled'].includes(d.status), 'Already closed.') || state(note, 'Give the reason for cancelling.')) return null;
          d.nextAction = ''; d.closedAt = t;
          setState(d, 'cancelled', null);
          log(d, u, 'cancelled', note);
          break;
        case 'escalate': {
          if (need(u.role !== 'client', 'Please add a note; the service desk will escalate it.') || state(OPEN.has(d.status), 'Only open complaints can be escalated.') || state(note, 'Describe why it is escalated.')) return null;
          const lvl = Math.max(1, Math.min(3, parseInt(b.level, 10) || 1));
          let to = clean(b.to, 120);
          if (lvl >= 2 && l2.length) {
            // the client's Level 2 engineers join the complaint as support engineers
            for (const e of l2) {
              if (e.id !== d.engineerId && !(d.supportIds || []).includes(e.id)) { (d.supportIds = d.supportIds || []).push(e.id); (d.supportNames = d.supportNames || []).push(e.name); }
            }
            to = to || l2.map((e) => e.name).join(', ');
          }
          (d.escalations = d.escalations || []).push({ at: t, by: u.id, byName: u.name, level: lvl, to, note });
          log(d, u, 'escalated', `Level ${lvl}${to ? ' to ' + to : ''} · ${note}`, { level: lvl });
          break;
        }
        case 'note': {
          if (state(note || b.followUpAt || (b.nextAction !== undefined && b.nextAction !== null), 'Write a note.')) return null;
          if ('followUpAt' in b) d.followUpAt = follow;
          if (b.nextAction !== undefined && b.nextAction !== null && (admin || team)) d.nextAction = clean(b.nextAction, 200);
          if ('plannedAt' in b && (admin || team)) d.plannedAt = planned;
          const extra = [];
          if (b.followUpAt) extra.push('Follow-up ' + fmtIst(d.followUpAt));
          if (b.plannedAt) extra.push('Visit planned ' + fmtIst(d.plannedAt));
          if (b.nextAction) extra.push('Next action: ' + d.nextAction);
          log(d, u, 'note', [note, ...extra].filter(Boolean).join(' · '));
          break;
        }
        case 'priority':
          if (need(admin, 'Only an admin can change the priority.') || state(PRIORITIES.includes(b.priority) && b.priority !== d.priority, 'Choose a different priority.')) return null;
          log(d, u, 'priority', `${d.priority} → ${b.priority}${note ? ' · ' + note : ''}`);
          d.priority = b.priority;
          break;
        default:
          err = [400, 'Unknown action'];
          return null;
      }
      return d;
    });
    if (err) throw fail(err[0], err[1]);
    if (!doc) throw fail(404, 'Complaint not found');
    if (['assign', 'resolve', 'close', 'escalate'].includes(a) && h.notify) h.notify({ assign: 'assigned', resolve: 'resolved', close: 'closed', escalate: 'escalated' }[a], doc, u);
    return doc;
  }

  app.post('/api/complaints/:id/action', requireUser, wrap(async (req, res) => {
    await getOr404(req.params.id, req.user);
    res.json({ complaint: await doAction(req.params.id, req.user, req.body || {}) });
  }));

  /* ---------------- photos ---------------- */
  app.put('/api/complaints/:id/photos', requireUser, express.raw({ type: () => true, limit: '9mb' }), wrap(async (req, res) => {
    const u = req.user;
    const c = await getOr404(req.params.id, u);
    if (u.role === 'telecaller' && c.createdBy !== u.id) throw fail(403, 'Only the engineers on this complaint or an admin can add photos.');
    const ctype = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!PHOTO_TYPES[ctype]) throw fail(400, 'Upload a JPG, PNG or WebP photo.');
    const data = req.body;
    if (!data?.length) throw fail(400, 'Empty file');
    if (data.length > MAX_PHOTO) throw fail(400, 'Photo is too large (max 8 MB).');
    if ((c.photos || []).length >= MAX_PHOTOS) throw fail(400, `A complaint can hold ${MAX_PHOTOS} photos.`);
    const sig = data.subarray(0, 12);
    const ok = (sig[0] === 0xff && sig[1] === 0xd8 && sig[2] === 0xff) || sig.subarray(0, 4).toString('latin1') === '\x89PNG'
      || (sig.subarray(0, 4).toString('latin1') === 'RIFF' && sig.subarray(8, 12).toString('latin1') === 'WEBP');
    if (!ok) throw fail(400, 'This file is not a valid image.');
    const pid = newId();
    const file = `${pid}.${PHOTO_TYPES[ctype]}`;
    fs.mkdirSync(path.join(PHOTO_DIR, c.id), { recursive: true });
    fs.writeFileSync(path.join(PHOTO_DIR, c.id, file), data);
    const caption = clean(req.query.caption, 120);
    const stage = clean(req.query.stage, 20) || 'during';
    const doc = await store.update('complaints', c.id, (d) => {
      (d.photos = d.photos || []).push({ id: pid, file, type: ctype, size: data.length, caption, stage: ['before', 'during', 'after'].includes(stage) ? stage : 'during', at: now(), by: u.id, byName: u.name });
      log(d, u, 'photo', `Photo added (${stage})${caption ? ': ' + caption : ''}`);
      return d;
    });
    res.json({ complaint: doc });
  }));
  app.get('/api/complaints/:id/photos/:pid', requireUser, wrap(async (req, res) => {
    const c = await getOr404(req.params.id, req.user);
    const p = (c.photos || []).find((x) => x.id === req.params.pid);
    if (!p) throw fail(404, 'Photo not found');
    const file = path.join(PHOTO_DIR, path.basename(c.id), path.basename(p.file));
    if (!fs.existsSync(file)) throw fail(404, 'Photo file missing');
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(p.type).sendFile(file);
  }));
  app.delete('/api/complaints/:id/photos/:pid', requireUser, wrap(async (req, res) => {
    const u = req.user;
    const c = await getOr404(req.params.id, u);
    const p = (c.photos || []).find((x) => x.id === req.params.pid);
    if (!p) throw fail(404, 'Photo not found');
    if (!(isAdmin(u) || p.by === u.id)) throw fail(403, 'Only the person who added it or an admin can remove a photo.');
    fs.rmSync(path.join(PHOTO_DIR, path.basename(c.id), path.basename(p.file)), { force: true });
    const doc = await store.update('complaints', c.id, (d) => {
      d.photos = (d.photos || []).filter((x) => x.id !== p.id);
      log(d, u, 'photo', 'Photo removed');
      return d;
    });
    res.json({ complaint: doc });
  }));

  return { PRIORITY_LABEL, DEFAULT_SLA, fmtIst };
};
