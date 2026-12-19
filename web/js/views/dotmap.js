// Dot map — every session on the machine, as a GRID you can read at a glance.
//
// Two independent feeds cross here: the bridge's session registry, and a real
// process sweep. The MISMATCH is the product — a session the registry never
// heard of (red), or one it swears is working while nothing runs (amber). A map
// built from the registry alone would look clean and be lying.
//
// It is a GRID, not a list, and that is the whole point: the first version
// rendered grouped cards and Lenny had to scroll a page to learn one number.
// A fleet-status grid answers "is anything wrong" in one look — hundreds of dots
// fit on one screen, problems cluster top-left because we sort by severity, and
// detail is one tap away instead of always-on.
//
// Deliberately DISPLAY ONLY: no kill button, no alerting. A guard that pages you
// becomes furniture (~48/day taught us that); this is something you glance at.
import { S, req, esc, fmtAgo, toast, api, nav } from '../app.js';

let timer = null;
let last = null;
let scanning = false;
let selected = null;   // dot id
let showList = false;

const STATES = {
  red: { label: 'Unregistered', hint: 'Running, but Mothership never started it.' },
  amber: { label: 'Not responding', hint: 'Registry says busy — no process exists.' },
  green: { label: 'Working', hint: 'Registered and running right now.' },
  grey: { label: 'Idle', hint: 'Registered, nothing running. Normal — a session is a saved record, not a live process.' },
};
// Severity order. Sorting by this makes the grid self-triaging: anything worth
// looking at is in the top-left corner, so "all quiet" is a shape you recognise
// without reading a single label.
const ORDER = ['red', 'amber', 'green', 'grey'];

export function destroy() {
  if (timer) { clearInterval(timer); timer = null; }
}

const fmtAge = (s) => {
  if (s == null || s < 0) return '—';
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
  return `${Math.round(s / 86400)}d`;
};

