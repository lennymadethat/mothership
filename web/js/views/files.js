// Files — a window into the machine's folders from the phone.
// Shortcut chips (Documents, Downloads, …), type filter (all/img/vid/txt),
// thumbnail grid for images, a zoomable fullscreen viewer (fit-width + scroll
// for tall posters, tap ⤢ / double-tap for whole-image), inline video/audio,
// text preview, and real downloads. Media rides the HTTP lane
// (/api/machine/<m>/file?path=…) so <img>/<video> work natively.
import { S, req, on, toast, sheet, esc, fmtAgo, fmtBytes, openOutbound } from '../app.js';

let unsubs = [];
let lb = null; // open lightbox overlay

export function destroy() { unsubs.forEach((u) => u()); unsubs = []; closeLb(); }

// svg deliberately absent: the worker refuses to serve active content inline
const IMG = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);
const VID = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv']);
const AUD = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac']);
const TXT = new Set(['txt', 'md', 'markdown', 'json', 'log', 'csv', 'js', 'ts', 'py', 'html', 'css',
  'ps1', 'bat', 'sh', 'yml', 'yaml', 'toml', 'xml', 'ini']);
const ext = (n) => { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : ''; };
const kindOf = (n) => {
  const e = ext(n);
  return IMG.has(e) ? 'img' : VID.has(e) ? 'vid' : AUD.has(e) ? 'aud' : e === 'pdf' ? 'pdf' : TXT.has(e) ? 'txt' : 'file';
};
const ICON = { img: '🖼️', vid: '🎬', aud: '🎵', pdf: '📕', txt: '📝', file: '📄' };

// type filters — dirs are always shown (so you can still navigate a filtered folder)
const FILTERS = [
  { f: 'all', label: 'All' },
  { f: 'img', label: '🖼️', kinds: ['img'] },
  { f: 'vid', label: '🎬', kinds: ['vid', 'aud'] },
  { f: 'txt', label: '📝', kinds: ['txt', 'pdf'] },
];
const matchesFilt = (name, filt) => {
  if (filt === 'all') return true;
  const spec = FILTERS.find((x) => x.f === filt);
  return spec ? spec.kinds.includes(kindOf(name)) : true;
};

// No token in the URL — media rides the HttpOnly ms_sess cookie (set at boot via
// ensureSession). Keeping the token out of query strings avoids leaking it through
// server logs, referrer headers, and browser history.
const fileUrl = (p, dl) =>
  `/api/machine/${encodeURIComponent(S.machine)}/file?path=${encodeURIComponent(p)}` +
  `${dl ? '&dl=1' : ''}`;

// broken thumbnails fall back to the type icon instead of an ugly broken-image box
const brokenFallback = "this.onerror=null;this.replaceWith(Object.assign(document.createElement('span'),{className:'fbroken',textContent:this.dataset.ic||'📄'}))";

// C3 (slice 9): the bridge now tells us its own home dir (`info.homeDir`,
// bridge.js's info() — sourced from bridge/lib/paths.js) on every hello.
// The `C:\Users\<user>` build stays only as the fallback for a bridge that
// predates that field (or before the first hello lands).
const homedir = () => S.info?.homeDir || `C:\\Users\\${S.info?.user || 'lenny'}`;
const shortcuts = () => [
  { label: '📄 Documents', path: `${homedir()}\\Documents` },
  { label: '⬇️ Downloads', path: `${homedir()}\\Downloads` },
  { label: '🖼️ Pictures', path: `${homedir()}\\Pictures` },
  { label: '🖥️ Desktop', path: `${homedir()}\\Desktop` },
  { label: '🧠 Vault output', path: `${S.info?.vaultRoot || 'vault'}\\output` },
  // Chat attachments, not a phone sync — see the Library root list in bridge/lib/system.js.
  { label: '📎 Sent to Mothership', path: `${homedir()}\\Documents\\mothership-access-hub\\bridge\\data\\uploads` },
];

