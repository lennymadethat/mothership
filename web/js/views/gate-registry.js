// Gate Registry — a native desk view (route 'gate-registry'), the
// gate's caller registry inside the Mothership shell (Nov 15, 2026:
// Lenny ruled the gate's human surfaces live in the desk as native
// views — the worker's /registry browser view is retired; the JSON
// data door behind it is unchanged and stays the source).
// Data: the desk's /api/gate/registry door (owner auth) -> hub Worker
// -> MachineRelay DO (role 'laddoor') -> bridge ladder door -> the
// gate's /registry readout. Read-only. A caller with no ladder is
// flagged — its mapping is not yet researched or ruled, and nothing
// is invented for it here.
import { api, esc, nav, toast } from '../app.js';

let _poll = null;
let showDebris = false; // revoked test/build rows, hidden by default
let lastData = null;

// Revoked build/test debris (selftests, cap-trip proofs, whitelist checks)
// is verification history, not callers Lenny manages - hidden by default
// behind the toggle in the header. Display only: the rows stay in the gate.
const DEBRIS_NAME = /(selftest|self-test|cap-trip|whitelist)/i;
const isDebris = (c) => !!c && c.status === 'revoked' &&
  (DEBRIS_NAME.test(c.caller || '') || /verification|cap-trip/i.test(c.note || ''));
export function destroy() { if (_poll) { clearInterval(_poll); _poll = null; } }

const POLL_MS = 60_000;
const when = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
};

const HEAD = '<table class="data"><tr><th>Caller</th><th>Key status</th><th>Class</th><th>Ladder</th><th>Output home</th><th>Owner pin</th><th>Whitelist</th><th>Walk-up paid</th></tr>';
const row = (c) => `
  <tr${!c.ladder ? ' style="background:rgba(255,180,84,.05)"' : ''}><td><strong>${esc(c.caller)}</strong></td>
  <td>${esc(c.status)}</td><td>${esc(c.class || '—')}</td>
  <td>${c.ladder ? esc(c.ladder) : '<span style="color:var(--amber);font-weight:700">NOT MARRIED TO A LADDER</span>'}</td>
  <td>${esc(c.output_home || '—')}</td><td>${c.pin_pool ? `pinned → ${esc(c.pin_pool)}` : '—'}</td>
  <td>${c.pool_whitelist ? esc(c.pool_whitelist) : '—'}</td><td>${c.walkup_paid ? 'yes' : 'no'}</td></tr>`;

export function render(el) {
  el.innerHTML = `
    <div class="row"><div class="grow section-title" style="margin:0">Gate Registry</div>
      <button class="btn ghost small" id="grRefresh">↻</button></div>
    <p class="sub">Every caller registered with the gate, and the ladder it is married to.
      Live state is on the <a href="#/gate-dashboard" id="grDashboardLink">Gate Dashboard</a>;
      ladders are edited in Ladder Control.</p>
    <label class="small muted" style="display:block;margin:2px 0 0"><input type="checkbox" id="grShowDebris"> Show revoked test/build rows <span id="grDebrisCount"></span></label>
    <div class="small muted" id="grMeta">Loading…</div>
    <div id="grStrip" style="display:flex;gap:10px;flex-wrap:wrap;margin:14px 0 4px"></div>
    <div class="section-title">Callers not married to a ladder</div>
    <div class="card" id="grUnmarried"><div class="skeleton"></div></div>
    <div class="section-title">Every registered caller</div>
    <div class="card" id="grCallers"><div class="skeleton"></div></div>`;

  const stat = (b, s) => `<div class="card" style="flex:1;min-width:130px"><h3 style="font-size:22px">${b}</h3><div class="sub">${s}</div></div>`;

  const paint = (d) => {
    lastData = d;
    const all = d.callers || [];
    const debris = all.filter(isDebris);
    const callers = showDebris ? all : all.filter((c) => !isDebris(c));
    const unmarried = callers.filter((c) => !c.ladder);
    const unkeyed = callers.filter((c) => c.status === 'unkeyed').length;
    el.querySelector('#grMeta').textContent =
      `Chain head seq ${d.chain_head ? d.chain_head.seq : '—'} · generated ${when(d.now)} · refreshes every 60s` +
      (!showDebris && debris.length ? ` · ${debris.length} revoked test/build rows hidden` : '');
    const dc = el.querySelector('#grDebrisCount');
    if (dc) dc.textContent = debris.length ? `(${debris.length} ${showDebris ? 'shown' : 'hidden'})` : '';
    el.querySelector('#grStrip').innerHTML =
      stat(callers.length, 'registered callers') +
      stat(callers.length - unmarried.length, 'married to a ladder') +
      stat(unmarried.length, 'not married — flagged below') +
      stat(unkeyed, 'unkeyed (pre-migration)');
    el.querySelector('#grUnmarried').innerHTML = unmarried.length
      ? HEAD + unmarried.map(row).join('') + '</table>'
      : '<p class="muted small" style="margin:0">None. Every registered caller is married to a ladder.</p>';
    el.querySelector('#grCallers').innerHTML = HEAD + callers.map(row).join('') + '</table>';
  };

  let drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    try {
      const d = await api('/api/gate/registry');
      if (!el.isConnected) return;
      if (d && d.error) throw new Error(d.error);
      paint(d);
    } catch (e) {
      if (el.isConnected) toast(e.message, 'err');
    } finally { drawing = false; }
  };

  el.querySelector('#grRefresh').onclick = draw;
  el.querySelector('#grShowDebris').addEventListener('change', (ev) => {
    showDebris = ev.target.checked;
    if (lastData) paint(lastData);
  });
  el.querySelector('#grDashboardLink').addEventListener('click', (ev) => { ev.preventDefault(); nav('gate-dashboard'); });
  draw();
  _poll = setInterval(() => { if (!document.hidden) draw(); }, POLL_MS);
}
