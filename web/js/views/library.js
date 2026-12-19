// Library — the photo album of everything the stack has made. Three halves,
// merged into one time-ordered wall:
//   • Shelf   — the one media library for every product
//               (example.com), read through /api/shelf; edits
//               happen in the Shelf app, this is a window
//   • cloud   — every image sitting in the generation buckets (Nano Banana,
//               Writer, Inventory Desk), listed by the hub through /api/gallery
//   • Workstation — images + video the machine made locally (vault output/assets,
//               renders, harvests, uploads), found by the bridge's media.scan
// Grouped by month, tap for the fullscreen viewer, swipe between everything.
import { S, req, on, esc, toast, fmtAgo, fmtBytes } from '../app.js';

let unsubs = [];
let lb = null;
let cloud = [];
let local = [];
let shelf = [];
let shelfNote = '';
let loadedOnce = false;
// default = the made-by-the-stack wall; "Everything" (which folds in phone
// uploads and screenshots) is one chip away
let filt = localStorage.getItem('ms_lbfilt') || 'shelf';
let dense = localStorage.getItem('ms_lbdense') !== '0';

export function destroy() {
  unsubs.forEach((u) => { try { u(); } catch {} });
  unsubs = [];
  closeLb();
}

const FILTERS = [
  { f: 'shelf', label: '📚 Shelf' },
  { f: 'generated', label: '✨ Generated' },
  { f: 'all', label: 'Everything' },
  { f: 'img', label: '🖼 Images' },
  { f: 'vid', label: '🎬 Video' },
  { f: 'cloud', label: '☁ Cloud' },
  { f: 'local', label: '🖥 Workstation' },
];

const monthKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const monthLabel = (ts) =>
  new Date(ts).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

function items() {
  const all = [...shelf, ...cloud, ...local].sort((a, b) => b.when - a.when);
  return all.filter((it) => {
    if (filt === 'shelf') return it.where === 'shelf';
    if (filt === 'img' || filt === 'vid') return it.kind === filt;
    if (filt === 'cloud') return it.where === 'cloud';
    if (filt === 'local') return it.where === 'local';
    if (filt === 'generated') return it.source === 'generated';
    return true;
  });
}

/* ── loaders ── */
const shelfSrc = (it) => `/api/shelf/obj/${it.sha256}`;

async function loadShelf() {
  shelfNote = '';
  const res = await fetch('/api/shelf?limit=200', S.token ? { headers: { Authorization: `Bearer ${S.token}` } } : undefined);
  if (!res.ok) { shelf = []; shelfNote = res.status === 503 ? 'The Shelf is not wired to this worker yet.' : `Shelf HTTP ${res.status}`; return; }
  const body = await res.json();
  shelf = (body.items || []).filter((it) => it.held !== 'workstation').map((it) => ({
    ...it,
    where: 'shelf',
    src: shelfSrc(it),
    thumb: it.kind === 'vid' ? `${shelfSrc(it)}/poster` : `${shelfSrc(it)}?w=420`,
    view: it.kind === 'vid' ? shelfSrc(it) : `${shelfSrc(it)}?w=1400`,
    dl: `${shelfSrc(it)}?dl=1`,
  }));
  if (body.total > shelf.length) shelfNote = `Newest ${shelf.length} of ${body.total.toLocaleString()} on the Shelf. Open the Shelf app for all of it.`;
}
const cloudSrc = (it) => `/api/gallery/obj/${it.bucket}/${it.key.split('/').map(encodeURIComponent).join('/')}`;
const localSrc = (it) =>
  `/api/machine/${encodeURIComponent(S.machine)}/file?path=${encodeURIComponent(it.path)}`;

async function loadCloud() {
  const res = await fetch('/api/gallery', S.token ? { headers: { Authorization: `Bearer ${S.token}` } } : undefined);
  if (!res.ok) throw new Error(`gallery HTTP ${res.status}`);
  const body = await res.json();
  cloud = (body.items || []).map((it) => ({
    ...it,
    where: 'cloud',
    src: cloudSrc(it),
    // a generated PNG is ~2 MB; the grid asks the hub for a ~20 KB rendition
    thumb: it.kind === 'vid' ? cloudSrc(it) : `${cloudSrc(it)}?w=420`,
    // the viewer gets a phone-sized rendition; ⬇ still downloads the original
    view: it.kind === 'vid' ? cloudSrc(it) : `${cloudSrc(it)}?w=1400`,
    dl: `${cloudSrc(it)}?dl=1`,
  }));
}