export function render(el, args) {
  let targetPath = null;
  let targetFile = null;
  if (args && args[0]) {
    try {
      const decoded = atob(args[0].replace(/-/g, '+').replace(/_/g, '/'));
      if (decoded) {
        const isLikelyFile = /[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(decoded);
        if (isLikelyFile) {
          const isWin = decoded.includes('\\') || /^[a-zA-Z]:/.test(decoded);
          const sep = isWin ? '\\' : '/';
          const parts = decoded.split(/[\\/]/);
          targetFile = parts.pop();
          targetPath = parts.join(sep);
        } else {
          targetPath = decoded;
        }
      }
    } catch (e) {
      console.error('Failed to decode files path:', e);
    }
  }

  let cur = targetPath || localStorage.getItem(`ms_fpath:${S.machine}`) || `${homedir()}\\Documents`;
  let sort = localStorage.getItem('ms_fsort') || 'new';
  let mode = localStorage.getItem('ms_fmode') || 'grid';
  let filt = localStorage.getItem('ms_ffilt') || 'all';
  let listing = null;

  const shell = () => {
    el.innerHTML = `
      <div class="viewbar">
        <div class="section-title" style="margin:0">Files on ${esc(S.machine || '—')}</div>
        <span class="grow"></span>
        <div class="seg" id="fMode">
          <button data-m="grid" class="${mode === 'grid' ? 'active' : ''}">⊞</button>
          <button data-m="list" class="${mode === 'list' ? 'active' : ''}">☰</button>
        </div>
      </div>
      <div class="chips-scroll">${shortcuts().map((s, i) => `<button class="chip" data-i="${i}">${s.label}</button>`).join('')}</div>
      <div class="filterbar">
        <div class="seg" id="fFilt">${FILTERS.map((x) =>
          `<button data-f="${x.f}" class="${filt === x.f ? 'active' : ''}">${x.label}</button>`).join('')}</div>
        <span class="grow"></span>
        <div class="seg" id="fSort">
          <button data-s="new" class="${sort === 'new' ? 'active' : ''}">Newest</button>
          <button data-s="name" class="${sort === 'name' ? 'active' : ''}">A–Z</button>
        </div>
      </div>
      <div class="pathbar">
        <button class="iconbtn" id="fUp" title="Up one folder">‹</button>
        <span class="mono small grow" id="fPathTxt"></span>
        <span class="small muted" id="fCount"></span>
        <button class="iconbtn" id="fRefresh" title="Refresh">⟳</button>
      </div>
      <div id="fList"><div class="skeleton"></div></div>`;
    el.querySelectorAll('.chips-scroll .chip').forEach((c) => c.onclick = () => go(shortcuts()[+c.dataset.i].path));
    el.querySelector('#fUp').onclick = () => { if (listing?.parent) go(listing.parent); };
    el.querySelector('#fRefresh').onclick = () => go(cur);
    el.querySelectorAll('#fSort button').forEach((b) => b.onclick = () => {
      sort = b.dataset.s; localStorage.setItem('ms_fsort', sort);
      setActive('#fSort', b); drawList();
    });
    el.querySelectorAll('#fMode button').forEach((b) => b.onclick = () => {
      mode = b.dataset.m; localStorage.setItem('ms_fmode', mode);
      setActive('#fMode', b); drawList();
    });
    el.querySelectorAll('#fFilt button').forEach((b) => b.onclick = () => {
      filt = b.dataset.f; localStorage.setItem('ms_ffilt', filt);
      setActive('#fFilt', b); drawList();
    });
  };

  const setActive = (sel, btn) => el.querySelectorAll(`${sel} button`)
    .forEach((x) => x.classList.toggle('active', x === btn));

  const go = async (p) => {
    cur = p;
    const list = el.querySelector('#fList');
    list.innerHTML = '<div class="skeleton"></div>';
    try {
      const r = await req('fs.list', { path: p });
      listing = r;
      cur = r.path;
      localStorage.setItem(`ms_fpath:${S.machine}`, cur);
      el.querySelector('#fPathTxt').textContent = r.path;
      drawList();
      if (targetFile) {
        const tf = targetFile;
        targetFile = null; // consume once
        const item = r.items && r.items.find((i) => !i.dir && i.name === tf);
        if (item) {
          openFile(tf, r.items);
        }
      }
    } catch (e) {
      el.querySelector('#fCount').textContent = '';
      list.innerHTML = `<div class="empty">${esc(e.message)}${S.online ? '' : '<br><span class="small muted">machine offline</span>'}</div>`;
    }
  };

  const fullPath = (n) => `${listing.path.replace(/\\$/, '')}\\${n}`;

  const drawList = () => {
    const list = el.querySelector('#fList');
    if (!listing) return;
    const all = [...(listing.items || [])];
    const key = sort === 'name'
      ? (a, b) => a.name.localeCompare(b.name)
      : (a, b) => (b.mtime || 0) - (a.mtime || 0);
    all.sort((a, b) => (b.dir - a.dir) || key(a, b));
    // filter files by type; folders always survive so navigation still works
    const items = all.filter((i) => i.dir || matchesFilt(i.name, filt));

    const nFiles = all.filter((i) => !i.dir).length;
    const nShown = items.filter((i) => !i.dir).length;
    el.querySelector('#fCount').textContent = filt === 'all'
      ? `${nFiles} file${nFiles === 1 ? '' : 's'}`
      : `${nShown}/${nFiles}`;

    if (!items.length) { list.innerHTML = '<div class="empty small">Nothing here.</div>'; return; }
    if (!items.some((i) => !i.dir) && filt !== 'all') {
      // only folders match — tell the user the filter hid the files
      list.innerHTML = itemsHtml(items) +
        `<div class="empty small" style="margin-top:12px">No ${FILTERS.find((x) => x.f === filt).label} files in this folder.</div>`;
    } else {
      list.innerHTML = itemsHtml(items);
    }

    list.querySelectorAll('[data-n]').forEach((t) => t.onclick = () => {
      const name = t.dataset.n;
      if (t.dataset.dir) return go(fullPath(name));
      openFile(name, items);
    });
  };

  const itemsHtml = (items) => {
    if (mode === 'grid') {
      return `<div class="files-grid">${items.map((i) => {
        const k = i.dir ? 'dir' : kindOf(i.name);
        const thumb = i.dir ? '<div class="fthumb">📁</div>'
          : k === 'img' ? `<div class="fthumb"><img loading="lazy" data-ic="${ICON.img}" onerror="${brokenFallback}" src="${esc(fileUrl(fullPath(i.name)))}" alt=""></div>`
          : `<div class="fthumb">${ICON[k]}</div>`;
        return `<div class="ftile tap" data-n="${esc(i.name)}" data-dir="${i.dir ? 1 : ''}">${thumb}<div class="fname">${esc(i.name)}</div></div>`;
      }).join('')}</div>`;
    }
    return items.map((i) => {
      const k = i.dir ? 'dir' : kindOf(i.name);
      const mini = i.dir ? '📁'
        : k === 'img' ? `<img loading="lazy" data-ic="${ICON.img}" onerror="${brokenFallback}" src="${esc(fileUrl(fullPath(i.name)))}" alt="">`
        : ICON[k];
      return `<div class="card frow tap" data-n="${esc(i.name)}" data-dir="${i.dir ? 1 : ''}">
        <div class="row"><div class="fmini">${mini}</div>
          <div class="grow"><div class="fname2">${esc(i.name)}</div>
            <div class="small muted">${i.dir ? 'folder' : fmtBytes(i.size)} · ${fmtAgo(i.mtime)}</div></div>
        </div></div>`;
    }).join('');
  };

  const openFile = (name, items) => {
    const k = kindOf(name);
    const p = fullPath(name);
    if (k === 'img' || k === 'vid' || k === 'aud') {
      // the visible folder's media becomes a swipeable deck
      const media = items.filter((i) => !i.dir && ['img', 'vid', 'aud'].includes(kindOf(i.name)))
        .map((i) => ({ path: fullPath(i.name), name: i.name, kind: kindOf(i.name) }));
      return openLb(media, Math.max(0, media.findIndex((m) => m.name === name)));
    }
    if (k === 'pdf') return void openOutbound(fileUrl(p));
    const sz = items.find((i) => i.name === name)?.size || 0;
    if (k === 'txt' && sz < 400_000) return openText(p, name, sz);
    fileSheet(p, name, sz);
  };

  const openText = async (p, name, sz) => {
    const isHtml = name.endsWith('.html') || name.endsWith('.htm');
    const viewerHtml = isHtml
      ? `<iframe class="fpre" id="fpre" style="border:none;background:white;width:100%;height:500px;border-radius:6px;" sandbox="allow-scripts"></iframe>`
      : `<pre class="fpre" id="fpre">loading…</pre>`;

    const s = sheet(`<h2 class="ellip">${esc(name)}</h2>
      ${viewerHtml}
      <div class="actions" style="margin-top:12px">
        <a class="btn ghost" href="${esc(fileUrl(p, true))}" download>⬇ Download</a>
        <button class="btn" id="fpClose">Close</button>
      </div>`);
    s.el.querySelector('#fpClose').onclick = s.close;
    try {
      // header auth here (unlike <img>/<video>, fetch can carry it) — keeps the
      // token out of this URL entirely
      const bare = `/api/machine/${encodeURIComponent(S.machine)}/file?path=${encodeURIComponent(p)}`;
      const r = await fetch(bare, S.token ? { headers: { Authorization: `Bearer ${S.token}` } } : undefined);
      if (!r.ok) throw new Error(`load failed (${r.status})`);
      const txt = await r.text();
      if (isHtml) {
        s.el.querySelector('#fpre').srcdoc = txt;
      } else {
        s.el.querySelector('#fpre').textContent = txt;
      }
    } catch (e) {
      if (isHtml) {
        s.el.querySelector('#fpre').srcdoc = `<p style="color:red;padding:10px;">${esc(e.message)}</p>`;
      } else {
        s.el.querySelector('#fpre').textContent = e.message;
      }
    }
  };


  const fileSheet = (p, name, sz) => {
    const s = sheet(`<h2 class="ellip">${esc(name)}</h2>
      <div class="sub muted" style="margin-bottom:14px">${fmtBytes(sz)} · <span class="mono small">${esc(p)}</span></div>
      <div class="actions">
        <a class="btn ghost" href="${esc(fileUrl(p))}" target="_blank">Open in tab</a>
        <a class="btn" href="${esc(fileUrl(p, true))}" download>⬇ Download</a>
      </div>`);
    s.el.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setTimeout(s.close, 300)));
  };

  shell();
  go(cur);
  // machine came online / reconnected while we were staring at an error
  unsubs.push(on('snapshot', () => go(cur)));
}

