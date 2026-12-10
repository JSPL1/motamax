/* Motamax portal — Complaint management (service tickets): register, assign, field-engineer workflow,
   pending tracking (who has the next action and why), TAT / escalation, photos and MIS reports.
   Loaded after portal.js, which exposes window.MMXP (api, ui helpers, current user). */
(function () {
  'use strict';
  const P = window.MMXP;
  const { $, $$, esc, icon, toast, openModal, closeModal, fmtDate, ago, initials } = P;
  const H = 3600000;

  const ST = {
    new: { label: 'Registered', color: '#1A9BD7' }, assigned: { label: 'Assigned', color: '#4F46E5' },
    acknowledged: { label: 'Acknowledged', color: '#8E5CF5' }, travelling: { label: 'On the way', color: '#0EA5E9' },
    at_site: { label: 'At site', color: '#14B8A6' }, on_hold: { label: 'Pending', color: '#FF9F0A' },
    restored: { label: 'Restored (temp.)', color: '#84CC16' }, resolved: { label: 'Resolved', color: '#22B45A' },
    closed: { label: 'Closed', color: '#64748B' }, cancelled: { label: 'Cancelled', color: '#94A3B8' },
  };
  const PARTY = {
    coordinator: { label: 'Service desk', color: '#1A9BD7' }, engineer: { label: 'Engineer', color: '#8E5CF5' },
    stores: { label: 'Stores', color: '#FF9F0A' }, oem: { label: 'OEM', color: '#E3342F' }, customer: { label: 'Customer', color: '#14B8A6' },
  };
  const PRI = { P1: { label: 'P1 Critical', color: '#E3342F' }, P2: { label: 'P2 High', color: '#FF9F0A' }, P3: { label: 'P3 Medium', color: '#1A9BD7' }, P4: { label: 'P4 Low', color: '#64748B' } };
  const STAGES = [
    ['response', 'Response', 'acknowledgedAt', 'Engineer acknowledged'],
    ['attend', 'Attendance', 'attendedAt', 'Reached site'],
    ['restore', 'Restoration', 'restoredAt', 'Service restored'],
    ['resolve', 'Resolution', 'resolvedAt', 'Rectified & tested'],
  ];
  const OPEN = ['new', 'assigned', 'acknowledged', 'travelling', 'at_site', 'on_hold', 'restored'];
  const AVAIL = { available: ['Available', '#22B45A'], on_site: ['On site', '#14B8A6'], travelling: ['Travelling', '#0EA5E9'], leave: ['On leave', '#E3342F'], off_duty: ['Off duty', '#64748B'] };
  const ESC_LEVEL = { 1: 'L1 · Service coordinator', 2: 'L2 · Service manager', 3: 'L3 · Management' };
  const ACTION = {
    created: 'Registered', assigned: 'Assigned', acknowledged: 'Acknowledged', travelling: 'On the way', at_site: 'Reached site',
    hold: 'Put on hold', resumed: 'Resumed', restored: 'Service restored', resolved: 'Resolved', closed: 'Closed', reopened: 'Reopened',
    cancelled: 'Cancelled', escalated: 'Escalated', note: 'Note', edited: 'Details edited', priority: 'Priority changed', photo: 'Photo',
  };

  let META = null;
  const me = () => P.me();
  const isAdmin = () => me().role === 'admin';
  const isEng = () => me().role === 'engineer';
  const isClient = () => me().role === 'client';
  const isField = () => isEng() || isClient();
  // plain-language status for clients
  function clientStage(c) {
    return { new: 'Registered — assigning an engineer', assigned: 'Engineer assigned', acknowledged: c.plannedAt ? 'Visit planned ' + fmtDate(c.plannedAt) : 'Engineer will plan the visit',
      travelling: 'Engineer on the way', at_site: 'Engineer working at site', on_hold: c.party === 'customer' ? 'Waiting for you: ' + (META?.holdReasons[c.holdReason]?.label || '') : 'On hold — parts / support awaited',
      restored: 'Service restored — permanent fix pending', resolved: 'Resolved — please confirm', closed: 'Closed', cancelled: 'Cancelled' }[c.status] || c.status;
  }
  const isDesk = () => ['admin', 'telecaller'].includes(me().role);
  async function meta(force) { if (!META || force) META = await P.api('/complaints/meta'); return META; }

  /* ---------------- TAT engine ---------------- */
  const ms = (iso) => (iso ? new Date(iso).getTime() : null);
  function pausedMs(c, from, to) {
    if (!META?.pauseOnCustomer) return 0;
    let p = 0;
    for (const s of c.segments || []) {
      if (s.party !== 'customer') continue;
      const a = Math.max(from, ms(s.from)); const b = Math.min(to, s.to ? ms(s.to) : Date.now());
      if (b > a) p += b - a;
    }
    return p;
  }
  function stage(c, key) {
    const def = STAGES.find((s) => s[0] === key);
    const slaH = META.sla[c.priority]?.[key] ?? 0;
    const allowed = slaH * H;
    const start = ms(c.reportedAt);
    const at = ms(c[def[2]]);
    const stopped = !at && ['closed', 'cancelled'].includes(c.status);
    const end = at || (stopped ? ms(c.closedAt) || Date.now() : Date.now());
    const elapsed = Math.max(0, end - start - pausedMs(c, start, end));
    const r = { key, label: def[1], slaH, allowed, elapsed, at: c[def[2]], due: start + allowed + pausedMs(c, start, Date.now()) };
    if (c.status === 'cancelled' && !at) return { ...r, state: 'na' };
    if (at || stopped) { r.state = elapsed <= allowed ? 'met' : 'missed'; r.missedBy = Math.max(0, elapsed - allowed); return r; }
    r.remaining = allowed - elapsed;
    r.state = r.remaining < 0 ? 'overdue' : elapsed / allowed >= 0.75 ? 'risk' : 'running';
    return r;
  }
  const stagesOf = (c) => STAGES.map((s) => stage(c, s[0]));
  const currentStage = (c) => stagesOf(c).find((s) => ['running', 'risk', 'overdue'].includes(s.state)) || null;
  function escLevel(c) {
    let lvl = 0;
    if (OPEN.includes(c.status)) {
      for (const s of stagesOf(c)) {
        if (s.state !== 'overdue') continue;
        const r = (s.elapsed - s.allowed) / s.allowed;
        lvl = Math.max(lvl, r >= 1 ? 3 : r >= 0.5 ? 2 : 1);
      }
      for (const e of c.escalations || []) lvl = Math.max(lvl, e.level || 1);
    }
    return lvl;
  }
  const breached = (c) => stagesOf(c).some((s) => s.state === 'overdue' || s.state === 'missed');
  function waiting(c) {
    const out = { coordinator: 0, engineer: 0, stores: 0, oem: 0, customer: 0 };
    for (const s of c.segments || []) out[s.party] = (out[s.party] || 0) + Math.max(0, (s.to ? ms(s.to) : (OPEN.includes(c.status) || c.status === 'resolved' ? Date.now() : ms(s.from))) - ms(s.from));
    return out;
  }
  const hrs = (msv) => (msv == null ? '—' : (Math.round((msv / H) * 10) / 10).toLocaleString('en-IN'));
  function dur(msv) {
    if (msv == null) return '—';
    const neg = msv < 0; let m = Math.round(Math.abs(msv) / 60000);
    const d = Math.floor(m / 1440); m -= d * 1440; const h = Math.floor(m / 60); m -= h * 60;
    const s = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
    return neg ? '-' + s : s;
  }
  const overdueFollow = (c) => c.followUpAt && OPEN.includes(c.status) && ms(c.followUpAt) <= Date.now();
  const overdueVisit = (c) => c.plannedAt && !c.attendedAt && OPEN.includes(c.status) && ms(c.plannedAt) < Date.now();
  const holdLabel = (k) => META.holdReasons[k]?.label || k || '';
  function pendingWith(c) {
    if (!OPEN.includes(c.status) && c.status !== 'resolved') return '—';
    const p = PARTY[c.party] || { label: c.party || '—' };
    const who = c.party === 'engineer' ? c.engineerName || 'Engineer' : c.party === 'coordinator' ? 'Service desk' : p.label;
    return who;
  }
  function whyPending(c) {
    if (c.status === 'on_hold') return `${holdLabel(c.holdReason)}${c.holdNote ? ' — ' + c.holdNote : ''}`;
    return { new: 'Not yet assigned', assigned: 'Awaiting engineer acknowledgement', acknowledged: c.plannedAt ? 'Visit planned ' + fmtDate(c.plannedAt) : 'Visit not yet planned', travelling: 'Engineer on the way', at_site: 'Work in progress at site', restored: 'Temporary restoration; permanent fix pending' + (c.pendingWork ? ' — ' + c.pendingWork : ''), resolved: 'Awaiting customer confirmation / closure' }[c.status] || '';
  }

  /* ---------------- small ui ---------------- */
  const sBadge = (s) => `<span class="p-badge" style="--bc:${ST[s]?.color || '#888'}">${esc(ST[s]?.label || s)}</span>`;
  const pBadge = (p) => `<span class="c-pri" style="--bc:${PRI[p]?.color || '#888'}">${esc(p)}</span>`;
  const partyChip = (c) => (OPEN.includes(c.status) || c.status === 'resolved') && c.party ? `<span class="c-party" style="--bc:${PARTY[c.party]?.color || '#888'}">${esc(PARTY[c.party]?.label || c.party)}</span>` : '';
  const escBadge = (c) => { const l = escLevel(c); return l ? `<span class="c-esc l${l}" title="${esc(ESC_LEVEL[l])}">▲ L${l}</span>` : ''; };
  function tatChip(c) {
    if (!OPEN.includes(c.status)) {
      if (c.status === 'cancelled') return '<span class="p-muted">—</span>';
      const missed = stagesOf(c).filter((s) => s.state === 'missed');
      return missed.length ? `<span class="c-tat missed">Missed: ${missed.map((s) => s.label).join(', ')}</span>` : '<span class="c-tat met">All met</span>';
    }
    const s = currentStage(c);
    if (!s) return '';
    return `<span class="c-tat ${s.state}" title="${esc(s.label)} due ${esc(fmtDate(new Date(s.due).toISOString()))}">${esc(s.label)} · ${s.state === 'overdue' ? 'over by ' + dur(-s.remaining) : dur(s.remaining) + ' left'}</span>`;
  }
  const toLocal = (iso) => (iso ? new Date(new Date(iso) - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
  const fromLocal = (v) => (v ? new Date(v).toISOString() : null);
  const opt = (list, cur, lbl = (x) => x) => list.map((x) => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${esc(lbl(x))}</option>`).join('');
  function busy(btn, on) { if (!btn) return; btn.disabled = on; btn.classList.toggle('loading', on); }
  function csvDownload(name, head, rows) {
    const safe = (v) => { const s = v == null ? '' : String(v); const t = /^[=+\-@]/.test(s) ? "'" + s : s; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const text = '﻿' + [head, ...rows].map((r) => r.map(safe).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    a.download = `${name}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  /* ---------------- register / edit ---------------- */
  let LIST_CACHE = [];
  const typeOptions = (types, cur) => {
    const common = types.filter((t) => t.common);
    const cats = [...new Set(types.filter((t) => !t.common).map((t) => t.category))];
    return `${common.length ? `<optgroup label="Most common">${common.map((t) => `<option value="${esc(t.id)}" ${t.id === cur ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</optgroup>` : ''}`
      + cats.map((cat) => `<optgroup label="${esc(cat)}">${types.filter((t) => !t.common && t.category === cat).map((t) => `<option value="${esc(t.id)}" ${t.id === cur ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</optgroup>`).join('');
  };
  async function complaintForm(prefill = {}, existing = null) {
    const m = await meta();
    if (!LIST_CACHE.length) { try { LIST_CACHE = (await P.api('/complaints')).complaints; } catch { /* ignore */ } }
    const c = existing || prefill;
    const types = m.types || [];
    if (isClient()) { clientForm(m, c, existing); return; }
    const customers = [...new Set(LIST_CACHE.map((x) => x.customer).filter(Boolean))].sort();
    const sites = [...new Set(LIST_CACHE.map((x) => x.site).filter(Boolean))].sort();
    const engOpts = m.engineers.map((e) => `<option value="${e.id}">${esc(e.name)}${e.role === 'admin' ? ' (admin)' : ''} · ${esc(AVAIL[e.availability]?.[0] || '')}</option>`).join('');
    openModal(`<h2>${existing ? 'Edit ' + esc(existing.ref) : 'Register complaint'}</h2>
      <p class="p-muted">${existing ? 'Update the customer, asset or fault details.' : 'Every complaint gets a reference number and is tracked until it is closed.'}</p>
      <form id="cForm" class="p-form c-form">
        <fieldset><legend>Customer &amp; site</legend>
          ${!existing && m.clients?.length ? `<label class="p-block">Client account <small class="p-muted">(links it to the client's login and sends them emails)</small><select name="clientId"><option value="">No client login / walk-in customer</option>${m.clients.map((x) => `<option value="${x.id}">${esc(x.company || x.name)}${x.company ? ' — ' + esc(x.name) : ''}</option>`).join('')}</select></label><p class="p-hint" id="fixedHint" hidden></p>` : ''}
          <div class="p-form-row"><label>Customer / organisation*<input name="customer" list="dlCust" value="${esc(c.customer || '')}" required autocomplete="off"></label>
            <label>Site / plant / location<input name="site" list="dlSite" value="${esc(c.site || '')}" autocomplete="off"></label></div>
          <label class="p-block">Address<input name="address" value="${esc(c.address || '')}"></label>
          <div class="p-form-row three"><label>Contact person<input name="contactName" value="${esc(c.contactName || '')}"></label>
            <label>Contact phone<input name="contactPhone" type="tel" value="${esc(c.contactPhone || '')}"></label>
            <label>Contact email<input name="contactEmail" type="email" value="${esc(c.contactEmail || '')}"></label></div>
        </fieldset>
        <fieldset><legend>Fault</legend>
          ${existing ? '' : `<label class="p-block">Complaint type<select name="typeId"><option value="">Choose…</option>${typeOptions(types, c.typeId)}</select></label>`}
          <label class="p-block">Fault summary*<input name="title" value="${esc(c.title || '')}" required placeholder="e.g. Camera offline since morning"></label>
          <label class="p-block">Details<textarea name="description" rows="3">${esc(c.description || '')}</textarea></label>
          <div class="p-form-row three"><label>System / category*<select name="category" required><option value="">Choose…</option>${opt(m.categories, c.category)}</select></label>
            <label>Priority<select name="priority">${opt(m.priorities, c.priority || 'P3', (p) => m.priorityLabels[p])}</select></label>
            <label>Source<select name="source"><option value="">—</option>${opt(m.sources, c.source)}</select></label></div>
        </fieldset>
        <details class="c-more" ${existing ? 'open' : ''}><summary>Asset, contract and reporting details</summary>
          <div class="p-form-row"><label>Asset / equipment<input name="assetName" value="${esc(c.assetName || '')}" placeholder="e.g. PTZ camera – Gate 2"></label>
            <label>Location at site<input name="assetLocation" value="${esc(c.assetLocation || '')}"></label></div>
          <div class="p-form-row three"><label>Make / model<input name="assetModel" value="${esc(c.assetModel || '')}"></label>
            <label>Serial no.<input name="assetSerial" value="${esc(c.assetSerial || '')}"></label>
            <label>Contract<select name="contract"><option value="">—</option>${opt(m.contracts, c.contract)}</select></label></div>
          <div class="p-form-row"><label>Reported by (customer side)<input name="reportedBy" value="${esc(c.reportedBy || '')}"></label>
            <label>Reported at<input name="reportedAt" type="datetime-local" value="${toLocal(c.reportedAt || new Date().toISOString())}" ${existing && !isAdmin() ? 'disabled' : ''}></label></div>
        </details>
        ${existing ? '' : isAdmin() ? `<fieldset><legend>Assignment</legend><div class="p-form-row"><label>Assign engineer<select name="engineerId"><option value="">Later / client's fixed engineer</option>${engOpts}</select></label><label>Planned visit<input name="plannedAt" type="datetime-local"></label></div></fieldset>`
        : isEng() ? `<label class="p-check"><input type="checkbox" name="selfAssign" checked> Assign to me (I am attending this)</label>` : ''}
        <p class="p-hint" id="slaHint"></p>
        <div class="c-form-foot"><button class="p-btn p-btn-primary" type="submit">${existing ? 'Save changes' : 'Register complaint'}</button><button class="p-btn" type="button" id="cCancel">Cancel</button></div>
      </form>
      <datalist id="dlCust">${customers.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <datalist id="dlSite">${sites.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`);
    $('#modal .p-dialog').classList.add('wide');
    const f = $('#cForm');
    const hint = () => { const s = m.sla[f.priority.value]; $('#slaHint').innerHTML = `TAT for ${esc(m.priorityLabels[f.priority.value])}: respond in <b>${s.response} h</b>, attend in <b>${s.attend} h</b>, restore in <b>${s.restore} h</b>, resolve in <b>${s.resolve} h</b>.`; };
    f.priority.addEventListener('change', hint); hint();
    f.typeId?.addEventListener('change', () => {
      const t = types.find((x) => x.id === f.typeId.value); if (!t) return;
      if (m.categories.includes(t.category)) f.category.value = t.category;
      f.priority.value = t.priority; hint();
      if (!f.title.value || types.some((x) => x.name === f.title.value)) f.title.value = t.name;
    });
    f.clientId?.addEventListener('change', () => {
      const cl = m.clients.find((x) => x.id === f.clientId.value);
      const fh = $('#fixedHint');
      if (!cl) { fh.hidden = true; return; }
      f.customer.value = cl.company || cl.name;
      for (const [k, v] of [['address', cl.address], ['contactName', cl.name], ['contactPhone', cl.phone], ['contactEmail', cl.email], ['contract', cl.contract]]) if (v) f[k].value = v;
      if (cl.sites.length) { f.site.value = f.site.value || cl.sites[0]; $('#dlSite').innerHTML = cl.sites.map((x) => `<option value="${esc(x)}">`).join(''); }
      const fixed = cl.fixedEngineerIds.map((id) => m.engineers.find((e) => e.id === id)?.name).filter(Boolean);
      fh.hidden = !fixed.length; fh.innerHTML = fixed.length ? `Fixed engineer for this client: <b>${esc(fixed.join(', '))}</b> — assigned automatically unless you choose someone else.` : '';
    });
    f.customer.addEventListener('change', () => {
      // fill contact details from this customer's latest complaint
      const last = LIST_CACHE.find((x) => x.customer.toLowerCase() === f.customer.value.trim().toLowerCase());
      if (!last) return;
      for (const k of ['site', 'address', 'contactName', 'contactPhone', 'contactEmail', 'contract']) if (!f[k].value && last[k]) f[k].value = last[k];
    });
    $('#cCancel').addEventListener('click', closeModal);
    submitForm(f, prefill, existing);
  }
  function submitForm(f, prefill, existing) {
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(f));
      if ('reportedAt' in d) d.reportedAt = fromLocal(d.reportedAt);
      if ('plannedAt' in d) d.plannedAt = fromLocal(d.plannedAt);
      d.selfAssign = Boolean(d.selfAssign);
      if (prefill.enquiryId) d.enquiryId = prefill.enquiryId;
      const btn = f.querySelector('[type=submit]'); busy(btn, true);
      try {
        const r = existing ? await P.api('/complaints/' + existing.id, { method: 'PATCH', body: d }) : await P.api('/complaints', { method: 'POST', body: d });
        closeModal(); LIST_CACHE = [];
        toast(existing ? 'Complaint updated' : `Complaint ${r.complaint.ref} registered${r.complaint.engineerName ? ' · engineer: ' + r.complaint.engineerName : ''}${r.complaint.repeatOfRef ? ' · repeat of ' + r.complaint.repeatOfRef : ''}`);
        P.refreshCounts();
        if (location.hash === '#/complaint/' + r.complaint.id) P.route(); else location.hash = '#/complaint/' + r.complaint.id;
      } catch (err) { toast(err.message, 'err'); busy(btn, false); }
    });
  }
  // the client's own form: pick a predefined complaint type (10 most common first), site, equipment and a description
  function clientForm(m, c, existing) {
    const types = m.types || [];
    const me0 = m.clients?.[0] || {};
    const common = types.filter((t) => t.common).slice(0, 10);
    const sites = me0.sites || [];
    openModal(`<h2>${existing ? 'Edit ' + esc(existing.ref) : 'Register a complaint'}</h2>
      <p class="p-muted">${existing ? 'Update the details of your complaint.' : 'Tell us what is wrong. You get a complaint number and email updates until it is fixed.'}</p>
      <form id="cForm" class="p-form c-form">
        ${existing ? '' : `<div class="p-block"><small>Most common problems — tap one</small><div class="c-type-chips">${common.map((t) => `<button type="button" class="c-chip" data-type="${esc(t.id)}">${esc(t.name)}</button>`).join('')}</div></div>
        <label class="p-block">Complaint type*<select name="typeId" required><option value="">Choose the problem…</option>${typeOptions(types, c.typeId)}</select></label>`}
        <div class="p-form-row"><label>Site / location${sites.length ? `*<select name="site" required>${sites.map((x) => `<option ${x === c.site ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>` : `<input name="site" value="${esc(c.site || '')}" placeholder="e.g. Head office, 2nd floor">`}</label>
          <label>Equipment / device<input name="assetName" value="${esc(c.assetName || '')}" placeholder="e.g. Camera near main gate"></label></div>
        <label class="p-block">Describe the problem*<textarea name="description" rows="4" required placeholder="What happened, since when, anything you already tried">${esc(c.description || '')}</textarea></label>
        <div class="p-form-row three"><label>Contact person<input name="contactName" value="${esc(c.contactName || me().name)}"></label>
          <label>Contact phone<input name="contactPhone" type="tel" value="${esc(c.contactPhone || me0.phone || '')}"></label>
          <label>Serial no.<input name="assetSerial" value="${esc(c.assetSerial || '')}" placeholder="optional"></label></div>
        <p class="p-hint" id="slaHint"></p>
        <div class="c-form-foot"><button class="p-btn p-btn-primary" type="submit">${existing ? 'Save changes' : 'Submit complaint'}</button><button class="p-btn" type="button" id="cCancel">Cancel</button></div>
      </form>`);
    $('#modal .p-dialog').classList.add('wide');
    const f = $('#cForm');
    const hint = () => {
      const t = types.find((x) => x.id === f.typeId?.value);
      $$('.c-chip', f).forEach((b) => b.classList.toggle('on', b.dataset.type === f.typeId?.value));
      if (!t) { $('#slaHint').innerHTML = ''; return; }
      const s = m.sla[t.priority];
      $('#slaHint').innerHTML = `Our target for this type: first response within <b>${s.response} h</b>, engineer at site within <b>${s.attend} h</b>, fixed within <b>${s.resolve} h</b>.`;
    };
    f.typeId?.addEventListener('change', hint);
    $$('.c-chip', f).forEach((b) => b.addEventListener('click', () => { f.typeId.value = b.dataset.type; hint(); }));
    $('#cCancel').addEventListener('click', closeModal);
    submitForm(f, {}, existing);
  }

  /* ---------------- list ---------------- */
  const TABS = [
    ['open', 'Open', (c) => OPEN.includes(c.status)], ['unassigned', 'Unassigned', (c) => c.status === 'new'],
    ['pending', 'Pending', (c) => c.status === 'on_hold'], ['overdue', 'TAT overdue', (c) => OPEN.includes(c.status) && stagesOf(c).some((s) => s.state === 'overdue')],
    ['escalated', 'Escalated', (c) => escLevel(c) > 0], ['followup', 'Follow-up due', (c) => overdueFollow(c) || overdueVisit(c)],
    ['resolved', 'Awaiting closure', (c) => c.status === 'resolved'], ['closed', 'Closed', (c) => ['closed', 'cancelled'].includes(c.status)], ['all', 'All', () => true],
  ];
  async function viewList() {
    P.setTitle(isField() ? 'My complaints' : 'Complaints');
    const [m, { complaints }] = await Promise.all([meta(true), P.api('/complaints')]);
    LIST_CACHE = complaints;
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const tab = params.get('tab') || 'open';
    const mine = isEng() ? complaints.filter((c) => c.engineerId === me().id || (c.supportIds || []).includes(me().id) || c.createdBy === me().id) : complaints;
    const counts = Object.fromEntries(TABS.map(([k, , fn]) => [k, mine.filter(fn).length]));
    counts.progress = mine.filter((c) => OPEN.includes(c.status) && c.status !== 'new').length;
    counts.fresh = mine.filter((c) => c.status === 'assigned').length;
    // fewer, simpler options for clients and engineers
    const tabs = isClient() ? TABS.filter((t) => ['open', 'resolved', 'closed', 'all'].includes(t[0])).map((t) => (t[0] === 'resolved' ? ['resolved', 'Awaiting your confirmation', t[2]] : t))
      : isEng() ? TABS.filter((t) => ['open', 'pending', 'overdue', 'followup', 'resolved', 'closed', 'all'].includes(t[0])) : TABS;
    const kpis = isClient() ? [['Open', counts.open, '#1A9BD7', 'open'], ['Engineer working', counts.progress, '#0EA5E9', 'open'], ['Awaiting your confirmation', counts.resolved, '#22B45A', 'resolved'], ['Closed', counts.closed, '#64748B', 'closed']]
      : isEng() ? [['My open', counts.open, '#1A9BD7', 'open'], ['New — to acknowledge', counts.fresh, '#4F46E5', 'open'], ['On hold', counts.pending, '#FF9F0A', 'pending'], ['TAT overdue', counts.overdue, '#E3342F', 'overdue']]
        : [['Open', counts.open, '#1A9BD7', 'open'], ['Unassigned', counts.unassigned, '#4F46E5', 'unassigned'], ['Pending', counts.pending, '#FF9F0A', 'pending'],
          ['TAT overdue', counts.overdue, '#E3342F', 'overdue'], ['Escalated', counts.escalated, '#B91C1C', 'escalated'], ['Awaiting closure', counts.resolved, '#22B45A', 'resolved']];
    const myAvail = m.engineers.find((e) => e.id === me().id);
    P.view.innerHTML = `
      ${isEng() ? `<div class="p-card c-avail"><div><small>My availability</small><b>${esc(AVAIL[myAvail?.availability || 'available'][0])}</b></div>
        <div class="c-avail-pick">${Object.entries(AVAIL).map(([k, [l, col]]) => `<button data-av="${k}" class="${(myAvail?.availability || 'available') === k ? 'on' : ''}" style="--bc:${col}">${l}</button>`).join('')}</div></div>` : ''}
      <div class="p-kpis c-kpis" style="grid-template-columns:repeat(${kpis.length},1fr)">${kpis.map(([l, v, col, t], i) => `<a class="p-kpi" href="#/complaints?tab=${t}" style="--kc:${col};--i:${i}"><small>${l}</small><b>${v}</b><i></i></a>`).join('')}</div>
      <div class="p-card">
        <div class="c-tabs" role="tablist">${tabs.map(([k, l]) => `<a href="#/complaints?tab=${k}" class="${k === tab ? 'on' : ''}">${l}<b>${counts[k]}</b></a>`).join('')}</div>
        <div class="p-filters c-filters">
          <input type="search" id="cq" placeholder="${isClient() ? 'Search complaint no., site, equipment, problem…' : 'Search ref, customer, site, asset, serial, fault…'}">
          ${isClient() ? '' : `<select id="cp"><option value="">All priorities</option>${opt(m.priorities, '', (p) => m.priorityLabels[p])}</select>`}
          ${isField() ? '' : `<select id="cc"><option value="">All systems</option>${opt(m.categories, '')}</select>
          <select id="cw"><option value="">Pending with: anyone</option>${Object.entries(PARTY).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')}</select>`}
          ${isField() ? '' : `<select id="ce"><option value="">All engineers</option><option value="none">Unassigned</option>${m.engineers.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select>`}
          <button class="p-btn" id="cExport">${icon('p-download')}<span>CSV</span></button>
          <button class="p-btn p-btn-primary" id="cNew">${icon('p-plus')}<span>Register complaint</span></button>
        </div>
        <div id="cRows"></div>
      </div>`;
    let rows = [];
    const draw = () => {
      const q = $('#cq').value.trim().toLowerCase(); const pr = $('#cp')?.value; const ca = $('#cc')?.value; const w = $('#cw')?.value; const e = $('#ce')?.value;
      const fn = (TABS.find((t) => t[0] === tab) || TABS[0])[2];
      rows = mine.filter(fn).filter((c) => (!pr || c.priority === pr) && (!ca || c.category === ca) && (!w || (c.party === w && (OPEN.includes(c.status) || c.status === 'resolved')))
        && (!e || (e === 'none' ? !c.engineerId : c.engineerId === e || (c.supportIds || []).includes(e)))
        && (!q || [c.ref, c.customer, c.site, c.assetName, c.assetSerial, c.assetModel, c.title, c.contactName, c.contactPhone, c.engineerName].join(' ').toLowerCase().includes(q)));
      // most urgent first: escalation, overdue, priority, age
      rows.sort((a, b) => escLevel(b) - escLevel(a) || (stagesOf(b).some((s) => s.state === 'overdue') - stagesOf(a).some((s) => s.state === 'overdue')) || a.priority.localeCompare(b.priority) || a.reportedAt.localeCompare(b.reportedAt));
      if (tab === 'closed' || tab === 'all') rows.sort((a, b) => b.reportedAt.localeCompare(a.reportedAt));
      const host = $('#cRows');
      if (!rows.length) { host.innerHTML = `<div class="p-empty">${mine.length ? 'No complaints match.' : `No complaints yet. Use <b>Register complaint</b> to ${isClient() ? 'tell us about a problem' : 'log the first one'}.`}</div>`; return; }
      host.innerHTML = `<div class="c-list">${rows.map((c) => `
        <a class="c-row ${escLevel(c) ? 'is-esc' : ''}" href="#/complaint/${c.id}">
          <div class="c-row-a"><b class="c-ref">${esc(c.ref)}</b>${pBadge(c.priority)}${sBadge(c.status)}${isClient() ? '' : escBadge(c)}${c.repeatOfRef ? '<span class="c-rep" title="Repeat fault">↻ Repeat</span>' : ''}</div>
          <div class="c-row-b"><b>${esc(c.customer)}</b>${c.site ? ` · ${esc(c.site)}` : ''}<span>${esc(c.title)}</span><small>${esc([c.category, c.assetName].filter(Boolean).join(' · '))}</small></div>
          ${isClient() ? `<div class="c-row-c"><small>Status</small><b>${esc(clientStage(c))}</b></div>` : `<div class="c-row-c"><small>Pending with</small>${partyChip(c)}${c.party === 'engineer' ? ` <b>${esc(pendingWith(c))}</b>` : ''}<span class="c-why">${esc(whyPending(c))}</span></div>`}
          <div class="c-row-d"><small>${c.engineerName ? 'Engineer' : 'Engineer'}</small><b>${c.engineerName ? esc(c.engineerName) : '<span class="p-warn">Not assigned</span>'}</b><span>Age ${dur(Date.now() - ms(c.reportedAt))}</span>${c.followUpAt && OPEN.includes(c.status) ? `<span class="${overdueFollow(c) ? 'p-warn' : ''}">Follow-up ${esc(fmtDate(c.followUpAt))}</span>` : ''}${overdueVisit(c) ? '<span class="p-warn">Planned visit missed</span>' : ''}</div>
          <div class="c-row-e">${tatChip(c)}</div>
        </a>`).join('')}</div>`;
    };
    ['#cq', '#cp', '#cc', '#cw', '#ce'].forEach((s) => $(s)?.addEventListener('input', draw));
    draw();
    $('#cNew').addEventListener('click', () => complaintForm());
    $('#cExport').addEventListener('click', () => csvDownload('motamax-complaints', ['Ref', 'Reported', 'Customer', 'Site', 'System', 'Asset', 'Serial', 'Fault', 'Priority', 'Status', 'Pending with', 'Why pending', 'Next action', 'Follow-up', 'Engineer', 'Escalation', 'Current TAT stage', 'TAT state'],
      rows.map((c) => { const s = currentStage(c); return [c.ref, fmtDate(c.reportedAt), c.customer, c.site, c.category, c.assetName, c.assetSerial, c.title, c.priority, ST[c.status]?.label, pendingWith(c), whyPending(c), c.nextAction, c.followUpAt ? fmtDate(c.followUpAt) : '', c.engineerName, escLevel(c) ? 'L' + escLevel(c) : '', s?.label || '', s ? (s.state === 'overdue' ? 'Over by ' + dur(-s.remaining) : dur(s.remaining) + ' left') : '']; })));
    $$('[data-av]').forEach((b) => b.addEventListener('click', async () => {
      try { await P.api('/me/availability', { method: 'POST', body: { availability: b.dataset.av } }); toast('Availability: ' + AVAIL[b.dataset.av][0]); P.route(); } catch (err) { toast(err.message, 'err'); }
    }));
  }

  /* ---------------- detail ---------------- */
  async function viewDetail(id) {
    const [m, { complaint: c }] = await Promise.all([meta(), P.api('/complaints/' + id)]);
    P.setTitle(c.ref);
    const team = c.engineerId === me().id || (c.supportIds || []).includes(me().id);
    const can = { work: team || isAdmin(), admin: isAdmin(), desk: isDesk(), client: isClient() };
    const cl = (m.clients || []).find((x) => x.id === c.clientId);
    const engName = (i) => (m.engineers || []).find((e) => e.id === i)?.name;
    const l2Names = cl ? (cl.level2EngineerIds || []).map(engName).filter(Boolean) : [];
    const st = c.status;
    const acts = [];
    const A = (k, label, cls = '') => acts.push(`<button class="p-btn ${cls}" data-act="${k}">${label}</button>`);
    if (can.admin && OPEN.includes(st)) A('assign', c.engineerId ? 'Reassign' : 'Assign engineer', c.engineerId ? '' : 'p-btn-primary');
    if (can.work && st === 'assigned') A('accept', 'Acknowledge', 'p-btn-primary');
    if (can.work && ['assigned', 'acknowledged', 'on_hold', 'restored'].includes(st)) A('travel', 'On the way');
    if (can.work && ['assigned', 'acknowledged', 'travelling', 'on_hold', 'restored'].includes(st)) A('reach', 'Reached site', st === 'travelling' || st === 'acknowledged' ? 'p-btn-primary' : '');
    if (can.work && ['at_site', 'travelling', 'acknowledged', 'on_hold'].includes(st) && !c.restoredAt) A('restore', 'Restored (temporary)');
    if (can.work && OPEN.includes(st) && st !== 'new') A('resolve', 'Resolve', st === 'at_site' || st === 'restored' ? 'p-btn-ok' : '');
    if (can.work && OPEN.includes(st)) A('hold', st === 'on_hold' ? 'Change pending reason' : 'Put on hold');
    if (can.work && st === 'on_hold') A('resume', 'Resume work', 'p-btn-primary');
    if (can.desk && st === 'resolved') A('close', 'Close (customer confirmed)', 'p-btn-ok');
    if (can.client && st === 'resolved') { A('close', 'Confirm & close', 'p-btn-ok'); A('reopen', 'Not fixed — reopen'); }
    if (can.admin && ['resolved', 'closed'].includes(st)) A('reopen', 'Reopen');
    if (OPEN.includes(st) && !can.client) A('escalate', 'Escalate', 'p-btn-ghost-danger');
    if (can.admin && OPEN.includes(st)) A('priority', 'Change priority');
    if (isAdmin() || (c.createdBy === me().id && (!can.client || st === 'new'))) A('edit', 'Edit details');
    if (can.admin && !['closed', 'cancelled'].includes(st)) A('cancel', 'Cancel', 'p-btn-ghost-danger');
    if (me().superAdmin) A('delete', 'Delete', 'p-btn-ghost-danger');

    const stages = stagesOf(c);
    const wait = waiting(c);
    const waitTotal = Object.values(wait).reduce((a, b) => a + b, 0) || 1;
    const kv = (k, v) => (v ? `<div class="p-kv"><small>${k}</small><b>${esc(v)}</b></div>` : '');
    const wa = (() => { const d = String(c.contactPhone || '').replace(/\D/g, ''); return d ? 'https://wa.me/' + (d.length === 10 ? '91' + d : d) : null; })();
    const lvl = escLevel(c);
    P.view.innerHTML = `
      <a class="p-back" href="#/complaints">${icon('p-back')} Complaints</a>
      <div class="p-card c-head">
        <div class="c-head-top"><b class="c-ref big">${esc(c.ref)}</b>${pBadge(c.priority)}${sBadge(st)}${escBadge(c)}${c.reopenCount ? `<span class="c-rep">Reopened ×${c.reopenCount}</span>` : ''}${c.repeatOfRef ? `<a class="c-rep" href="#/complaint/${c.repeatOf}">↻ Repeat of ${esc(c.repeatOfRef)}</a>` : ''}</div>
        <h2>${esc(c.title)}</h2>
        <p class="p-muted">${esc([c.customer, c.site, c.category, c.assetName].filter(Boolean).join(' · '))}</p>
        ${can.client && st !== 'cancelled' ? `<div class="c-next"><div><small>Status</small><b>${esc(clientStage(c))}</b></div><div><small>Engineer</small><b>${esc(c.engineerName || 'Being assigned')}</b></div><div><small>Registered</small><b>${esc(fmtDate(c.reportedAt))}</b></div></div>` : ''}
        ${!can.client && (OPEN.includes(st) || st === 'resolved') ? `<div class="c-next"><div><small>Pending with</small>${partyChip(c)}${c.party === 'engineer' ? ` <b>${esc(pendingWith(c))}</b>` : ''}</div><div><small>Why</small><b>${esc(whyPending(c))}</b></div><div><small>Next action</small><b>${esc(c.nextAction || '—')}</b></div><div><small>Follow-up</small><b class="${overdueFollow(c) ? 'p-warn' : ''}">${c.followUpAt ? esc(fmtDate(c.followUpAt)) : '—'}</b></div></div>` : ''}
        ${lvl && !can.client ? `<div class="c-esc-bar l${lvl}">Escalated to <b>${esc(ESC_LEVEL[lvl])}</b>${(c.escalations || []).length ? ' · ' + esc(c.escalations[c.escalations.length - 1].note) : ' · TAT overdue'}</div>` : ''}
        <div class="c-actions">${acts.join('')}</div>
      </div>
      <div class="p-detail c-detail">
        <div class="p-col">
          <div class="p-card"><h3>TAT tracker <small>${esc(m.priorityLabels[c.priority])}${m.pauseOnCustomer ? ' · clock pauses while pending with the customer' : ''}</small></h3>
            <div class="c-stages">${stages.map((s) => `<div class="c-stage ${s.state}"><div class="c-stage-h"><b>${s.label}</b><span>${s.slaH} h target</span></div>
              <div class="c-stage-bar"><i style="width:${Math.min(100, Math.round((s.elapsed / (s.allowed || 1)) * 100))}%"></i></div>
              <small>${s.state === 'met' ? `Met in ${dur(s.elapsed)} · ${esc(fmtDate(s.at))}` : s.state === 'missed' ? `<b>Missed by ${dur(s.missedBy)}</b> · took ${dur(s.elapsed)}` : s.state === 'na' ? 'Not applicable' : s.state === 'overdue' ? `<b>Overdue by ${dur(-s.remaining)}</b> · was due ${esc(fmtDate(new Date(s.due).toISOString()))}` : `${dur(s.remaining)} left · due ${esc(fmtDate(new Date(s.due).toISOString()))}`}</small></div>`).join('')}</div>
          </div>
          <div class="p-card"><h3>Customer &amp; asset</h3>
            <div class="p-quick">${c.contactPhone ? `<a class="p-btn" href="tel:${esc(c.contactPhone)}">${icon('p-phone')}<span>${esc(c.contactPhone)}</span></a>` : ''}${wa ? `<a class="p-btn p-wa" href="${wa}" target="_blank" rel="noopener">${icon('p-wa')}<span>WhatsApp</span></a>` : ''}${c.contactEmail ? `<a class="p-btn" href="mailto:${esc(c.contactEmail)}">${icon('p-mail')}<span>${esc(c.contactEmail)}</span></a>` : ''}</div>
            <div class="p-kvs">${kv('Customer', c.customer)}${kv('Site', c.site)}${kv('Contact', c.contactName)}${kv('Address', c.address)}${kv('System', c.category)}${kv('Asset', c.assetName)}${kv('Make / model', c.assetModel)}${kv('Serial no.', c.assetSerial)}${kv('Location', c.assetLocation)}${kv('Contract', c.contract)}${kv('Source', c.source)}${kv('Reported by', c.reportedBy)}${kv('Reported at', fmtDate(c.reportedAt))}${kv('Registered by', c.createdByName + ' · ' + fmtDate(c.createdAt))}</div>
            ${c.description ? `<div class="p-msg"><small>Fault details</small><p>${esc(c.description)}</p></div>` : ''}
          </div>
          <div class="p-card"><h3>Engineers</h3>
            <div class="p-owner">${c.engineerName ? `<span class="p-avatar">${esc(initials(c.engineerName))}</span><div><b>${esc(c.engineerName)}</b><small>Primary engineer${c.supportNames?.length ? ' · support: ' + esc(c.supportNames.join(', ')) : ''}</small></div>` : '<div><b class="p-warn">Not assigned</b><small>Waiting for the service desk</small></div>'}</div>
            ${c.plannedAt ? `<p class="p-hint" style="margin-top:10px">Visit planned: <b class="${overdueVisit(c) ? 'p-warn' : ''}">${esc(fmtDate(c.plannedAt))}</b>${overdueVisit(c) ? ' (missed)' : ''}</p>` : ''}
          </div>
          ${c.actionTaken || c.rootCause || c.testedBy ? `<div class="p-card"><h3>Rectification report</h3><div class="p-kvs one">${kv('Root cause', c.rootCause)}${kv('Action taken / rectified', c.actionTaken)}${kv('Parts used / replaced', c.partsUsed)}${kv('Tested by', c.testedBy)}${kv('Test result', c.testResult)}${kv('What remains open', c.pendingWork)}${kv('Customer confirmed by', c.customerConfirmedBy)}${c.rating ? kv('Customer rating', '★'.repeat(c.rating) + '☆'.repeat(5 - c.rating)) : ''}${kv('Customer feedback', c.feedback)}</div></div>` : ''}
          <div class="p-card"><h3>Site visits <small>${(c.visits || []).length}</small></h3>
            ${(c.visits || []).length ? `<div class="p-table-wrap"><table class="p-table"><thead><tr><th>Engineer</th><th>Arrived</th><th>Left</th><th>Time on site</th><th>Outcome</th><th>Work done</th></tr></thead><tbody>${c.visits.map((v) => `<tr><td>${esc(v.engineerName)}</td><td>${esc(fmtDate(v.arrivedAt))}${v.lat ? ` <a href="https://maps.google.com/?q=${v.lat},${v.lng}" target="_blank" rel="noopener" title="Check-in position">📍</a>` : ''}</td><td>${v.leftAt ? esc(fmtDate(v.leftAt)) : '<b>On site</b>'}</td><td>${dur((v.leftAt ? ms(v.leftAt) : Date.now()) - ms(v.arrivedAt))}</td><td>${esc(v.outcome || '—')}</td><td>${esc(v.workDone || '')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="p-muted">No site visit yet.</p>'}
          </div>
          <div class="p-card"><div class="p-card-head"><h3>Photos <small>${(c.photos || []).length}</small></h3>
            ${can.work || can.client || c.createdBy === me().id ? `<label class="p-btn sm">${icon('p-plus')}<span>Add photo</span><input type="file" accept="image/jpeg,image/png,image/webp" id="phFile" multiple hidden></label>` : ''}</div>
            ${can.work || can.client || c.createdBy === me().id ? `<div class="p-form-row" style="margin-bottom:10px"><label>Stage<select id="phStage"><option value="before">Before work</option><option value="during" selected>During work</option><option value="after">After rectification</option></select></label><label>Caption<input id="phCap" placeholder="optional"></label></div>` : ''}
            <div class="c-photos">${(c.photos || []).map((p) => `<figure><a href="/api/complaints/${c.id}/photos/${p.id}" target="_blank" rel="noopener"><img loading="lazy" src="/api/complaints/${c.id}/photos/${p.id}" alt="${esc(p.caption || 'Site photo')}"></a><figcaption><b>${esc(p.stage)}</b> ${esc(p.caption || '')}<small>${esc(p.byName)} · ${esc(ago(p.at))}</small>${isAdmin() || p.by === me().id ? `<button class="c-x" data-delph="${p.id}" title="Remove">×</button>` : ''}</figcaption></figure>`).join('') || '<p class="p-muted">No photos yet.</p>'}</div>
          </div>
        </div>
        <div class="p-col">
          <div class="p-card"><h3>${can.client ? 'Message the service desk' : 'Add note / follow-up'}</h3>
            <form id="nForm" class="p-form"><textarea name="note" rows="3" placeholder="${can.client ? 'Any update or question about this complaint…' : 'Call notes, update from site, customer conversation…'}"></textarea>
              <div class="p-form-row">${can.client ? '' : `<label>Next follow-up<input type="datetime-local" name="followUpAt" value="${toLocal(c.followUpAt)}"></label>`}${can.work ? `<label>Planned visit<input type="datetime-local" name="plannedAt" value="${toLocal(c.plannedAt)}"></label>` : ''}</div>
              ${can.work ? `<label class="p-block">Next action<input name="nextAction" value="${esc(c.nextAction || '')}"></label>` : ''}
              <button class="p-btn p-btn-primary" type="submit">${can.client ? 'Send' : 'Save note'}</button></form>
          </div>
          ${can.client ? '' : `<div class="p-card"><h3>Time with each party <small>total ${dur(waitTotal)}</small></h3>
            <div class="c-wait">${Object.entries(wait).filter(([, v]) => v > 0).map(([k, v]) => `<div><span style="--bc:${PARTY[k].color}">${PARTY[k].label}</span><div class="c-wbar"><i style="width:${Math.round((v / waitTotal) * 100)}%;background:${PARTY[k].color}"></i></div><b>${dur(v)}</b></div>`).join('')}</div>
            <details class="c-segs"><summary>Pending timeline</summary><ol>${(c.segments || []).map((s) => `<li><span class="c-party" style="--bc:${PARTY[s.party]?.color}">${PARTY[s.party]?.label || s.party}</span> ${esc(ST[s.status]?.label || s.status)}${s.holdReason ? ' — ' + esc(holdLabel(s.holdReason)) : ''}<small>${esc(fmtDate(s.from))} → ${s.to ? esc(fmtDate(s.to)) : 'now'} · ${dur((s.to ? ms(s.to) : Date.now()) - ms(s.from))}</small></li>`).join('')}</ol></details>
          </div>`}
          ${(c.escalations || []).length && !can.client ? `<div class="p-card"><h3>Escalations</h3>${c.escalations.map((e) => `<div class="c-escrow l${e.level}"><b>${esc(ESC_LEVEL[e.level])}</b>${e.to ? ' → ' + esc(e.to) : ''}<p>${esc(e.note)}</p><small>${esc(e.byName)} · ${esc(fmtDate(e.at))}</small></div>`).join('')}</div>` : ''}
          <div class="p-card"><h3>History <small>${(c.history || []).length} entries</small></h3><ol class="p-timeline c-hist">${[...(c.history || [])].reverse().map((h) => `<li class="h-${esc(h.action)}"><span class="dot"></span><div><b>${esc(ACTION[h.action] || h.action)}</b> <small>${esc(h.byName)} · ${esc(fmtDate(h.at))}</small>${h.note ? `<p>${esc(h.note)}</p>` : ''}</div></li>`).join('')}</ol></div>
        </div>
      </div>`;

    const act = async (body, btn) => { busy(btn, true); try { await P.api(`/complaints/${c.id}/action`, { method: 'POST', body }); closeModal(); toast((ACTION[body.action === 'accept' ? 'acknowledged' : body.action === 'reach' ? 'at_site' : body.action === 'travel' ? 'travelling' : body.action === 'resume' ? 'resumed' : body.action] || 'Updated') + ' · ' + c.ref); P.route(); } catch (err) { toast(err.message, 'err'); busy(btn, false); } };
    const form = (title, inner, submit, onSubmit) => {
      openModal(`<h2>${title}</h2><p class="p-muted">${esc(c.ref)} · ${esc(c.customer)}</p><form id="aForm" class="p-form">${inner}<button class="p-btn p-btn-primary" type="submit">${submit}</button></form>`);
      $('#aForm').addEventListener('submit', (ev) => { ev.preventDefault(); onSubmit(Object.fromEntries(new FormData(ev.target)), ev.target.querySelector('[type=submit]'), ev.target); });
    };
    const note = (req, ph = '') => `<label class="p-block">Note${req ? '*' : ''}<textarea name="note" rows="3" ${req ? 'required' : ''} placeholder="${esc(ph)}"></textarea></label>`;
    const handlers = {
      assign: () => {
        const openBy = (id) => LIST_CACHE.filter((x) => x.engineerId === id && OPEN.includes(x.status)).length;
        form(c.engineerId ? 'Reassign engineer' : 'Assign engineer', `
          <label class="p-block">Primary engineer*<select name="engineerId" required><option value="">Choose…</option>${m.engineers.map((e) => `<option value="${e.id}" ${e.id === c.engineerId ? 'selected' : ''}>${esc(e.name)}${e.role === 'admin' ? ' (admin)' : ''} — ${esc(AVAIL[e.availability]?.[0] || '')} · ${openBy(e.id)} open</option>`).join('')}</select></label>
          <div class="p-block"><small>Support engineers</small><div class="c-checks">${m.engineers.map((e) => `<label class="p-check"><input type="checkbox" name="s_${e.id}" ${(c.supportIds || []).includes(e.id) ? 'checked' : ''}> ${esc(e.name)}</label>`).join('')}</div></div>
          <label class="p-block">Planned visit<input type="datetime-local" name="plannedAt" value="${toLocal(c.plannedAt)}"></label>${note(false)}`, 'Assign', (d, b) => act({ action: 'assign', engineerId: d.engineerId, supportIds: Object.keys(d).filter((k) => k.startsWith('s_')).map((k) => k.slice(2)), plannedAt: fromLocal(d.plannedAt), note: d.note }, b));
        if (!LIST_CACHE.length) P.api('/complaints').then((r) => { LIST_CACHE = r.complaints; }).catch(() => {});
      },
      accept: () => form('Acknowledge complaint', `<label class="p-block">When will you visit?<input type="datetime-local" name="plannedAt" value="${toLocal(c.plannedAt)}"></label>${note(false, 'e.g. Spoke to customer, will carry spare camera')}`, 'Acknowledge', (d, b) => act({ action: 'accept', plannedAt: fromLocal(d.plannedAt), note: d.note }, b)),
      travel: () => form('On the way to site', note(false), 'Start travel', (d, b) => act({ action: 'travel', note: d.note }, b)),
      reach: () => form('Reached site', `${note(false, 'Optional')}<label class="p-check"><input type="checkbox" name="geo" checked> Record my current position</label>`, 'Check in at site', (d, b) => {
        const go = (pos) => act({ action: 'reach', note: d.note, lat: pos?.coords.latitude, lng: pos?.coords.longitude }, b);
        if (d.geo && navigator.geolocation) { busy(b, true); navigator.geolocation.getCurrentPosition(go, () => go(null), { timeout: 8000, maximumAge: 60000 }); } else go(null);
      }),
      hold: () => {
        form(st === 'on_hold' ? 'Change pending reason' : 'Put on hold — why is it pending?', `
          <label class="p-block">Reason*<select name="reason" required><option value="">Choose…</option>${Object.entries(m.holdReasons).map(([k, v]) => `<option value="${k}" ${k === c.holdReason ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}</select></label>
          <label class="p-block">Next action is with*<select name="party" required>${Object.entries(PARTY).map(([k, v]) => `<option value="${k}" ${k === c.party ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
          <label class="p-block">What exactly is pending?*<textarea name="note" rows="3" required placeholder="e.g. 2 MP bullet camera to be issued by Stores; indent raised"></textarea></label>
          <label class="p-block">Next action<input name="nextAction" placeholder="e.g. Stores to issue the camera"></label>
          <label class="p-block">Follow-up on<input type="datetime-local" name="followUpAt" value="${toLocal(c.followUpAt)}"></label>
          <p class="p-hint">${m.pauseOnCustomer ? 'While pending with the <b>customer</b>, the TAT clock is paused.' : ''}</p>`, 'Save', (d, b) => act({ action: 'hold', reason: d.reason, party: d.party, note: d.note, nextAction: d.nextAction, followUpAt: fromLocal(d.followUpAt) }, b));
        const f = $('#aForm'); f.reason.addEventListener('change', () => { const p = m.holdReasons[f.reason.value]?.party; if (p) f.party.value = p; });
      },
      resume: () => form('Resume work', note(false, 'e.g. Spare received from Stores'), 'Resume', (d, b) => act({ action: 'resume', note: d.note }, b)),
      restore: () => form('Service restored (temporary)', `<label class="p-block">What was done to restore*<textarea name="actionTaken" rows="3" required></textarea></label><label class="p-block">Permanent fix still pending<input name="pendingWork" placeholder="e.g. replace faulty PoE switch"></label><label class="p-block">Follow-up on<input type="datetime-local" name="followUpAt"></label>${note(false)}`, 'Mark restored', (d, b) => act({ action: 'restore', actionTaken: d.actionTaken, pendingWork: d.pendingWork, followUpAt: fromLocal(d.followUpAt), note: d.note }, b)),
      resolve: () => form('Resolve — rectification report', `
          <label class="p-block">Root cause<textarea name="rootCause" rows="2" placeholder="e.g. Water ingress in junction box">${esc(c.rootCause || '')}</textarea></label>
          <label class="p-block">Action taken / what was rectified*<textarea name="actionTaken" rows="3" required>${esc(c.actionTaken || '')}</textarea></label>
          <label class="p-block">Parts used / replaced<input name="partsUsed" value="${esc(c.partsUsed || '')}" placeholder="e.g. 1 × RJ45 connector, 1 × 12V adapter"></label>
          <div class="p-form-row"><label>Tested by*<input name="testedBy" required value="${esc(c.testedBy || me().name)}"></label><label>Test result<input name="testResult" value="Working normally" ></label></div>
          <label class="p-block">Anything still open?<input name="pendingWork" value="${esc(c.pendingWork || '')}"></label>${note(false)}`, 'Mark resolved', (d, b) => act({ action: 'resolve', ...d }, b)),
      close: () => form(can.client ? 'Confirm the complaint is fixed' : 'Close complaint', `${can.client ? '' : `<label class="p-block">Confirmed by (customer)<input name="customerConfirmedBy" value="${esc(c.contactName || '')}"></label>`}
          <div class="p-block"><small>Customer rating</small><div class="c-stars">${[5, 4, 3, 2, 1].map((n) => `<input type="radio" name="rating" value="${n}" id="r${n}"><label for="r${n}" title="${n}">★</label>`).join('')}</div></div>
          <label class="p-block">Customer feedback<textarea name="feedback" rows="2"></textarea></label>`, 'Close complaint', (d, b) => act({ action: 'close', ...d }, b)),
      reopen: () => form('Reopen complaint', note(true, can.client ? 'What is still not working?' : 'Why is it being reopened?'), 'Reopen', (d, b) => act({ action: 'reopen', note: d.note }, b)),
      cancel: () => form('Cancel complaint', note(true, 'e.g. Duplicate of CMP-26-0012 / registered by mistake'), 'Cancel complaint', (d, b) => act({ action: 'cancel', note: d.note }, b)),
      escalate: () => form('Escalate', `<label class="p-block">Level<select name="level">${[1, 2, 3].map((l) => `<option value="${l}" ${l === Math.min(3, lvl + 1) ? 'selected' : ''}>${ESC_LEVEL[l]}</option>`).join('')}</select></label><label class="p-block">Escalated to (name)<input name="to" placeholder="${l2Names.length ? 'Level 2: ' + esc(l2Names.join(', ')) : ''}"></label>${l2Names.length ? `<p class="p-hint">At Level 2 or 3, this client's Level 2 engineer${l2Names.length > 1 ? 's' : ''} (<b>${esc(l2Names.join(', '))}</b>) join${l2Names.length > 1 ? '' : 's'} the complaint and get an email.</p>` : ''}${note(true, 'What is blocking and what is needed')}`, 'Escalate', (d, b) => act({ action: 'escalate', ...d }, b)),
      priority: () => form('Change priority', `<label class="p-block">Priority<select name="priority">${opt(m.priorities, c.priority, (p) => m.priorityLabels[p])}</select></label>${note(false, 'Reason')}`, 'Save', (d, b) => act({ action: 'priority', ...d }, b)),
      edit: () => complaintForm({}, c),
      delete: () => {
        openModal(`<h2>Delete ${esc(c.ref)}?</h2><p class="p-muted">This permanently removes the complaint, its history and photos from all reports. To keep the record, use <b>Cancel</b> instead.</p><label class="p-block">Type <b>${esc(c.ref)}</b> to confirm<input id="delC" autocomplete="off"></label><button class="p-btn p-btn-danger" id="doDelC" disabled>Delete permanently</button>`);
        $('#delC').addEventListener('input', (e) => { $('#doDelC').disabled = e.target.value.trim() !== c.ref; });
        $('#doDelC').addEventListener('click', async () => { try { await P.api('/complaints/' + c.id, { method: 'DELETE', body: {} }); closeModal(); toast(c.ref + ' deleted'); location.hash = '#/complaints'; } catch (err) { toast(err.message, 'err'); } });
      },
    };
    $$('[data-act]').forEach((b) => b.addEventListener('click', () => handlers[b.dataset.act]()));
    $('#nForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(ev.target));
      const body = { action: 'note', note: d.note };
      if ('followUpAt' in d && d.followUpAt !== toLocal(c.followUpAt)) body.followUpAt = fromLocal(d.followUpAt);
      if ('plannedAt' in d && d.plannedAt !== toLocal(c.plannedAt)) body.plannedAt = fromLocal(d.plannedAt);
      if ('nextAction' in d && d.nextAction !== (c.nextAction || '')) body.nextAction = d.nextAction;
      if (!body.note && !('followUpAt' in body) && !('plannedAt' in body) && !('nextAction' in body)) { toast('Write a note first.', 'err'); return; }
      await act(body, ev.target.querySelector('[type=submit]'));
    });
    $('#phFile')?.addEventListener('change', async (ev) => {
      const files = [...ev.target.files]; if (!files.length) return;
      let ok = 0;
      for (const f of files) {
        try {
          const blob = await shrink(f);
          const r = await fetch(`/api/complaints/${c.id}/photos?stage=${encodeURIComponent($('#phStage').value)}&caption=${encodeURIComponent($('#phCap').value)}`, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': blob.type }, body: blob });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || 'Upload failed');
          ok++;
        } catch (err) { toast(`${f.name}: ${err.message}`, 'err'); }
      }
      if (ok) { toast(`${ok} photo${ok > 1 ? 's' : ''} added`); P.route(); }
    });
    $$('[data-delph]').forEach((b) => b.addEventListener('click', async (ev) => {
      ev.preventDefault();
      if (!confirm('Remove this photo?')) return;
      try { await P.api(`/complaints/${c.id}/photos/${b.dataset.delph}`, { method: 'DELETE', body: {} }); toast('Photo removed'); P.route(); } catch (err) { toast(err.message, 'err'); }
    }));
  }
  // resize phone photos to max 1600 px JPEG so uploads stay small on mobile data
  function shrink(file) {
    return new Promise((resolve) => {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { resolve(file); return; }
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => {
        const k = Math.min(1, 1600 / Math.max(img.width, img.height));
        if (k === 1 && file.size < 1.5e6) { URL.revokeObjectURL(url); resolve(file); return; }
        const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url);
        cv.toBlob((b) => resolve(b || file), 'image/jpeg', 0.85);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  /* ---------------- dashboard ---------------- */
  async function viewDashboard() {
    P.setTitle(isClient() ? 'Overview' : 'Service dashboard');
    const [m, { complaints: all }] = await Promise.all([meta(true), P.api('/complaints')]);
    const open = all.filter((c) => OPEN.includes(c.status));
    const days = 30; const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - days + 1);
    const trend = Array.from({ length: days }, (_, i) => ({ d: new Date(start.getTime() + i * 864e5), reg: 0, res: 0 }));
    const idx = (iso) => Math.floor((ms(iso) - start.getTime()) / 864e5);
    for (const c of all) { const i = idx(c.reportedAt); if (i >= 0 && i < days) trend[i].reg++; if (c.resolvedAt) { const j = idx(c.resolvedAt); if (j >= 0 && j < days) trend[j].res++; } }
    const done = all.filter((c) => c.status !== 'cancelled');
    const comp = STAGES.map(([k, l]) => { let met = 0, miss = 0; for (const c of done) { const s = stage(c, k); if (s.state === 'met') met++; else if (s.state === 'missed' || s.state === 'overdue') miss++; } return { l, met, miss }; });
    const byParty = Object.fromEntries(Object.keys(PARTY).map((k) => [k, open.filter((c) => c.party === k).length]));
    const byCat = {}; for (const c of all) byCat[c.category] = (byCat[c.category] || 0) + 1;
    const escal = open.filter((c) => escLevel(c) > 0).sort((a, b) => escLevel(b) - escLevel(a));
    const fol = open.filter((c) => overdueFollow(c) || overdueVisit(c));
    const ratings = all.filter((c) => c.rating); const avgR = ratings.length ? (ratings.reduce((a, c) => a + c.rating, 0) / ratings.length).toFixed(1) : '—';
    const resolvedT = all.filter((c) => c.resolvedAt).map((c) => stage(c, 'resolve').elapsed);
    const mttr = resolvedT.length ? dur(resolvedT.reduce((a, b) => a + b, 0) / resolvedT.length) : '—';
    const tatOk = comp[3].met + comp[3].miss ? Math.round((comp[3].met / (comp[3].met + comp[3].miss)) * 100) + '%' : '—';
    P.view.innerHTML = `
      <div class="p-kpis">${[['Open complaints', open.length, '#1A9BD7'], ['Unassigned', open.filter((c) => c.status === 'new').length, '#4F46E5'], ['Pending (on hold)', open.filter((c) => c.status === 'on_hold').length, '#FF9F0A'], ['TAT overdue', open.filter((c) => stagesOf(c).some((s) => s.state === 'overdue')).length, '#E3342F'], ['Resolution TAT met', tatOk, '#22B45A'], ['Avg. resolution / rating', `${mttr} · ${avgR}★`, '#8E5CF5']].map(([l, v, col], i) => `<div class="p-kpi" style="--kc:${col};--i:${i}"><small>${l}</small><b class="${String(v).length > 8 ? 'sm' : ''}">${esc(v)}</b><i></i></div>`).join('')}</div>
      ${escal.length ? `<div class="p-card p-due"><h3>${icon('p-clock')} Escalated (${escal.length})</h3>${escal.slice(0, 8).map((c) => `<a href="#/complaint/${c.id}" class="p-due-row"><b>${esc(c.ref)}</b><span>${esc(c.customer)} · ${esc(c.title)}</span>${escBadge(c)}<em>${tatChip(c)}</em></a>`).join('')}</div>` : ''}
      ${fol.length ? `<div class="p-card p-due"><h3>${icon('p-clock')} Follow-ups &amp; planned visits overdue (${fol.length})</h3>${fol.slice(0, 8).map((c) => `<a href="#/complaint/${c.id}" class="p-due-row"><b>${esc(c.ref)}</b><span>${esc(c.customer)} · ${esc(c.nextAction || whyPending(c))}</span>${sBadge(c.status)}<em>${overdueVisit(c) ? 'Visit ' + esc(fmtDate(c.plannedAt)) : esc(fmtDate(c.followUpAt))}</em></a>`).join('')}</div>` : ''}
      <div class="p-grid">
        <div class="p-card"><h3>Open complaints — pending with</h3><div class="p-chart sm"><canvas id="kParty"></canvas></div></div>
        <div class="p-card"><h3>Last 30 days <small>registered vs resolved</small></h3><div class="p-chart sm"><canvas id="kTrend"></canvas></div></div>
        <div class="p-card"><h3>TAT compliance by stage</h3><div class="p-chart sm"><canvas id="kTat"></canvas></div></div>
        <div class="p-card"><h3>Complaints by system</h3><div class="p-chart sm"><canvas id="kCat"></canvas></div></div>
      </div>
      ${m.engineers.length && !isField() ? `<div class="p-card"><div class="p-card-head"><h3>Engineers today</h3><a class="p-btn sm" href="#/reports?r=workload">Workload report</a></div>
        <div class="c-eng-grid">${m.engineers.map((e) => { const mine = open.filter((c) => c.engineerId === e.id); return `<div class="c-eng"><span class="p-avatar">${esc(initials(e.name))}</span><div><b>${esc(e.name)}</b><small><span class="c-dot" style="--bc:${AVAIL[e.availability]?.[1]}"></span>${esc(AVAIL[e.availability]?.[0] || '')}</small></div><div class="c-eng-n"><b>${mine.length}</b><small>open</small></div><div class="c-eng-n"><b class="${mine.filter((c) => stagesOf(c).some((s) => s.state === 'overdue')).length ? 'p-warn' : ''}">${mine.filter((c) => stagesOf(c).some((s) => s.state === 'overdue')).length}</b><small>overdue</small></div></div>`; }).join('')}</div></div>` : ''}`;
    if (!window.Chart) return;
    P.chartDefaults();
    const pk = Object.keys(PARTY);
    P.charts.push(new Chart($('#kParty'), { type: 'doughnut', data: { labels: pk.map((k) => PARTY[k].label), datasets: [{ data: pk.map((k) => byParty[k]), backgroundColor: pk.map((k) => PARTY[k].color), borderWidth: 0 }] }, options: { cutout: '62%', maintainAspectRatio: false, plugins: { legend: { position: 'right' } } } }));
    P.charts.push(new Chart($('#kTrend'), { type: 'line', data: { labels: trend.map((t) => t.d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })), datasets: [
      { label: 'Registered', data: trend.map((t) => t.reg), borderColor: '#1A9BD7', backgroundColor: 'rgba(26,155,215,.15)', fill: true, tension: .35, pointRadius: 0 },
      { label: 'Resolved', data: trend.map((t) => t.res), borderColor: '#22B45A', backgroundColor: 'rgba(34,180,90,.12)', fill: true, tension: .35, pointRadius: 0 }] },
      options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } }, x: { ticks: { maxTicksLimit: 8 } } } } }));
    P.charts.push(new Chart($('#kTat'), { type: 'bar', data: { labels: comp.map((x) => x.l), datasets: [{ label: 'Met', data: comp.map((x) => x.met), backgroundColor: '#22B45A', borderRadius: 6 }, { label: 'Missed / overdue', data: comp.map((x) => x.miss), backgroundColor: '#E3342F', borderRadius: 6 }] }, options: { maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 } } } } }));
    const ck = Object.keys(byCat).sort((a, b) => byCat[b] - byCat[a]).slice(0, 10);
    P.charts.push(new Chart($('#kCat'), { type: 'bar', data: { labels: ck, datasets: [{ data: ck.map((k) => byCat[k]), backgroundColor: '#3436A8', borderRadius: 6 }] }, options: { indexAxis: 'y', maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true, ticks: { precision: 0 } } } } }));
  }

  /* ---------------- MIS reports ---------------- */
  const REPORTS = [
    ['pending', 'Daily pending register', 'Which complaints are open, who has the next action, why are they pending, and when is follow-up due?'],
    ['customer', 'Customer service report', 'What failed at each site, when did Motamax attend, what was rectified, who tested it, and what remains open?'],
    ['tat', 'TAT & escalation', 'Which response, attendance, restoration or resolution commitments were missed, and by how much?'],
    ['waiting', 'Waiting-time report', 'How much time did complaints spend with engineers, Stores, OEMs and customer teams?'],
    ['repeat', 'Repeat-fault report', 'Which asset, location, model or service repeatedly fails after repair?'],
    ['workload', 'Engineer workload', 'Who is available, who has overdue visits, and which tickets are blocked by another team?'],
  ];
  async function viewReports() {
    P.setTitle('MIS reports');
    const [m, { complaints: all }] = await Promise.all([meta(true), P.api('/complaints')]);
    const params = new URLSearchParams(location.hash.split('?')[1] || '');
    const reports = isClient() ? REPORTS.filter((x) => ['pending', 'customer', 'tat', 'repeat'].includes(x[0])) : REPORTS;
    const r = reports.find((x) => x[0] === params.get('r')) || reports[0];
    const today = new Date(); const first = new Date(today.getFullYear(), today.getMonth(), 1);
    const dstr = (d) => new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const from = params.get('from') || dstr(first); const to = params.get('to') || dstr(today);
    const customers = [...new Set(all.map((c) => c.customer))].sort();
    P.view.innerHTML = `
      <div class="c-rtabs no-print">${reports.map(([k, l]) => `<a href="#/reports?r=${k}&from=${from}&to=${to}" class="${k === r[0] ? 'on' : ''}">${l}</a>`).join('')}</div>
      <div class="p-card c-report">
        <div class="c-rhead"><div><h2>${esc(r[1])}</h2><p class="p-muted">${esc(r[2])}</p><p class="c-print-only">Motamax India Pvt. Ltd. · generated ${esc(fmtDate(new Date().toISOString()))} by ${esc(me().name)}</p></div>
          <div class="c-rbtns no-print"><button class="p-btn" id="rCsv">${icon('p-download')}<span>CSV / Excel</span></button><button class="p-btn" id="rPrint">Print / PDF</button></div></div>
        <div class="p-filters c-filters no-print">
          ${r[0] === 'pending' ? '<span class="p-muted">As of now · all open complaints</span>' : `<label>From<input type="date" id="rFrom" value="${from}"></label><label>To<input type="date" id="rTo" value="${to}"></label>`}
          ${customers.length > 1 ? `<select id="rCust"><option value="">All customers</option>${opt(customers, params.get('cust') || '')}</select>` : ''}
          ${isField() ? '' : `<select id="rEng"><option value="">All engineers</option>${m.engineers.map((e) => `<option value="${e.id}" ${params.get('eng') === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select>`}
          <select id="rCat"><option value="">All systems</option>${opt(m.categories, params.get('cat') || '')}</select>
        </div>
        <p class="c-print-only">${r[0] === 'pending' ? 'As of now' : `Period ${esc(from)} to ${esc(to)}`}${params.get('cust') ? ' · ' + esc(params.get('cust')) : ''}</p>
        <div id="rBody"></div>
      </div>`;
    const go = () => {
      const q = new URLSearchParams({ r: r[0], from: $('#rFrom')?.value || from, to: $('#rTo')?.value || to });
      for (const [k, s] of [['cust', '#rCust'], ['eng', '#rEng'], ['cat', '#rCat']]) if ($(s)?.value) q.set(k, $(s).value);
      location.hash = '#/reports?' + q;
    };
    ['#rFrom', '#rTo', '#rCust', '#rEng', '#rCat'].forEach((s) => $(s)?.addEventListener('change', go));
    const t0 = new Date(from + 'T00:00:00').getTime(); const t1 = new Date(to + 'T23:59:59').getTime();
    const cust = params.get('cust'); const eng = params.get('eng'); const cat = params.get('cat');
    const base = all.filter((c) => (!cust || c.customer === cust) && (!eng || c.engineerId === eng || (c.supportIds || []).includes(eng)) && (!cat || c.category === cat));
    const inPeriod = base.filter((c) => ms(c.reportedAt) >= t0 && ms(c.reportedAt) <= t1);
    const out = REPORT_FN[r[0]]({ m, all, base, inPeriod, t0, t1, eng, from, to });
    $('#rBody').innerHTML = `${out.summary ? `<div class="c-sum">${out.summary.map(([l, v, col]) => `<div style="--kc:${col || 'var(--c1)'}"><small>${esc(l)}</small><b>${esc(v)}</b></div>`).join('')}</div>` : ''}
      ${out.html || ''}
      <div class="p-table-wrap"><table class="p-table c-rtable"><thead><tr>${out.head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>
      ${out.rows.length ? out.rows.map((row, i) => `<tr class="${out.cls?.[i] || ''}">${row.map((v, j) => `<td>${out.link && j === 0 && out.ids?.[i] ? `<a href="#/complaint/${out.ids[i]}">${esc(v)}</a>` : out.raw?.[j] ? v : esc(v)}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${out.head.length}" class="p-muted">Nothing to report for this selection.</td></tr>`}
      </tbody></table></div>`;
    $('#rCsv').addEventListener('click', () => csvDownload('motamax-' + r[0], out.head, out.rows.map((row) => row.map((v) => String(v).replace(/<[^>]+>/g, '')))));
    $('#rPrint').addEventListener('click', () => window.print());
  }
  const fmtD = (iso) => (iso ? fmtDate(iso) : '—');
  const REPORT_FN = {
    pending({ base }) {
      const open = base.filter((c) => OPEN.includes(c.status) || c.status === 'resolved')
        .sort((a, b) => (a.party || '').localeCompare(b.party || '') || a.priority.localeCompare(b.priority) || a.reportedAt.localeCompare(b.reportedAt));
      const cnt = (fn) => open.filter(fn).length;
      return {
        summary: [['Open', open.length, '#1A9BD7'], ...Object.entries(PARTY).map(([k, v]) => [`With ${v.label}`, cnt((c) => c.party === k), v.color]), ['Follow-up overdue', cnt((c) => overdueFollow(c) || overdueVisit(c)), '#E3342F']],
        head: ['Ref', 'Reported', 'Age', 'Customer / site', 'System / asset', 'Fault', 'Priority', 'Status', 'Pending with', 'Why pending', 'Next action', 'Follow-up due', 'TAT', 'Escalation'],
        link: true, ids: open.map((c) => c.id), cls: open.map((c) => (overdueFollow(c) || overdueVisit(c) ? 'c-late' : '')),
        rows: open.map((c) => { const s = currentStage(c); return [c.ref, fmtD(c.reportedAt), dur(Date.now() - ms(c.reportedAt)), [c.customer, c.site].filter(Boolean).join(' · '), [c.category, c.assetName].filter(Boolean).join(' · '), c.title, c.priority, ST[c.status].label,
          `${PARTY[c.party]?.label || ''}${c.party === 'engineer' && c.engineerName ? ' — ' + c.engineerName : ''}`, whyPending(c), c.nextAction || '', c.followUpAt ? fmtD(c.followUpAt) + (overdueFollow(c) ? ' (overdue)' : '') : overdueVisit(c) ? 'Visit ' + fmtD(c.plannedAt) + ' (missed)' : '—',
          s ? `${s.label}: ${s.state === 'overdue' ? 'over by ' + dur(-s.remaining) : dur(s.remaining) + ' left'}` : c.status === 'resolved' ? 'Resolved' : '', escLevel(c) ? 'L' + escLevel(c) : '']; }),
      };
    },
    customer({ inPeriod }) {
      const list = [...inPeriod].sort((a, b) => a.customer.localeCompare(b.customer) || (a.site || '').localeCompare(b.site || '') || a.reportedAt.localeCompare(b.reportedAt));
      const sites = new Set(list.map((c) => c.customer + '|' + (c.site || '')));
      return {
        summary: [['Complaints', list.length], ['Customers / sites', `${new Set(list.map((c) => c.customer)).size} / ${sites.size}`], ['Attended', list.filter((c) => c.attendedAt).length, '#14B8A6'], ['Rectified', list.filter((c) => c.resolvedAt).length, '#22B45A'], ['Still open', list.filter((c) => OPEN.includes(c.status)).length, '#FF9F0A']],
        head: ['Ref', 'Customer', 'Site', 'System / asset', 'What failed', 'Reported', 'Attended', 'Engineer(s)', 'Root cause', 'What was rectified', 'Parts used', 'Tested by / result', 'Status', 'What remains open'],
        link: true, ids: list.map((c) => c.id),
        rows: list.map((c) => [c.ref, c.customer, c.site || '', [c.category, c.assetName, c.assetSerial && 'S/N ' + c.assetSerial].filter(Boolean).join(' · '), c.title + (c.description ? ' — ' + c.description : ''), fmtD(c.reportedAt), fmtD(c.attendedAt),
          [c.engineerName, ...(c.supportNames || [])].filter(Boolean).join(', '), c.rootCause || '', c.actionTaken || '', c.partsUsed || '', [c.testedBy, c.testResult].filter(Boolean).join(' — '), ST[c.status].label,
          OPEN.includes(c.status) ? whyPending(c) : c.pendingWork || (c.status === 'resolved' ? 'Customer confirmation' : 'Nothing')]),
      };
    },
    tat({ inPeriod }) {
      const list = inPeriod.filter((c) => c.status !== 'cancelled').sort((a, b) => a.reportedAt.localeCompare(b.reportedAt));
      const per = STAGES.map(([k, l]) => { let met = 0, miss = 0, by = 0; for (const c of list) { const s = stage(c, k); if (s.state === 'met') met++; if (s.state === 'missed') { miss++; by += s.missedBy; } if (s.state === 'overdue') { miss++; by += -s.remaining; } } return [l, met, miss, by]; });
      const cell = (s) => (s.state === 'met' ? `✔ ${hrs(s.elapsed)} h` : s.state === 'missed' ? `✖ missed by ${dur(s.missedBy)}` : s.state === 'overdue' ? `✖ over by ${dur(-s.remaining)} (open)` : s.state === 'na' ? '—' : `${dur(s.remaining)} left`);
      const rowsFor = list.filter((c) => stagesOf(c).some((s) => ['missed', 'overdue'].includes(s.state)) || escLevel(c));
      return {
        summary: per.map(([l, met, miss, by]) => [`${l} met`, met + miss ? `${Math.round((met / (met + miss)) * 100)}% (${miss} missed${miss ? ', avg ' + dur(by / miss) : ''})` : '—', miss ? '#E3342F' : '#22B45A']),
        html: `<p class="p-hint" style="margin:6px 0 12px">Showing the ${rowsFor.length} of ${list.length} complaints in the period that missed a commitment or were escalated. Targets come from <a href="#/csettings">SLA settings</a>.</p>`,
        head: ['Ref', 'Customer', 'Priority', 'Engineer', ...STAGES.map((s) => `${s[1]} (target)`), 'Escalation', 'Escalation notes'],
        link: true, ids: rowsFor.map((c) => c.id),
        rows: rowsFor.map((c) => [c.ref, c.customer, c.priority, c.engineerName || '—', ...STAGES.map(([k]) => { const s = stage(c, k); return `${cell(s)} [${s.slaH} h]`; }), escLevel(c) ? ESC_LEVEL[escLevel(c)] : '', (c.escalations || []).map((e) => `L${e.level} ${e.byName}: ${e.note}`).join(' | ')]),
      };
    },
    waiting({ inPeriod }) {
      const list = [...inPeriod].sort((a, b) => a.reportedAt.localeCompare(b.reportedAt));
      const tot = { coordinator: 0, engineer: 0, stores: 0, oem: 0, customer: 0 }; const n = { ...tot };
      const rows = list.map((c) => { const w = waiting(c); for (const k in tot) { tot[k] += w[k] || 0; if (w[k]) n[k]++; } return [c.ref, c.customer, c.title, ST[c.status].label, ...Object.keys(tot).map((k) => hrs(w[k])), hrs(Object.values(w).reduce((a, b) => a + b, 0)), (c.segments || []).filter((s) => s.holdReason).map((s) => holdLabel(s.holdReason)).join('; ')]; });
      const all = Object.values(tot).reduce((a, b) => a + b, 0) || 1;
      return {
        summary: Object.entries(tot).map(([k, v]) => [`${PARTY[k].label}: total h (avg)`, `${hrs(v)} (${n[k] ? hrs(v / n[k]) : 0})`, PARTY[k].color]),
        html: `<div class="c-wait big">${Object.entries(tot).map(([k, v]) => `<div><span style="--bc:${PARTY[k].color}">${PARTY[k].label}</span><div class="c-wbar"><i style="width:${Math.round((v / all) * 100)}%;background:${PARTY[k].color}"></i></div><b>${Math.round((v / all) * 100)}%</b></div>`).join('')}</div>`,
        head: ['Ref', 'Customer', 'Fault', 'Status', 'Service desk (h)', 'Engineer (h)', 'Stores (h)', 'OEM (h)', 'Customer (h)', 'Total (h)', 'Pending reasons'],
        link: true, ids: list.map((c) => c.id), rows,
      };
    },
    repeat({ all, base, t0, t1, m }) {
      // group by asset (serial when known, else customer + site + asset name) and count failures in the period
      const key = (c) => (c.assetSerial ? 'S:' + c.assetSerial.trim().toLowerCase() : 'A:' + [c.customer, c.site, c.assetName || c.category].map((x) => String(x || '').trim().toLowerCase()).join('|'));
      const groups = {};
      for (const c of base) { if (c.status === 'cancelled') continue; (groups[key(c)] = groups[key(c)] || []).push(c); }
      const rows = []; const ids = [];
      for (const g of Object.values(groups)) {
        const inP = g.filter((c) => ms(c.reportedAt) >= t0 && ms(c.reportedAt) <= t1);
        const repeats = g.filter((c) => c.repeatOf || c.reopenCount);
        if (g.length < 2 && !repeats.length) continue;
        if (!inP.length) continue;
        g.sort((a, b) => a.reportedAt.localeCompare(b.reportedAt));
        const gaps = []; for (let i = 1; i < g.length; i++) { const prev = g[i - 1].resolvedAt || g[i - 1].reportedAt; gaps.push(Math.max(0, ms(g[i].reportedAt) - ms(prev))); }
        const c0 = g[g.length - 1];
        rows.push([c0.assetName || c0.category, c0.customer, c0.site || '', [c0.category, c0.assetModel].filter(Boolean).join(' · '), c0.assetSerial || '', g.length, g.reduce((a, c) => a + (c.reopenCount || 0), 0) + g.filter((c) => c.repeatOf).length,
          gaps.length ? dur(gaps.reduce((a, b) => a + b, 0) / gaps.length) : '—', g.map((c) => c.ref).join(', '), [...new Set(g.map((c) => c.rootCause).filter(Boolean))].join(' | ') || '—', c0.title]);
        ids.push(c0.id);
      }
      const order = rows.map((r, i) => i).sort((a, b) => rows[b][5] - rows[a][5]);
      const byModel = {}; for (const r of rows) { const k = r[3] || 'Unknown'; byModel[k] = (byModel[k] || 0) + r[5]; }
      return {
        summary: [['Assets failing again', rows.length, '#E3342F'], ['Repeat-flagged complaints', all.filter((c) => c.repeatOf).length, '#FF9F0A'], ['Reopened after repair', all.filter((c) => c.reopenCount).length, '#8E5CF5'], ['Repeat window', `${m.repeatDays} days`]],
        html: Object.keys(byModel).length ? `<p class="p-hint" style="margin:6px 0 12px">Most repeat-prone system / model: <b>${esc(Object.keys(byModel).sort((a, b) => byModel[b] - byModel[a])[0])}</b>. A complaint is flagged as a repeat when the same customer + asset (serial number, or site + asset name) fails again within ${m.repeatDays} days of a repair.</p>` : '',
        head: ['Asset', 'Customer', 'Site / location', 'System / model', 'Serial', 'Failures', 'Repeats after repair', 'Mean time between failures', 'Complaint refs', 'Root causes found', 'Latest fault'],
        rows: order.map((i) => rows[i]), ids: order.map((i) => ids[i]),
      };
    },
    workload({ m, all, t0, t1, eng }) {
      const list = m.engineers.filter((e) => !eng || e.id === eng);
      const rows = list.map((e) => {
        const mine = all.filter((c) => c.engineerId === e.id || (c.supportIds || []).includes(e.id));
        const open = mine.filter((c) => OPEN.includes(c.status));
        const blocked = open.filter((c) => c.status === 'on_hold' && c.party !== 'engineer');
        const by = {}; for (const c of blocked) by[PARTY[c.party]?.label] = (by[PARTY[c.party]?.label] || 0) + 1;
        const overdueV = open.filter((c) => overdueVisit(c) || stage(c, 'attend').state === 'overdue');
        const res = mine.filter((c) => c.resolvedAt && ms(c.resolvedAt) >= t0 && ms(c.resolvedAt) <= t1);
        const met = res.filter((c) => stage(c, 'resolve').state === 'met').length;
        const visits = mine.flatMap((c) => c.visits || []).filter((v) => v.engineerId === e.id && ms(v.arrivedAt) >= t0 && ms(v.arrivedAt) <= t1);
        const onSite = mine.flatMap((c) => (c.visits || []).filter((v) => v.engineerId === e.id && !v.leftAt).map(() => c.ref));
        return [e.name, `${AVAIL[e.availability]?.[0] || ''}${e.availabilityNote ? ' — ' + e.availabilityNote : ''}`, open.length, open.filter((c) => c.status === 'assigned').length, onSite.join(', ') || '—', overdueV.length ? `${overdueV.length}: ${overdueV.map((c) => c.ref).join(', ')}` : '0',
          blocked.length ? `${blocked.length} (${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', ')}): ${blocked.map((c) => c.ref).join(', ')}` : '0', visits.length, res.length,
          res.length ? Math.round((met / res.length) * 100) + '%' : '—', res.length ? dur(res.reduce((a, c) => a + stage(c, 'resolve').elapsed, 0) / res.length) : '—'];
      });
      const totOpen = rows.reduce((a, r) => a + r[2], 0);
      return {
        summary: [['Engineers', list.length], ['Available now', list.filter((e) => e.availability === 'available').length, '#22B45A'], ['Open tickets assigned', totOpen, '#1A9BD7'], ['Overdue visits', rows.reduce((a, r) => a + parseInt(r[5], 10), 0), '#E3342F'], ['Blocked by another team', rows.reduce((a, r) => a + parseInt(r[6], 10), 0), '#FF9F0A'], ['Unassigned (desk)', all.filter((c) => c.status === 'new').length, '#4F46E5']],
        head: ['Engineer', 'Availability', 'Open', 'Not acknowledged', 'On site now', 'Overdue visits', 'Blocked by another team', 'Visits in period', 'Resolved in period', 'Resolution TAT met', 'Avg. resolution time'],
        rows,
      };
    },
  };

  /* ---------------- SLA / settings ---------------- */
  async function viewSettings() {
    P.setTitle('Complaint settings');
    const [m, mail] = await Promise.all([meta(true), P.api('/complaints/mail')]);
    const st = m.notify || {};
    const L = { response: 'Response (acknowledge)', attend: 'Attendance (reach site)', restore: 'Restoration', resolve: 'Resolution' };
    const ev = st.mailEvents || { registered: true, assigned: true, escalated: true, resolved: true, closed: true };
    const typeRow = (t = { id: '', name: '', category: m.categories[0], priority: 'P3', common: false }) => `<tr data-id="${esc(t.id)}"><td><input name="tname" value="${esc(t.name)}" placeholder="e.g. Camera not working"></td>
      <td><select name="tcat">${opt(m.categories.includes(t.category) ? m.categories : [...m.categories, t.category], t.category)}</select></td>
      <td><select name="tpri">${opt(m.priorities, t.priority, (p) => m.priorityLabels[p])}</select></td>
      <td style="text-align:center"><input type="checkbox" name="tcommon" ${t.common ? 'checked' : ''}></td><td><button type="button" class="c-x" data-deltype title="Remove">×</button></td></tr>`;
    P.view.innerHTML = `
      <div class="c-rtabs"><a href="#cs-types" class="on">Complaint types</a><a href="#cs-mail">Email notifications</a><a href="#cs-tat">TAT / SLA</a></div>
      <form id="sForm" class="p-form">
      <div class="p-card" id="cs-types" style="max-width:1000px"><div class="p-card-head"><h3>Complaint types <small>shown to clients when they register a complaint — ticked ones appear at the top as the most common</small></h3><span class="p-badge" id="tCommonN" style="--bc:#1A9BD7"></span></div>
        <div class="p-table-wrap"><table class="p-table"><thead><tr><th>Complaint type</th><th>System / category</th><th>Default priority (TAT)</th><th>Most common</th><th></th></tr></thead><tbody id="tRows">${m.types.map(typeRow).join('')}</tbody></table></div>
        <button type="button" class="p-btn sm" id="addType" style="margin-top:10px">${icon('p-plus')}<span>Add type</span></button>
      </div>
      <div class="p-card" id="cs-mail" style="max-width:1000px"><h3>Email notifications <small>sent automatically to each person individually</small></h3>
        <div class="c-checks">${[['registered', 'Complaint registered'], ['assigned', 'Engineer assigned'], ['escalated', 'Escalated (to Level 2 engineers)'], ['resolved', 'Complaint resolved'], ['closed', 'Complaint closed']].map(([k, l]) => `<label class="p-check"><input type="checkbox" name="ev_${k}" ${ev[k] !== false ? 'checked' : ''}> ${l}</label>`).join('')}</div>
        <div class="c-checks" style="margin-top:8px"><label class="p-check"><input type="checkbox" name="mailClient" ${st.mailClient !== false ? 'checked' : ''}> Email the client (login email, CC emails and the complaint's contact email)</label>
          <label class="p-check"><input type="checkbox" name="mailEngineer" ${st.mailEngineer !== false ? 'checked' : ''}> Email the assigned engineer</label></div>
        <label class="p-block">Service desk copy <small>(optional, comma separated — gets a short copy of every event)</small><input name="mailDesk" value="${esc(st.mailDesk || '')}" placeholder="e.g. service@motamaxindia.com"></label>
      </div>
      <div class="p-card" id="cs-tat" style="max-width:1000px"><h3>TAT / SLA targets <small>hours from the time the customer reported the fault</small></h3>
        <div class="p-table-wrap"><table class="p-table"><thead><tr><th>Priority</th>${Object.values(L).map((l) => `<th>${l}</th>`).join('')}</tr></thead><tbody>
        ${m.priorities.map((p) => `<tr><td>${pBadge(p)} ${esc(m.priorityLabels[p].split('·')[1] || '')}</td>${Object.keys(L).map((k) => `<td><input type="number" step="0.25" min="0.25" name="${p}.${k}" value="${m.sla[p][k]}" style="width:90px"></td>`).join('')}</tr>`).join('')}
        </tbody></table></div>
        <div class="p-form-row"><label>Repeat-fault window (days)<input type="number" name="repeatDays" min="7" max="365" value="${m.repeatDays}"></label>
          <label class="p-check" style="align-self:end"><input type="checkbox" name="pauseOnCustomer" ${m.pauseOnCustomer ? 'checked' : ''}> Pause the TAT clock while pending with the customer</label></div>
        <label class="p-block">Systems / categories (one per line)<textarea name="categories" rows="6">${esc(m.categories.join('\n'))}</textarea></label>
        <p class="p-hint">Escalation is automatic: a stage that runs past its target escalates to <b>L1</b>; 50 % past target to <b>L2</b>; 100 % past target to <b>L3</b>.</p>
      </div>
      <div class="c-sticky-save"><button class="p-btn p-btn-primary" type="submit">Save settings</button></div>
      </form>
      <div class="p-card" style="max-width:1000px"><h3>Complaint mailbox <small>${mail.configured ? '<span class="p-badge" style="--bc:#22B45A">Ready</span>' : '<span class="p-badge" style="--bc:#FF9F0A">Enter the mailbox password to start sending</span>'}</small></h3>
        <p class="p-muted">Complaint emails and password-reset links are sent from this GoDaddy mailbox. A copy is saved in its Sent folder. If it is not set up, the enquiry mailbox (Mail settings) is used instead.</p>
        <form id="mForm" class="p-form">
          <div class="p-form-row three"><label>Mailbox (username)<input name="user" value="${esc(mail.smtp.user)}"></label><label>From name<input name="fromName" value="${esc(mail.smtp.fromName)}"></label>
            <label>Password ${mail.smtp.hasPassword ? '<small>(saved — leave empty to keep)</small>' : ''}<input name="pass" type="password" autocomplete="new-password"></label></div>
          <div class="p-form-row three"><label>Outgoing SMTP server<input name="host" value="${esc(mail.smtp.host)}"></label><label>SMTP port<input name="port" type="number" value="${mail.smtp.port}"></label>
            <label class="p-check" style="align-self:end"><input type="checkbox" name="secure" ${mail.smtp.secure ? 'checked' : ''}> SSL (port 465)</label></div>
          <div class="p-form-row three"><label>Incoming IMAP server<input name="ihost" value="${esc(mail.imap.host)}"></label><label>IMAP port<input name="iport" type="number" value="${mail.imap.port}"></label>
            <label class="p-check" style="align-self:end"><input type="checkbox" name="ienabled" ${mail.imap.enabled ? 'checked' : ''}> Save a copy in Sent</label></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="p-btn p-btn-primary" type="submit">Save mailbox</button><input id="mTo" type="email" placeholder="Send test to…" value="${esc(me().email || '')}" style="max-width:260px"><button class="p-btn" type="button" id="mTest">Send test email</button></div>
        </form>
      </div>`;
    const countCommon = () => { $('#tCommonN').textContent = `${$$('#tRows [name=tcommon]:checked').length} most common · ${$$('#tRows tr').length} types`; };
    const bindRows = () => { $$('[data-deltype]').forEach((b) => { b.onclick = () => { b.closest('tr').remove(); countCommon(); }; }); $$('#tRows [name=tcommon]').forEach((x) => { x.onchange = countCommon; }); countCommon(); };
    bindRows();
    $('#addType').addEventListener('click', () => { $('#tRows').insertAdjacentHTML('beforeend', typeRow()); bindRows(); $('#tRows tr:last-child input').focus(); });
    $$('.c-rtabs a').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); $(a.getAttribute('href')).scrollIntoView({ behavior: 'smooth' }); }));
    $('#sForm').addEventListener('submit', async (ev2) => {
      ev2.preventDefault();
      const f = ev2.target; const sla = {};
      for (const p of m.priorities) { sla[p] = {}; for (const k of Object.keys(L)) sla[p][k] = Number(f[`${p}.${k}`].value); }
      const types = $$('#tRows tr').map((tr) => ({ id: tr.dataset.id, name: $('[name=tname]', tr).value.trim(), category: $('[name=tcat]', tr).value, priority: $('[name=tpri]', tr).value, common: $('[name=tcommon]', tr).checked })).filter((t) => t.name);
      const body = { sla, repeatDays: Number(f.repeatDays.value), pauseOnCustomer: f.pauseOnCustomer.checked, categories: f.categories.value.split('\n').map((x) => x.trim()).filter(Boolean),
        types, mailEvents: Object.fromEntries(['registered', 'assigned', 'escalated', 'resolved', 'closed'].map((k) => [k, f['ev_' + k].checked])), mailClient: f.mailClient.checked, mailEngineer: f.mailEngineer.checked, mailDesk: f.mailDesk.value };
      try { await P.api('/complaints/settings', { method: 'PUT', body }); await meta(true); toast('Settings saved'); P.route(); }
      catch (err) { toast(err.message, 'err'); }
    });
    const mailBody = (f) => ({ smtp: { user: f.user.value.trim(), fromName: f.fromName.value, fromEmail: f.user.value.trim(), host: f.host.value.trim(), port: Number(f.port.value), secure: f.secure.checked, ...(f.pass.value ? { pass: f.pass.value } : {}) },
      imap: { enabled: f.ienabled.checked, host: f.ihost.value.trim(), port: Number(f.iport.value), secure: true, sentFolder: 'Sent' } });
    $('#mForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await P.api('/complaints/mail', { method: 'PUT', body: mailBody(e.target) }); toast('Mailbox saved'); P.route(); } catch (err) { toast(err.message, 'err'); }
    });
    $('#mTest').addEventListener('click', async (e) => {
      busy(e.target, true);
      try {
        const r = await P.api('/complaints/mail/test', { method: 'POST', body: { to: $('#mTo').value } });
        toast(r.sentTo ? `Test email sent to ${r.sentTo}${r.savedToSent ? ' · copy saved in Sent' : r.imapError ? ' · Sent copy failed: ' + r.imapError : ''}` : 'Connection OK');
      } catch (err) { toast(err.message, 'err'); }
      busy(e.target, false);
    });
  }

  /* ---------------- nav counts ---------------- */
  async function counts() {
    try {
      const { complaints } = await P.api('/complaints');
      await meta();
      const mine = isEng() ? complaints.filter((c) => (c.engineerId === me().id || (c.supportIds || []).includes(me().id)) && OPEN.includes(c.status)) : complaints.filter((c) => OPEN.includes(c.status));
      return { open: mine.length, attention: mine.filter((c) => c.status === 'new' || escLevel(c) > 0 || (isEng() && c.status === 'assigned')).length };
    } catch { return {}; }
  }

  window.MMXC = {
    route(name, arg) {
      if (name === 'complaints') return viewList();
      if (name === 'complaint') return viewDetail(arg);
      if (name === 'cdash') return viewDashboard();
      if (name === 'reports') return viewReports();
      if (name === 'csettings') return isAdmin() ? viewSettings() : (location.hash = '#/complaints');
      return null;
    },
    newComplaint: (prefill) => complaintForm(prefill || {}),
    counts,
  };
})();
