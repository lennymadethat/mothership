// Gate Credits — a native desk view (route 'gate-credits'), the
// Credits settings page for the gate's paid lanes (Rev 36 design;
// Lenny's scope extension, Nov 15, 2026: every planned page into the
// Mothership). Per paid API credit: monthly $ limit, alert point,
// stop-or-warn. A lane whose numbers are UNSET cannot cut over —
// the Anthropic API row gates customer Carl's lane, the OpenAI API
// row the embeddings fallback lane.
//
// The numbers are Lenny's: this view seeds nothing and changes
// nothing on its own. A save posts only when he taps Save on a row,
// applies IMMEDIATELY (credits are settings, not ladder orders —
// there is no activation step), and is written to the gate's
// tamper-evident chain with the full before/after kept gate-side.
// Data: /api/gate/credits + POST /api/gate/credits/<id>/save (owner
// auth) -> bridge relay -> the gate's credits doors.
// No auto-refresh here by design: a poll would clobber numbers
// half-typed into a row. Refresh is the button, and every save
// re-reads the page's data.
import { api, esc, toast } from '../app.js';

export function destroy() {}

const money = (v) => (v == null ? 'UNSET' : `$${Number(v).toLocaleString('en-US')}`);
const when = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
};

export function render(el) {
  el.innerHTML = `
    <div class="row"><div class="grow section-title" style="margin:0">Credits</div>
      <button class="btn ghost small" id="gcRefresh">↻</button></div>
    <p class="sub">The paid lanes' settings. A lane with UNSET numbers <strong>cannot cut over</strong> —
      the Anthropic API row is customer Carl's lane; the OpenAI API row is the embeddings fallback lane.
      Salad's numbers are the ones already set (Nov 11, 2026).</p>
    <p class="sub"><strong>Saving applies immediately</strong> — there is no activation step for Credits —
      and every save is written to the gate's tamper-evident log with its before/after. Nothing on this page
      changes until you tap Save on a row.</p>
    <div id="gcRows"><div class="skeleton"></div></div>
    <div class="section-title">Recent credit edits</div>
    <div class="card" id="gcEdits"><div class="skeleton"></div></div>`;

  const numOrNull = (s) => {
    const v = String(s).trim();
    if (v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };

  const paint = (d) => {
    el.querySelector('#gcRows').innerHTML = (d.credits || []).map((c) => `
      <div class="card" style="margin-bottom:12px">
        <div class="row"><div class="grow"><h3>${esc(c.credit_id)}</h3>
          <div class="sub">${esc(c.note || '')}</div></div>
          ${c.monthly_cap_usd == null
            ? '<span class="chip" style="color:var(--amber);border-color:var(--amber);font-weight:700">UNSET — lane cannot cut over</span>'
            : `<span class="chip green">cap ${money(c.monthly_cap_usd)}/mo</span>`}
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px">
          <label class="small muted" style="display:flex;flex-direction:column;gap:4px">Monthly cap $
            <input type="number" min="0" step="1" inputmode="decimal" data-f="cap" value="${c.monthly_cap_usd ?? ''}" placeholder="UNSET" style="width:130px"></label>
          <label class="small muted" style="display:flex;flex-direction:column;gap:4px">Alert at $
            <input type="number" min="0" step="1" inputmode="decimal" data-f="alert" value="${c.alert_usd ?? ''}" placeholder="UNSET" style="width:130px"></label>
          <label class="small muted" style="display:flex;flex-direction:column;gap:4px">At the cap
            <select data-f="mode" style="width:130px">
              <option value="" ${c.mode == null ? 'selected' : ''}>— unset —</option>
              <option value="stop" ${c.mode === 'stop' ? 'selected' : ''}>stop</option>
              <option value="warn" ${c.mode === 'warn' ? 'selected' : ''}>warn</option>
            </select></label>
          <label class="small muted" style="display:flex;flex-direction:column;gap:4px;flex:1;min-width:180px">Note
            <input type="text" data-f="note" value="${esc(c.note || '')}" maxlength="500"></label>
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn small" data-save="${esc(c.credit_id)}">Save ${esc(c.credit_id)}</button>
          <span class="small muted" data-msg="${esc(c.credit_id)}"></span>
        </div>
      </div>`).join('');

    el.querySelectorAll('[data-save]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.save;
        const card = btn.closest('.card');
        const msg = card.querySelector(`[data-msg="${CSS.escape(id)}"]`);
        const cap = numOrNull(card.querySelector('[data-f="cap"]').value);
        const alert = numOrNull(card.querySelector('[data-f="alert"]').value);
        if (Number.isNaN(cap) || Number.isNaN(alert)) { msg.textContent = 'Numbers only — or leave a field empty for UNSET.'; return; }
        const body = {
          monthly_cap_usd: cap,
          alert_usd: alert,
          mode: card.querySelector('[data-f="mode"]').value || null,
          note: card.querySelector('[data-f="note"]').value,
        };
        btn.disabled = true;
        msg.textContent = 'Saving…';
        try {
          const r = await api(`/api/gate/credits/${encodeURIComponent(id)}/save`, { method: 'POST', body: JSON.stringify(body) });
          if (r && r.saved === 'applied') {
            toast(`Credits saved for ${id} — applied immediately (log #${r.chain_seq ?? '?'})`);
            draw();
          } else {
            msg.textContent = (r && r.errors ? r.errors.map((e) => e.detail).join(' · ') : (r && r.error) || 'Save refused.');
            btn.disabled = false;
          }
        } catch (e) {
          msg.textContent = e.message;
          btn.disabled = false;
        }
      };
    });

    const edits = d.recent_edits || [];
    el.querySelector('#gcEdits').innerHTML = edits.length
      ? `<table class="data"><tr><th>When</th><th>Credit</th><th>Result</th><th>What</th><th>Log seq</th></tr>${edits.map((e) => `
        <tr><td>${when(e.ts)}</td><td>${esc(e.credit_id)}</td>
        <td>${e.result === 'ok' ? '<span style="color:var(--green)">saved</span>' : '<span style="color:var(--amber);font-weight:600">rejected</span>'}</td>
        <td class="small">${(e.summary || []).map(esc).join('<br>') || '—'}</td><td>${e.chain_seq ?? '—'}</td></tr>`).join('')}</table>`
      : '<p class="muted small" style="margin:0">No credit edits recorded yet.</p>';
  };

  let drawing = false;
  const draw = async () => {
    if (drawing) return;
    drawing = true;
    try {
      const d = await api('/api/gate/credits');
      if (!el.isConnected) return;
      if (d && d.error) throw new Error(d.error);
      paint(d);
    } catch (e) {
      if (el.isConnected) toast(e.message, 'err');
    } finally { drawing = false; }
  };

  el.querySelector('#gcRefresh').onclick = draw;
  draw();
}
