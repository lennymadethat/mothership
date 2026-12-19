// Ladder Control — native Mothership desk view (Lenny's design, Nov 11,
// 2026; canonical CONTROL-APP.md). Until Nov 15 this was a standalone page
// at /ladder-control.html; Lenny rejected that pattern the day it shipped
// (it dropped the bottom bar, opened like a new tab, had no back), so the
// editor now renders as a routed desk view like every other screen: the
// bar stays, back works, it lives inside the desk shell.
//
// The view talks ONLY to the same-origin /api/* doors (the Mothership
// bridge relay). The gate's admin token never reaches the browser: the
// bridge injects it server-side. All enforcement (one model per pool per
// ladder, capability-filtered pickers, blank slots preserved) lives
// server-side in the gate — this view's checks are hints; every save is
// re-validated by the gate.
import { api, esc } from '../app.js';

export function destroy() {}

export function render(el) {
  el.innerHTML = `
    <div class="section-title">Ladder Control</div>
    <p class="sub">You control what is in each ladder. Drag models into slots, reorder, clear a step — then save. The gate enforces <strong>one model per pool per ladder</strong>, and each ladder's picker only offers models capable of that work.</p>
    <p class="sub">Native desk view — it talks only to the desk's own <span class="mono">/api</span> doors; the bridge holds the gate's key and injects it server-side, so it never reaches your browser.</p>

    <div class="lc-callout"><strong>Saving is not switching.</strong> <span id="lcRestartNote">A saved ladder does NOT change what the gate walks. It takes effect only when you activate it — activation is the restart step: the deliberate action that makes the new order live. Until then the gate keeps walking the active ladder.</span></div>

    <div class="lc-tabs" id="lcTabs"></div>
    <div class="lc-meta" id="lcMeta"></div>

    <div class="lc-cols">
      <div class="lc-panel"><h3>Slots — top step first</h3><div id="lcSlots"><div class="skeleton"></div></div>
        <div class="lc-row"><span>Blank slots: <b id="lcBlankN">1</b></span>
          <button class="btn ghost small" id="lcBlankMinus">− blank</button>
          <button class="btn ghost small" id="lcBlankPlus">+ blank</button>
          <small class="muted">at least one blank always stays — room to add a step later</small></div>
      </div>
      <div class="lc-panel"><h3>Picker — models capable of this work</h3><div id="lcPalette"><div class="skeleton"></div></div>
        <small class="muted">Drag a model onto a slot, or click a model then click a slot. A pool already on the ladder is greyed out — one model per pool. Every chip carries its catalogue evidence flag: <b>verified</b> = proven live · <b>operating-unmetered</b> = running, not metered by the gate · <b>unproven</b> / <b>config-only</b> = written down, not proven live.</small></div>
    </div>

    <div class="lc-row">
      <button class="btn" id="lcSave">Save edit</button>
      <button class="btn" id="lcActivate">Activate saved edit (the restart step)</button>
      <button class="btn ghost" id="lcDiscard">Discard saved edit</button>
      <button class="btn ghost" id="lcReset">Reset ladder to the ruled order</button>
    </div>
    <div class="lc-status" id="lcStatus"></div>

    <div class="section-title" style="margin-top:26px">Recent ladder edits — the audit trail</div>
    <p class="sub">Every save, activation, discard and reset is written into the gate's tamper-evident log. Refused attempts are logged too.</p>
    <div id="lcEdits"><div class="skeleton"></div></div>
    <div class="lc-row" style="margin-top:10px">
      <button class="btn ghost" id="lcVerify">Verify the gate log now</button>
      <small class="muted">The gate replays its tamper-evident chain from the first entry and reports whether every link still checks out.</small>
    </div>
    <div class="lc-status" id="lcVerifyVerdict"></div>

    <div class="section-title" style="margin-top:26px">Registry — who is married to a ladder</div>
    <p class="sub">Every registered caller and the ladder it is married to. Anything not married to a ladder is flagged.</p>
    <div id="lcRegistry"><div class="skeleton"></div></div>

    <p class="muted small" style="margin:22px 0 90px">Ladder Control · Mothership control app · the gate's own read-only window stays at the gate (/dashboard, /registry) — this screen is where the ladders are edited.</p>`;

  const $ = (id) => el.querySelector('#' + id);

  let data = null;         // GET /api/ladders payload
  let registry = null;     // GET /api/registry payload
  let current = 'text';    // selected ladder
  let work = null;         // working copy { steps: [modelId], blanks: n }
  let selectedChip = null; // model id chosen by click (drag alternative)
  let showDebris = false;  // revoked test/build registry rows, hidden by default

  function pickerEntry(ladder, modelId) {
    const list = (data.pickers && data.pickers[ladder]) || [];
    for (let i = 0; i < list.length; i++) if (list[i].id === modelId) return list[i];
    return null;
  }
  function modelLabel(ladder, modelId) {
    const e = pickerEntry(ladder, modelId);
    if (e) return { main: e.model, sub: e.pool_name + ' · ' + e.id };
    return { main: modelId, sub: '' };
  }
  function usedPools() {
    const pools = {};
    work.steps.forEach((mid) => {
      const e = pickerEntry(current, mid);
      if (e) pools[e.pool] = true;
    });
    return pools;
  }
  function setStatus(msg, kind) {
    const s = $('lcStatus');
    s.textContent = msg || '';
    s.className = 'lc-status' + (kind ? ' ' + kind : '');
  }

  function loadWorkFromEffective() {
    const lad = data.ladders[current];
    work = {
      steps: lad.steps.map((s) => s.model),
      blanks: lad.blank_slots,
    };
    selectedChip = null;
  }

  function renderTabs() {
    const names = data.editable.slice();
    // Struck ladders (in the data with no steps, not editable) get a note, not a tab.
    $('lcTabs').innerHTML = names.map((n) => {
      const pend = data.pending && data.pending[n] ? ' <span class="lc-pend">●</span>' : '';
      return '<button class="lc-tab' + (n === current ? ' on' : '') + '" data-ladder="' + esc(n) + '">' + esc(n) + pend + '</button>';
    }).join('');
    $('lcTabs').querySelectorAll('.lc-tab').forEach((b) => {
      b.addEventListener('click', () => {
        current = b.getAttribute('data-ladder');
        loadWorkFromEffective();
        renderAll();
      });
    });
  }

  function renderMeta() {
    const src = data.sources[current];
    const pend = data.pending && data.pending[current];
    const bits = [];
    bits.push('Source: ' + (src === 'edited' ? 'owner-edited' : 'the ruled Rev 36 order'));
    if (pend) bits.push('a saved edit is waiting — NOT active');
    if (data.ladders[current].climb_back_marked) bits.push('climb-back marked');
    $('lcMeta').innerHTML = esc(bits.join(' · ')) +
      '<span class="lc-badge ' + (src === 'edited' ? 'lc-b-edited' : 'lc-b-ruled') + '">' + esc(src) + '</span>' +
      (pend ? '<span class="lc-badge lc-b-pend">saved edit not active</span>' : '');
  }

  function renderSlots() {
    let html = '';
    work.steps.forEach((mid, i) => {
      const l = modelLabel(current, mid);
      html += '<div class="lc-slot" draggable="true" data-idx="' + i + '"><span class="lc-n">' + (i + 1) + '</span>' +
        '<span class="lc-mid"><b>' + esc(l.main) + '</b><small>' + esc(l.sub) + '</small></span>' +
        '<button data-clear="' + i + '" title="Clear this step to blank">✕</button></div>';
    });
    for (let b = 0; b < work.blanks; b++) {
      html += '<div class="lc-slot lc-blank"><span class="lc-n">·</span><span class="lc-mid">blank slot — drag a model here</span></div>';
    }
    $('lcSlots').innerHTML = html;
    $('lcBlankN').textContent = work.blanks;

    $('lcSlots').querySelectorAll('[data-clear]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        work.steps.splice(Number(btn.getAttribute('data-clear')), 1);
        work.blanks += 1;
        renderSlots(); renderPalette();
      });
    });
    $('lcSlots').querySelectorAll('.lc-slot').forEach((slot) => {
      slot.addEventListener('click', () => {
        if (!selectedChip) return;
        const idx = slot.getAttribute('data-idx');
        assignModel(selectedChip, idx === null ? work.steps.length : Number(idx));
      });
      slot.addEventListener('dragstart', (ev) => {
        const idx = slot.getAttribute('data-idx');
        if (idx === null) { ev.preventDefault(); return; }
        ev.dataTransfer.setData('text/slot', idx);
      });
      slot.addEventListener('dragover', (ev) => { ev.preventDefault(); slot.classList.add('lc-over'); });
      slot.addEventListener('dragleave', () => { slot.classList.remove('lc-over'); });
      slot.addEventListener('drop', (ev) => {
        ev.preventDefault(); slot.classList.remove('lc-over');
        const idx = slot.getAttribute('data-idx');
        const target = idx === null ? work.steps.length : Number(idx);
        const chip = ev.dataTransfer.getData('text/model');
        const from = ev.dataTransfer.getData('text/slot');
        if (chip) assignModel(chip, target);
        else if (from !== '') moveStep(Number(from), target);
      });
    });
  }

  function assignModel(modelId, idx) {
    const e = pickerEntry(current, modelId);
    if (!e) return;
    const pools = usedPools();
    const curEntry = idx < work.steps.length ? pickerEntry(current, work.steps[idx]) : null;
    if (pools[e.pool] && (!curEntry || curEntry.pool !== e.pool)) {
      setStatus('Pool "' + e.pool_name + '" is already on this ladder — one model per pool per ladder.', 'err');
      return;
    }
    if (idx >= work.steps.length) {
      work.steps.push(modelId);
      if (work.blanks > 1) work.blanks -= 1;
    } else {
      work.steps[idx] = modelId;
    }
    selectedChip = null;
    setStatus('');
    renderSlots(); renderPalette();
  }

  function moveStep(from, to) {
    if (from === to || from < 0 || from >= work.steps.length) return;
    const item = work.steps.splice(from, 1)[0];
    if (to > work.steps.length) to = work.steps.length;
    work.steps.splice(to, 0, item);
    renderSlots(); renderPalette();
  }

  // Each picker entry carries its catalogue evidence status (payload field
  // `status`, spread through by the gate's modelsForLadder). DESIGN.md: the
  // picker lists the full catalogue "including not-owned pools, flagged" —
  // this flag is that flag. The label renders the payload value verbatim;
  // an entry with no status gets no flag, never an invented one.
  const ST_CLASSES = { 'verified': 'lc-st-verified', 'operating-unmetered': 'lc-st-operating', 'unproven': 'lc-st-unproven', 'config-only': 'lc-st-config' };
  function statusFlag(m) {
    if (!m.status) return '';
    return '<span class="lc-badge ' + (ST_CLASSES[m.status] || 'lc-st-other') + '">' + esc(m.status) + '</span>';
  }

  function renderPalette() {
    const list = (data.pickers && data.pickers[current]) || [];
    const pools = usedPools();
    $('lcPalette').innerHTML = list.map((m) => {
      const onLadder = work.steps.indexOf(m.id) !== -1;
      const grey = pools[m.pool] && !onLadder;
      return '<span class="lc-chip' + (grey || onLadder ? ' used' : '') + (selectedChip === m.id ? ' sel' : '') +
        '" draggable="' + (grey || onLadder ? 'false' : 'true') + '" data-model="' + esc(m.id) + '"><b>' + esc(m.model) + '</b><small>' +
        esc(m.pool_name) + ' · ' + esc(m.id) + '</small>' + statusFlag(m) + '</span>';
    }).join('');
    $('lcPalette').querySelectorAll('.lc-chip').forEach((chip) => {
      chip.addEventListener('dragstart', (ev) => {
        ev.dataTransfer.setData('text/model', chip.getAttribute('data-model'));
      });
      chip.addEventListener('click', () => {
        const mid = chip.getAttribute('data-model');
        selectedChip = (selectedChip === mid) ? null : mid;
        renderPalette();
      });
    });
  }

  function renderEdits() {
    const rows = (data.recent_edits || []).map((e) => {
      const when = new Date(e.ts).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
      const sum = (e.summary || []).join('; ');
      return '<tr><td class="mono">' + esc(when) + '</td><td>' + esc(e.ladder) + '</td><td>' + esc(e.action) +
        '</td><td>' + esc(e.result) + '</td><td>' + esc(sum) + '</td><td class="mono">' + (e.chain_seq == null ? '—' : e.chain_seq) + '</td></tr>';
    }).join('');
    $('lcEdits').innerHTML = rows
      ? '<table class="lc-table"><tr><th>When</th><th>Ladder</th><th>Action</th><th>Result</th><th>What changed</th><th>Log seq</th></tr>' + rows + '</table>'
      : '<p class="sub">No ladder edits recorded yet.</p>';
  }

  // Revoked build/test debris (selftests, cap-trip proofs, whitelist checks)
  // is verification history, not callers Lenny manages - hidden by default
  // behind the toggle below. Display only: the rows stay in the gate.
  const DEBRIS_NAME = /(selftest|self-test|cap-trip|whitelist)/i;
  function isDebris(c) {
    if (!c || c.status !== 'revoked') return false;
    return DEBRIS_NAME.test(c.caller || '') || /verification|cap-trip/i.test(c.note || '');
  }

  function renderRegistry() {
    if (!registry || !registry.callers) { $('lcRegistry').innerHTML = '<p class="sub">Registry unavailable.</p>'; return; }
    const debris = registry.callers.filter(isDebris);
    const visible = showDebris ? registry.callers : registry.callers.filter((c) => !isDebris(c));
    const rows = visible.map((c) => {
      const married = c.ladder ? esc(c.ladder) : '<span class="lc-flag">NOT on a ladder</span>';
      return '<tr><td><b>' + esc(c.caller) + '</b></td><td>' + esc(c.status || '') + '</td><td>' + esc(c.class || '') +
        '</td><td>' + married + '</td><td>' + esc(c.note || '') + '</td></tr>';
    }).join('');
    const toggle = debris.length
      ? '<label class="small muted" style="display:block;margin:0 0 8px"><input type="checkbox" id="lcShowDebris"' +
        (showDebris ? ' checked' : '') + '> Show revoked test/build rows (' + debris.length + (showDebris ? ' shown' : ' hidden') + ')</label>'
      : '';
    $('lcRegistry').innerHTML = toggle + '<table class="lc-table"><tr><th>Caller</th><th>Key status</th><th>Class</th><th>Married to</th><th>Note</th></tr>' + rows + '</table>';
    const cb = $('lcShowDebris');
    if (cb) cb.addEventListener('change', () => { showDebris = cb.checked; renderRegistry(); });
  }

  function renderAll() {
    renderTabs(); renderMeta(); renderSlots(); renderPalette(); renderEdits(); renderRegistry();
    const hasPending = !!(data.pending && data.pending[current]);
    $('lcActivate').disabled = !hasPending;
    $('lcDiscard').disabled = !hasPending;
  }

  async function refresh() {
    const [ladders, reg] = await Promise.all([
      api('/api/ladders'),
      api('/api/registry').catch(() => null),
    ]);
    if (!ladders || !ladders.ladders) throw new Error('ladder data unavailable');
    data = ladders; registry = reg;
    if (data.restart_note) $('lcRestartNote').textContent = data.restart_note;
    if (!data.ladders[current]) current = data.editable[0];
    loadWorkFromEffective();
    renderAll();
  }

  // The gate's answer body carries the outcome: a success carries its verb
  // (saved / activated / discarded / reset), a refusal carries error (and,
  // for a rejected save, errors[] with details). api() throws only on 401.
  const post = (action, body) => api(
    '/api/ladders/' + encodeURIComponent(current) + '/' + action,
    { method: 'POST', body: JSON.stringify(body || {}) },
  );
  const failMsg = (verb, e) => (e && e.message === 'unauthorized')
    ? verb + ' failed: not signed in — unlock the desk and try again.'
    : verb + ' failed: ' + ((e && e.message) || e);

  $('lcSave').addEventListener('click', async () => {
    if (!work || !work.steps.length) { setStatus('A ladder needs at least one step.', 'err'); return; }
    try {
      const res = await post('save', { steps: work.steps, blank_slots: work.blanks });
      if (res && res.saved === 'pending') {
        setStatus('Saved — but NOT active. The gate still walks the current ladder until you activate. Changes: ' + (res.changes || []).join('; '), 'ok');
      } else {
        const errs = ((res && res.errors) || []).map((e) => e.detail).join('; ');
        setStatus('The gate refused this save — nothing was saved. ' + (errs || (res && res.error) || ''), 'err');
      }
    } catch (e) { setStatus(failMsg('Save', e), 'err'); }
    refresh().catch(() => {});
  });
  $('lcActivate').addEventListener('click', async () => {
    try {
      const res = await post('activate');
      if (res && res.activated) setStatus('Activated — the gate now walks the new order for the ' + current + ' ladder.', 'ok');
      else setStatus('Activation refused: ' + ((res && res.error) || 'unknown'), 'err');
    } catch (e) { setStatus(failMsg('Activation', e), 'err'); }
    refresh().catch(() => {});
  });
  $('lcDiscard').addEventListener('click', async () => {
    try {
      const res = await post('discard');
      if (res && res.discarded) setStatus('Saved edit discarded — it was never active.', 'ok');
      else setStatus('Discard refused: ' + ((res && res.error) || 'unknown'), 'err');
    } catch (e) { setStatus(failMsg('Discard', e), 'err'); }
    refresh().catch(() => {});
  });
  $('lcReset').addEventListener('click', async () => {
    try {
      const res = await post('reset');
      if (res && res.reset) setStatus('Reset — the ' + current + ' ladder is back to the ruled Rev 36 order.', 'ok');
      else setStatus('Reset refused: ' + ((res && res.error) || 'unknown'), 'err');
    } catch (e) { setStatus(failMsg('Reset', e), 'err'); }
    refresh().catch(() => {});
  });
  // Chain verify on demand (Nov 18, 2026): the gate replays its whole
  // tamper-evident chain and its verdict renders here exactly as the
  // gate returned it - nothing re-worded, nothing hidden.
  let verifyBusy = false;
  $('lcVerify').addEventListener('click', async () => {
    if (verifyBusy) return; verifyBusy = true;
    const v = $('lcVerifyVerdict');
    v.style.color = ''; v.textContent = 'Verifying - the gate is replaying its chain from the first entry...';
    try {
      const r = await api('/api/gate/chain/verify');
      v.style.color = r && r.ok ? 'var(--green)' : 'var(--red)';
      v.textContent = 'Gate verdict, exactly as returned: ' + JSON.stringify(r);
    } catch (e) { v.style.color = 'var(--red)'; v.textContent = failMsg('Verify', e); }
    verifyBusy = false;
  });
  $('lcBlankPlus').addEventListener('click', () => { if (!work) return; work.blanks += 1; renderSlots(); });
  $('lcBlankMinus').addEventListener('click', () => {
    if (!work) return;
    if (work.blanks <= 1) { setStatus('At least one blank slot always stays.', 'err'); return; }
    work.blanks -= 1; renderSlots();
  });

  refresh().catch((e) => {
    setStatus(e && e.message === 'unauthorized'
      ? 'Could not load ladder data: not signed in — unlock the desk and try again.'
      : 'Could not load ladder data: ' + ((e && e.message) || e), 'err');
  });
}