/* fullscreen media viewer.
   images: fit-width + vertical scroll by default (so tall posters/infographics
   are readable), tap ⤢ or double-tap to toggle whole-image fit.
   swipe left/right = prev/next · ✕ or swipe-down (non-image) = close. */
function closeLb() { lb?.remove(); lb = null; }
function openLb(items, idx) {
  closeLb();
  if (!items.length) return;
  lb = document.createElement('div');
  lb.className = 'lightbox';
  document.body.appendChild(lb);

  let fit = false; // false = fit-width & scroll · true = whole image on screen

  const draw = () => {
    const it = items[idx];
    const isImg = it.kind === 'img';
    lb.innerHTML = `
      <div class="lb-top">
        <span class="lb-name">${esc(it.name)}${items.length > 1 ? ` · ${idx + 1}/${items.length}` : ''}</span>
        <span class="grow"></span>
        ${isImg ? `<button class="iconbtn" id="lbZoom" title="Toggle fit">${fit ? '⤢' : '⤡'}</button>` : ''}
        <a class="iconbtn" href="${esc(fileUrl(it.path, true))}" download title="Download to phone">⬇</a>
        <button class="iconbtn" id="lbClose">✕</button>
      </div>
      ${isImg
        ? `<div class="lb-scroll${fit ? ' fit' : ''}" id="lbScroll"><img src="${esc(fileUrl(it.path))}" alt=""></div>`
        : `<div class="lb-body">${
            it.kind === 'vid' ? `<video src="${esc(fileUrl(it.path))}" controls autoplay playsinline></video>`
            : `<audio src="${esc(fileUrl(it.path))}" controls autoplay></audio>`}</div>`}
      ${items.length > 1 ? '<button class="lb-nav prev">‹</button><button class="lb-nav next">›</button>' : ''}`;
    lb.querySelector('#lbClose').onclick = closeLb;
    lb.querySelector('.prev')?.addEventListener('click', (e) => { e.stopPropagation(); goLb(-1); });
    lb.querySelector('.next')?.addEventListener('click', (e) => { e.stopPropagation(); goLb(1); });
    const zoom = lb.querySelector('#lbZoom');
    if (zoom) zoom.onclick = toggleFit;
    // double-tap the image toggles fit too
    lb.querySelector('#lbScroll')?.addEventListener('dblclick', toggleFit);
    // preload neighbours so swiping feels instant
    for (const d of [-1, 1]) {
      const n = items[(idx + d + items.length) % items.length];
      if (n?.kind === 'img') { const im = new Image(); im.src = fileUrl(n.path); }
    }
  };
  const toggleFit = () => { fit = !fit; draw(); };
  const goLb = (d) => { idx = (idx + d + items.length) % items.length; fit = false; draw(); };

  let sx = 0, sy = 0;
  lb.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  lb.addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    const isImg = items[idx].kind === 'img';
    // horizontal swipe → prev/next (works for every kind)
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && items.length > 1) goLb(dx < 0 ? 1 : -1);
    // swipe-down closes only for non-scrolling media (images scroll vertically)
    else if (!isImg && dy > 90 && Math.abs(dy) > Math.abs(dx)) closeLb();
  });
  draw();
}