let localNote = '';

async function loadLocal() {
  localNote = '';
  if (!S.online || !S.wsReady) {
    local = [];
    localNote = `${S.machine || 'The machine'} is offline — showing the cloud half only.`;
    return;
  }
  let r;
  try {
    r = await req('media.scan', { limit: 800 }, 45000);
  } catch (e) {
    local = [];
    // an old bridge doesn't know this call yet — say so plainly instead of
    // silently pretending the machine has made nothing
    localNote = /unknown type/i.test(e.message || '')
      ? `${S.machine || 'The bridge'} needs a restart to scan local media (bridge is older than this tab).`
      : `Local scan failed: ${e.message}`;
    throw e;
  }
  local = (r.items || []).map((it) => ({
    id: `local:${it.path}`,
    where: 'local',
    label: it.label,
    source: it.source,
    name: it.name,
    path: it.path,
    size: it.size,
    when: it.when,
    kind: it.kind,
    src: localSrc(it),
    dl: `${localSrc(it)}&dl=1`,
  }));
}

/* ── wall ── */
function wallHtml(list) {
  if (!list.length) {
    return `<div class="empty"><div class="big">🖼️</div>Nothing here yet.<br>
      <span class="small muted">Generate something and it lands in this album automatically.</span></div>`;
  }
  const groups = [];
  let cur = null;
  list.forEach((it, i) => {
    const k = monthKey(it.when);
    if (!cur || cur.k !== k) { cur = { k, label: monthLabel(it.when), items: [] }; groups.push(cur); }
    cur.items.push([it, i]); // carry the flat index so the viewer can walk the whole album
  });
  return groups.map((g) => `
    <div class="lib-month">
      <div class="lib-month-head"><span>${esc(g.label)}</span><span class="small muted">${g.items.length}</span></div>
      <div class="lib-grid${dense ? '' : ' big'}">
        ${g.items.map(([it, i]) => tileHtml(it, i)).join('')}
      </div>
    </div>`).join('');
}

function tileHtml(it, idx) {
  const media = it.kind === 'vid'
    ? `<video preload="metadata" muted playsinline src="${esc(it.src)}#t=0.5"></video><span class="lib-play">▶</span>`
    : `<img loading="lazy" decoding="async" alt="" src="${esc(it.thumb || it.src)}">`;
  return `<button class="lib-tile" data-i="${idx}" title="${esc(it.name)}">
    ${media}
    <span class="lib-badge">${it.where === 'cloud' ? '☁' : '🖥'}</span>
  </button>`;
}

/* ── view ── */
export function render(el) {
  el.innerHTML = `
    <div class="viewbar">
      <div class="grow">
        <div class="section-title" style="margin:0">Library</div>
        <div class="small muted" id="lbCount">loading…</div>
      </div>
      <div class="seg" id="lbDense">
        <button data-d="1" class="${dense ? 'active' : ''}">⊞</button>
        <button data-d="0" class="${dense ? '' : 'active'}">▣</button>
      </div>
      <button class="iconbtn" id="lbRefresh" title="Rescan">⟳</button>
    </div>
    <div class="chips-scroll" id="lbFilt">
      ${FILTERS.map((f) => `<button class="chip${filt === f.f ? ' on' : ''}" data-f="${f.f}">${f.label}</button>`).join('')}
    </div>
    <div id="lbWall"><div class="skeleton"></div><div class="skeleton"></div></div>`;

  const wall = el.querySelector('#lbWall');
  const count = el.querySelector('#lbCount');

  const paint = () => {
    const list = items();
    const vids = list.filter((i) => i.kind === 'vid').length;
    count.textContent = loadedOnce
      ? `${list.length} item${list.length === 1 ? '' : 's'}${vids ? ` · ${vids} video` : ''} · ${cloud.length} cloud · ${local.length} on ${S.machine || 'machine'}`
      : 'loading…';
    wall.innerHTML = ((filt === 'shelf' && shelfNote) ? `<div class="lib-note small">${esc(shelfNote)}</div>` : '') + (localNote ? `<div class="lib-note small">${esc(localNote)}</div>` : '') + wallHtml(list);
    wall.querySelectorAll('.lib-tile').forEach((t) => {
      t.onclick = () => openLb(list, +t.dataset.i);
    });
  };

  el.querySelectorAll('#lbDense button').forEach((b) => {
    b.onclick = () => {
      dense = b.dataset.d === '1';
      localStorage.setItem('ms_lbdense', dense ? '1' : '0');
      el.querySelectorAll('#lbDense button').forEach((x) => x.classList.toggle('active', x === b));
      paint();
    };
  });
  el.querySelectorAll('#lbFilt .chip').forEach((c) => {
    c.onclick = () => {
      filt = c.dataset.f;
      localStorage.setItem('ms_lbfilt', filt);
      el.querySelectorAll('#lbFilt .chip').forEach((x) => x.classList.toggle('on', x === c));
      paint();
    };
  });
  el.querySelector('#lbRefresh').onclick = () => load(paint, true);

  if (loadedOnce) paint();
  load(paint, false);

  // the machine coming online mid-view means the local half can finally be scanned
  unsubs.push(on('snapshot', () => { if (!local.length) load(paint, false); }));
  unsubs.push(on('machine.online', () => { if (!local.length) load(paint, false); }));
}

