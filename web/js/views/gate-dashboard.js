// Gate Dashboard — a native desk view (route 'gate-dashboard'), the
// gate's read-only control view inside the Mothership shell (Nov 15,
// 2026: Lenny ruled the gate's human surfaces live in the desk as
// native views — the worker's own /dashboard page is retired, and the
// standalone-page pattern was rejected: the bottom bar stays, back
// works, it looks like the mothership).
// Data: the desk's /api/gate/dashboard door (owner auth) -> hub Worker
// -> MachineRelay DO (role 'laddoor') -> bridge ladder door -> the
// gate's /registry readout — the exact JSON the worker's retired
// /dashboard page rendered. Read-only but for ONE owner action: the
// Option B unlatch on a latched pool (Lenny's ruling, Nov 13, 2026) —
// the gate re-checks the vendor's usage meter and its verdict is
// final; ladder editing is the Ladder Control view.
import { api, esc, nav, toast } from '../app.js';

let _poll = null;
export function destroy() { if (_poll) { clearInterval(_poll); _poll = null; } }

const POLL_MS = 30_000;
const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const when = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
};

export function render(el) {
  el.innerHTML = `
    <div class="row"><div class="grow section-title" style="margin:0">Gate Dashboard</div>
      <button class="btn ghost small" id="gdRefresh">↻</button></div>
    <p class="sub">Live gate data — pool state, what gets stuck, the counted-call log.
      A latched pool carries its Option B unlatch here: one tap re-checks the vendor's usage meter, and the gate's verdict stands.
      Ladders are edited in Ladder Control; every caller is listed in the
      <a href="#/gate-registry" id="gdRegistryLink">Gate Registry</a>; paid-lane numbers are set on the
      <a href="#/gate-credits" id="gdCreditsLink">Credits page</a>; every model the gate holds is on the
      <a href="#/gate-models" id="gdModelsLink">Super Table</a>.</p>
    <div class="small muted" id="gdMeta">Loading…</div>
    <div id="gdStrip" style="display:flex;gap:10px;flex-wrap:wrap;margin:14px 0 4px"></div>
    <div class="section-title">What gets stuck</div>
    <div class="card" id="gdAlarms"><div class="skeleton"></div></div>
    <div class="section-title">Callers — every registered caller and its ladder</div>
    <div class="card" id="gdCallers"><div class="skeleton"></div></div>
    <div class="section-title">Pools — metering law and state</div>
    <div class="card" id="gdPools"><div class="skeleton"></div></div>
    <div class="small" id="gdUnlatchVerdict" style="margin-top:8px"></div>
    <div class="section-title">Ladders — the orders in force</div>
    <div id="gdLadders"><div class="skeleton"></div></div>
    <div class="section-title">Credits page — paid lanes</div>
    <div class="card" id="gdCredits"><div class="skeleton"></div></div>
    <div class="section-title">Recent attempts — the tamper-evident log</div>
    <div class="card" id="gdAttempts"><div class="skeleton"></div></div>`;

  const stat = (b, s) => `<div class="card" style="flex:1;min-width:130px"><h3 style="font-size:22px">${b}</h3><div class="sub">${s}</div></div>`;

  const paint = (d) => {
    const stuck = d.stuck || { latched: [], breaker_open: [], unkeyed_callers: 0, uncalibrated_pools: 0, unset_credits: [] };
    el.querySelector('#gdMeta').textContent =
      `Chain head seq ${d.chain_head ? d.chain_head.seq : '—'} · generated ${when(d.now)} · refreshes every 30s`;
    el.querySelector('#gdStrip').innerHTML =
      stat(stuck.latched.length, 'pools latched dry') +
      stat(stuck.breaker_open.length, 'breakers open') +
      stat(stuck.unkeyed_callers, 'callers unkeyed (pre-migration)') +
      stat(stuck.uncalibrated_pools, 'pools uncalibrated') +
      stat((d.alarms_recent || []).length, 'recent alarms');

    const alarmRows = (d.alarms_recent || []).map((a) => `
      <tr><td>${when(a.ts)}</td><td><span style="color:var(--amber);font-weight:600">${esc(a.kind)}</span></td>
      <td>${esc(a.pool || '—')}</td><td>${esc(a.caller || '—')}</td><td class="small muted">${esc(a.detail || '')}</td></tr>`).join('');
    el.querySelector('#gdAlarms').innerHTML =
      `<table class="data"><tr><th>When</th><th>Kind</th><th>Pool</th><th>Caller</th><th>Detail</th></tr>${
        alarmRows || '<tr><td colspan="5">Nothing stuck. No alarms recorded.</td></tr>'}</table>`;

    const callerRows = (d.callers || []).map((c) => `
      <tr><td><strong>${esc(c.caller)}</strong></td><td>${esc(c.status)}</td><td>${esc(c.class || '—')}</td>
      <td>${c.ladder ? esc(c.ladder) : '<span style="color:var(--amber);font-weight:600">not married</span>'}</td>
      <td>${esc(c.output_home || '—')}</td><td>${c.pin_pool ? `pinned → ${esc(c.pin_pool)}` : '—'}</td>
      <td>${c.pool_whitelist ? esc(c.pool_whitelist) : '—'}</td><td>${c.walkup_paid ? 'yes' : 'no'}</td></tr>`).join('');
    el.querySelector('#gdCallers').innerHTML =
      `<table class="data"><tr><th>Caller</th><th>Key status</th><th>Class</th><th>Ladder</th><th>Output home</th><th>Owner pin</th><th>Whitelist</th><th>Walk-up paid</th></tr>${callerRows}</table>`;

    const poolRows = (d.pools || []).map((p) => {
      const st = p.state || { latched: 0, breaker_until: 0 };
      const state = st.latched
        ? `<span style="color:var(--red);font-weight:600">LATCHED DRY</span><br><span class="small muted">${esc(st.latch_reason || '')} · ${when(st.latch_ts)}</span><br><button class="btn small" data-unlatch="${esc(p.pool_id)}" style="margin-top:6px">Unlatch — re-check vendor meter</button>`
        : (st.breaker_until > d.now ? '<span style="color:var(--amber);font-weight:600">breaker open</span>' : '<span style="color:var(--green)">open</span>');
      const warn = p.warning && p.warning.can_fire
        ? (p.warning.warning ? '<span style="color:var(--amber);font-weight:600">WARNING</span>' : 'armed')
        : '<span class="small muted">cannot fire — uncalibrated</span>';
      const ct = p.counted_total || {};
      return `<tr><td><strong>${esc(p.display || p.pool_id)}</strong><br><span class="small muted">${esc(p.pool_id)}</span></td>
        <td>${esc(p.kind)}</td><td>${state}</td><td>${esc(p.calibration)}</td>
        <td>${fmt(ct.tok_in)} in / ${fmt(ct.tok_out)} out</td>
        <td>${p.cap_tokens_per_day == null ? '<em>NULL (by design)</em>' : fmt(p.cap_tokens_per_day)}</td><td>${warn}</td></tr>`;
    }).join('');
    el.querySelector('#gdPools').innerHTML =
      `<table class="data"><tr><th>Pool</th><th>Kind</th><th>State</th><th>Calibration</th><th>Counted (all time)</th><th>Cap tokens/day</th><th>5% warning</th></tr>${poolRows}</table>`;

    el.querySelector('#gdLadders').innerHTML = Object.keys(d.ladders || {}).map((name) => {
      const lad = d.ladders[name];
      let tags = '';
      if (lad.climb_back_marked) tags += ' <span class="small muted">(climb-back marked)</span>';
      if (d.ladder_sources && d.ladder_sources[name] === 'edited') tags += ' <span class="small muted">(owner-edited)</span>';
      if (d.ladders_pending && d.ladders_pending[name]) tags += ' <span style="color:var(--amber);font-weight:600">saved edit NOT active</span>';
      const steps = (lad.steps || []).map((s) => `<li>${esc(s.pool)} <span class="small muted">${esc(s.model || '')}</span></li>`).join('');
      return `<div class="card" style="margin-bottom:10px"><h3>${esc(name)}${tags}</h3>
        <ol style="margin:6px 0 0;padding-left:20px;font-size:13.5px">${steps}
        <li class="small muted" style="list-style:none;margin-left:-16px">[blank slot × ${lad.blank_slots}]</li></ol></div>`;
    }).join('');

    const creditRows = (d.credits || []).map((c) => `
      <tr><td><strong>${esc(c.credit_id)}</strong></td>
      <td>${c.monthly_cap_usd == null ? '<span style="color:var(--amber);font-weight:600">UNSET — lane cannot cut over</span>' : '$' + fmt(c.monthly_cap_usd) + '/mo'}</td>
      <td>${c.alert_usd == null ? '—' : '$' + fmt(c.alert_usd)}</td><td>${esc(c.mode || '—')}</td>
      <td class="small muted">${esc(c.note || '')}</td></tr>`).join('');
    el.querySelector('#gdCredits').innerHTML =
      `<table class="data"><tr><th>Credit</th><th>Monthly cap</th><th>Alert</th><th>Mode</th><th>Note</th></tr>${creditRows}</table>`;

    const attemptRows = (d.attempts_recent || []).map((a) => `
      <tr><td>${a.seq}</td><td>${when(a.ts)}</td><td>${esc(a.caller)}</td><td>${esc(a.purpose)}</td>
      <td>${esc(a.pool || '—')}</td><td>${esc(a.outcome)}</td><td>${fmt(a.tok_in)} / ${fmt(a.tok_out)}</td></tr>`).join('');
    el.querySelector('#gdAttempts').innerHTML =
      `<table class="data"><tr><th>Seq</th><th>When</th><th>Caller</th><th>Purpose</th><th>Pool</th><th>Outcome</th><th>Tokens in / out</th></tr>${attemptRows}</table>`;
  };

  let drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    try {
      const d = await api('/api/gate/dashboard');
      if (!el.isConnected) return;
      if (d && d.error) throw new Error(d.error);
      paint(d);
    } catch (e) {
      if (el.isConnected) toast(e.message, 'err');
    } finally { drawing = false; }
  };

  // Option B unlatch (owner-only, behind the desk's owner auth like
  // every /api/gate/* route): the bridge takes a FRESH vendor-meter
  // reading and the gate judges it. Whatever the gate answers is
  // shown verbatim — a refusal is a verdict, not an error to hide.
  let unlatchBusy = false;
  const doUnlatch = async (pool, btn) => {
    if (unlatchBusy) return;
    unlatchBusy = true;
    const verdict = el.querySelector('#gdUnlatchVerdict');
    if (btn) btn.disabled = true;
    if (verdict) verdict.innerHTML = `Reading the vendor meter for <strong>${esc(pool)}</strong>…`;
    try {
      const r = await api(`/api/gate/pools/${encodeURIComponent(pool)}/unlatch`, { method: 'POST', body: '{}' });
      if (r && r.unlatched) {
        const m = r.meter || {};
        if (verdict) verdict.innerHTML = `<span style="color:var(--green);font-weight:600">Unlatched: ${esc(r.unlatched)}</span>
          <span class="muted">— vendor meter (${esc(m.source || '')}, group ${esc(m.group || '')}) read ${when(m.read_at)}:
          5h ${esc(m.pct_5h)}% used, weekly ${esc(m.pct_7d)}% used. Chain seq ${esc(r.chain_seq ?? '—')}.</span>`;
        toast(`Unlatched ${r.unlatched}`, 'ok');
      } else {
        const msg = (r && r.error) || 'unlatch refused (no verdict returned)';
        if (verdict) verdict.innerHTML = `<span style="color:var(--red);font-weight:600">${esc(msg)}</span>`;
        toast(msg, 'err');
      }
    } catch (e) {
      if (verdict) verdict.innerHTML = `<span style="color:var(--red);font-weight:600">${esc(e.message)}</span>`;
      toast(e.message, 'err');
    } finally {
      unlatchBusy = false;
      draw();
    }
  };
  el.querySelector('#gdPools').addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('[data-unlatch]') : null;
    if (btn) doUnlatch(btn.getAttribute('data-unlatch'), btn);
  });

  el.querySelector('#gdRefresh').onclick = draw;
  el.querySelector('#gdRegistryLink').addEventListener('click', (ev) => { ev.preventDefault(); nav('gate-registry'); });
  el.querySelector('#gdCreditsLink').addEventListener('click', (ev) => { ev.preventDefault(); nav('gate-credits'); });
  el.querySelector('#gdModelsLink').addEventListener('click', (ev) => { ev.preventDefault(); nav('gate-models'); });
  draw();
  _poll = setInterval(() => { if (!document.hidden) draw(); }, POLL_MS);
}
