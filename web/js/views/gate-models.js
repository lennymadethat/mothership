// Super Table — a native desk view (route 'gate-models'), the gate's
// own model registry inside the Mothership shell (Rev 36 design;
// Lenny's scope extension, Nov 15, 2026). Read-only.
//
// HONESTY RULE for this page: it shows ONLY what the gate actually
// holds, and labels the gaps instead of filling them. The gate's
// registry is the picker registry — the models that can occupy a
// ladder step — and it is much thinner than the Rev 36 draft
// MODEL-TABLE: no prices, no lifecycle, no context windows, no dated
// evidence, and only the step-capable subset of the draft's rows.
// Nothing here is invented; the gaps panel below says exactly what
// is missing and where the fuller draft data lives.
import { api, esc, toast } from '../app.js';

let _poll = null;
export function destroy() { if (_poll) { clearInterval(_poll); _poll = null; } }

const POLL_MS = 60_000;

export function render(el) {
  el.innerHTML = `
    <div class="row"><div class="grow section-title" style="margin:0">Super Table</div>
      <button class="btn ghost small" id="gmRefresh">↻</button></div>
    <p class="sub">Every model the gate itself holds — the registry its ladder pickers choose from.
      Read-only, straight from the gate.</p>
    <div class="card" style="border-color:var(--amber)">
      <h3 style="color:var(--amber)">What the gate does NOT hold — labelled, not filled</h3>
      <div class="sub" style="margin-top:6px;line-height:1.55">
        <strong>Prices:</strong> the gate stores no prices at all — no input / output / cache numbers on any row below.
        The Rev 36 draft model table carries prices as sourced prose (vendor pages, checked Nov 2026); they live in the
        design record, not in the gate, so they are not shown here as gate data.<br>
        <strong>Coverage:</strong> the gate holds only the models that can occupy a ladder step (its picker registry).
        The draft table lists <strong>94 rows</strong>; the rest are draft-only — bench and catalogue rows, including
        dead and pool-less entries that can never hold a step — and are not in the gate.<br>
        <strong>Lifecycle &amp; evidence:</strong> the draft carries lifecycle, context windows and dated sources per row.
        The gate keeps only one evidence label per model — <em>verified</em>, <em>config-only</em>, <em>unproven</em> or
        <em>operating-unmetered</em> — shown in the Status column.
      </div>
    </div>
    <div class="small muted" id="gmMeta" style="margin-top:12px">Loading…</div>
    <div class="card" id="gmTable" style="margin-top:8px"><div class="skeleton"></div></div>`;

  const paint = (d) => {
    const models = [...(d.models || [])].sort((a, b) => (a.kind + a.id).localeCompare(b.kind + b.id));
    el.querySelector('#gmMeta').textContent = `${d.count} models in the gate's registry · refreshes every 60s`;
    const chip = (s) => s === 'verified' ? '<span class="chip green">verified</span>'
      : s === 'config-only' ? '<span class="chip">config-only</span>'
      : `<span class="chip" style="color:var(--amber);border-color:var(--amber)">${esc(s)}</span>`;
    el.querySelector('#gmTable').innerHTML = `
      <table class="data"><tr><th>Model</th><th>Kind</th><th>Pool</th><th>Provider</th><th>Status</th><th>Vision</th></tr>
      ${models.map((m) => `
        <tr><td><strong>${esc(m.id)}</strong><br><span class="small muted mono">${esc(m.model)}</span></td>
        <td>${esc(m.kind)}</td>
        <td>${esc(m.pool_name || m.pool)}<br><span class="small muted">${esc(m.pool)}</span></td>
        <td>${esc(m.provider)}</td><td>${chip(m.status)}</td><td>${m.vision ? 'yes' : '—'}</td></tr>`).join('')}
      </table>`;
  };

  let drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    try {
      const d = await api('/api/gate/models');
      if (!el.isConnected) return;
      if (d && d.error) throw new Error(d.error);
      paint(d);
    } catch (e) {
      if (el.isConnected) toast(e.message, 'err');
    } finally { drawing = false; }
  };

  el.querySelector('#gmRefresh').onclick = draw;
  draw();
  _poll = setInterval(() => { if (!document.hidden) draw(); }, POLL_MS);
}