export function render(el) {
  el.innerHTML = `
    <div class="row" style="align-items:flex-start">
      <div class="grow">
        <div class="section-title" style="margin:0">Dot map</div>
        <div class="small muted" id="dmSub">Every session on every machine you're connected to.</div>
      </div>
      <button class="btn ghost small" id="dmRefresh">↻</button>
    </div>

    <div id="dmCounts" class="dm-counts"></div>
    <div id="dmGrid" class="dm-grid"><div class="skeleton"></div></div>
    <div id="dmDetail"></div>

    <div class="row" style="margin-top:16px">
      <button class="btn ghost small" id="dmListToggle">Show list</button>
      <span class="grow"></span>
      <span class="small muted" id="dmScanInfo"></span>
    </div>
    <div id="dmList" hidden></div>

    <div class="section-title" style="margin-top:20px">Other machines</div>
    <div id="dmMachines"><div class="skeleton"></div></div>`;

  const gridEl = el.querySelector('#dmGrid');
  const countsEl = el.querySelector('#dmCounts');
  const detailEl = el.querySelector('#dmDetail');
  const listEl = el.querySelector('#dmList');

  const sortDots = (dots) => dots.slice().sort((a, b) => {
    const d = ORDER.indexOf(a.state) - ORDER.indexOf(b.state);
    if (d) return d;
    return (b.ageSec || 0) - (a.ageSec || 0);   // oldest first inside a state
  });

  const drawCounts = (c) => {
    countsEl.innerHTML = ORDER.map((k) => `
      <button class="dm-count${selected === '@' + k ? ' on' : ''}" data-filter="${k}" title="${esc(STATES[k].hint)}">
        <span class="dm-dot ${k}"></span>
        <b>${c[k] || 0}</b>
        <span>${esc(STATES[k].label)}</span>
      </button>`).join('');
  };

  const drawDetail = () => {
    const d = last && (last.dots || []).find((x) => x.id === selected);
    if (!d) { detailEl.innerHTML = ''; return; }
    detailEl.innerHTML = `
      <div class="card dm-detail">
        <div class="row">
          <span class="dm-dot ${d.state}" style="margin-top:6px"></span>
          <div class="grow" style="min-width:0">
            <h3>${esc(d.label || '—')}</h3>
            <div class="sub">${esc(STATES[d.state].label)}${d.harness ? ' · ' + esc(d.harness) : ''}${d.note ? ' · ' + esc(d.note) : ''}</div>
          </div>
          <button class="btn ghost small" id="dmClose">✕</button>
        </div>
        <div class="dm-kv">
          ${d.pids && d.pids.length ? `<div><span>pid</span><b>${d.pids.join(', ')}</b></div>` : ''}
          ${d.ageSec != null && d.ageSec >= 0 ? `<div><span>running</span><b>${fmtAge(d.ageSec)}</b></div>` : ''}
          ${d.lastUsed ? `<div><span>last used</span><b>${esc(fmtAgo(d.lastUsed))}</b></div>` : ''}
          <div><span>machine</span><b>${esc(d.machine || S.machine || '—')}</b></div>
          ${d.hangFlag ? '<div><span>flag</span><b style="color:var(--red)">stuck</b></div>' : ''}
        </div>
        ${d.cmd ? `<div class="dm-cmd mono small muted">${esc(String(d.cmd).slice(0, 300))}</div>` : ''}
        ${d.registered && d.key ? `<div class="row" style="margin-top:10px">
          <button class="btn small" data-open="${esc(d.key)}">Open session</button></div>` : ''}
      </div>`;
    const c = detailEl.querySelector('#dmClose');
    if (c) c.onclick = () => { selected = null; paint(); };
    const o = detailEl.querySelector('[data-open]');
    if (o) o.onclick = () => nav(`sessions/${encodeURIComponent(o.dataset.open)}`);
  };

  const drawList = (dots) => {
    if (!showList) { listEl.hidden = true; return; }
    listEl.hidden = false;
    listEl.innerHTML = dots.map((d) => `
      <div class="dm-lrow${selected === d.id ? ' on' : ''}" data-id="${esc(d.id)}">
        <span class="dm-dot ${d.state}"></span>
        <span class="grow dm-lname">${esc(d.label || '—')}</span>
        <span class="small muted">${esc(d.harness || '')}</span>
        <span class="small muted dm-lage">${fmtAge(d.ageSec)}</span>
      </div>`).join('');
    listEl.querySelectorAll('[data-id]').forEach((r) => {
      r.onclick = () => { selected = r.dataset.id; paint(); };
    });
  };

  const paint = () => {
    if (!last) return;
    const dots = sortDots(last.dots || []);
    drawCounts(last.counts || {});

    if (!dots.length) {
      gridEl.innerHTML = '<div class="empty">Nothing running and nothing registered.</div>';
    } else {
      // One <button> per dot. Title carries the summary so a hover answers the
      // common question without a tap at all.
      gridEl.innerHTML = dots.map((d) => `
        <button class="dm-cell ${d.state}${selected === d.id ? ' on' : ''}"
                data-id="${esc(d.id)}"
                title="${esc((d.label || '—') + ' · ' + STATES[d.state].label + (d.note ? ' · ' + d.note : ''))}"></button>`).join('');
      gridEl.querySelectorAll('[data-id]').forEach((b) => {
        b.onclick = () => { selected = (selected === b.dataset.id) ? null : b.dataset.id; paint(); };
      });
    }
    drawDetail();
    drawList(dots);
  };

  const scan = async () => {
    if (scanning) return;
    scanning = true;
    const btn = el.querySelector('#dmRefresh');
    if (btn) btn.disabled = true;
    try {
      const map = await req('dotmap.scan', {}, 45000);
      last = map;
      if (selected && !(map.dots || []).some((d) => d.id === selected)) selected = null;
      paint();
      const info = el.querySelector('#dmScanInfo');
      if (info) info.textContent = `${map.procCount} processes in ${map.scanMs}ms · ${fmtAgo(map.scannedAt)}`;
      const sub = el.querySelector('#dmSub');
      if (sub) sub.textContent = `${map.machine || S.machine || 'this machine'} · tap any dot for detail`;
      if (map.error) toast(map.error, 'err');
    } catch (e) {
      const stale = /unknown type/i.test(e.message)
        ? 'This machine\'s bridge predates the dot map — update it from the Machine tab.'
        : e.message;
      gridEl.innerHTML = `<div class="empty">${esc(stale)}</div>`;
      countsEl.innerHTML = '';
    } finally {
      scanning = false;
      if (btn) btn.disabled = false;
    }
  };

  const drawMachines = async () => {
    const host = el.querySelector('#dmMachines');
    try {
      const { machines } = await api('/api/machines');
      const others = (machines || []).filter((m) => m.name !== S.machine);
      host.innerHTML = others.length ? others.map((m) => `
        <div class="card"><div class="row">
          <span class="dot ${m.online ? 'on' : ''}"></span>
          <div class="grow"><h3>${esc(m.name)}</h3>
            <div class="sub">${m.online ? 'online · not scanned' : `offline · ${esc(fmtAgo(m.lastSeen))}`}</div></div>
          ${m.online ? `<button class="btn ghost small" data-sw="${esc(m.name)}">Scan</button>` : ''}
        </div></div>`).join('')
        : '<div class="empty">This is the only machine.</div>';
      host.querySelectorAll('[data-sw]').forEach((b) => {
        b.onclick = () => {
          S.machine = b.dataset.sw;
          try { localStorage.setItem('ms_machine', S.machine); } catch {}
          location.reload();
        };
      });
    } catch (e) { host.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };

  el.querySelector('#dmRefresh').onclick = scan;
  el.querySelector('#dmListToggle').onclick = (e) => {
    showList = !showList;
    e.target.textContent = showList ? 'Hide list' : 'Show list';
    paint();
  };
  if (last) paint();
  scan();
  drawMachines();

  destroy();
  timer = setInterval(() => { if (!document.hidden) scan(); }, 60_000);
}