async function load(paint, forced) {
  const jobs = [
    loadShelf().catch((e) => { shelf = []; shelfNote = e.message; }),
    loadCloud().catch((e) => { if (forced) toast(`cloud: ${e.message}`, 'err'); }),
    loadLocal().catch((e) => { if (forced) toast(`${S.machine || 'machine'}: ${e.message}`, 'err'); }),
  ];
  await Promise.all(jobs);
  loadedOnce = true;
  paint();
}

/* ── fullscreen viewer: swipe through the whole album, download what you like ── */
function closeLb() { lb?.remove(); lb = null; }

function openLb(list, idx) {
  closeLb();
  if (!list.length) return;
  lb = document.createElement('div');
  lb.className = 'lightbox';
  document.body.appendChild(lb);
  let fit = false;

  const draw = () => {
    const it = list[idx];
    const meta = [it.label || it.bucket || '', fmtBytes(it.size || 0), fmtAgo(it.when)].filter(Boolean).join(' · ');
    lb.innerHTML = `
      <div class="lb-top">
        <span class="lb-name">${esc(it.name)} · ${idx + 1}/${list.length}</span>
        <span class="grow"></span>
        ${it.kind === 'img' ? `<button class="iconbtn" id="lbZoom" title="Toggle fit">${fit ? '⤢' : '⤡'}</button>` : ''}
        <a class="iconbtn" href="${esc(it.dl)}" download title="Save to phone">⬇</a>
        <button class="iconbtn" id="lbX">✕</button>
      </div>
      ${it.kind === 'img'
        ? `<div class="lb-scroll${fit ? ' fit' : ''}" id="lbScroll"><img src="${esc(it.view || it.src)}" alt=""></div>`
        : `<div class="lb-body"><video src="${esc(it.src)}" controls autoplay playsinline></video></div>`}
      <div class="lb-meta small muted">${esc(meta)}</div>
      ${list.length > 1 ? '<button class="lb-nav prev">‹</button><button class="lb-nav next">›</button>' : ''}`;
    lb.querySelector('#lbX').onclick = closeLb;
    lb.querySelector('.prev')?.addEventListener('click', (e) => { e.stopPropagation(); step(-1); });
    lb.querySelector('.next')?.addEventListener('click', (e) => { e.stopPropagation(); step(1); });
    lb.querySelector('#lbZoom')?.addEventListener('click', toggleFit);
    lb.querySelector('#lbScroll')?.addEventListener('dblclick', toggleFit);
    for (const d of [-1, 1]) {
      const n = list[(idx + d + list.length) % list.length];
      if (n?.kind === 'img') { const im = new Image(); im.src = n.view || n.src; }
    }
  };
  const toggleFit = () => { fit = !fit; draw(); };
  const step = (d) => { idx = (idx + d + list.length) % list.length; fit = false; draw(); };

  let sx = 0, sy = 0;
  lb.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  lb.addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && list.length > 1) step(dx < 0 ? 1 : -1);
    else if (list[idx].kind !== 'img' && dy > 90 && Math.abs(dy) > Math.abs(dx)) closeLb();
  });
  draw();
}
