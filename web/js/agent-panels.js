// agent-panels.js — the standard pages every agent desk carries: Connections and Library (Agent Core slice 27, check
// V2), Schedule and Browser (2026-11-02). The jobs roll-up page (views/schedule.js) reuses the Schedule row.
//
// Vault wiki/projects/agent-core.md, Locked decisions 4 and 5: every agent has a Connections tab (one connector
// list, all on by default, an agent only gets the keys of the connections switched on) and a Library tab
// (Documents/agent-library/<agent>/ is the source of truth; the Shelf only displays it).
//
// The connector rows come from core-data.js (generated from agent-tools src/core/connections, NAMES only).
// The state lives on Workstation behind the hub, read and written through:
//   GET  /api/agents/<slug>/connections            -> { ok, connections: [{ id, label, on, keys, enforcedBy? }] }
//   POST /api/agents/<slug>/connections {connector, on} -> same shape
//   GET  /api/agents/<slug>/library                -> { ok, dir, items: [{ name, kind, maker, created_at, bytes, shelf_url? }] }
//   GET  /api/agents/<slug>/schedule               -> { ok, at, ageSec, stale, jobs: [job], commands: [tap] }
//   POST /api/agents/<slug>/schedule/run {job}     -> { ok, id } (Lenny's Run now; Workstation starts that task only)
//   GET  /api/agents/<slug>/browser                -> { ok, at, ageSec, stale, profile, exists, in_use, sites, note, commands }
//   POST /api/agents/<slug>/browser/signin {url}   -> { ok, id } (opens the agent's own Chrome profile on Workstation)
// All of them answer from what the agent host on Workstation last reported (once a minute; fleet agent-host lib/panels.mjs).
// If the host does not answer, the Connections tab still lists the defaults (all on) but cannot save, and says so;
// the other tabs say what is missing. None ever shows a made-up success, and a failed job always looks failed.
import { api, esc } from './app.js';
import { ROSTER, CONNECTORS } from './core-data.js';

const svg = (d) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const PANEL_ICONS = {
  connections: svg('<path d="M9 7V3M15 7V3M7 11h10v3a5 5 0 0 1-10 0v-3zM12 19v2"/>'),
  library: svg('<path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5zM8 8h8M8 12h8M8 16h5"/>'),
  schedule: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/>'),
  browser: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
};

/** The roster row for a desk id or a slug (the desk shell calls ContentAgent "contentAgent"; her agent file says "content"). */
export function rosterFor(id) {
  return ROSTER.find((r) => r.slug === id || r.desk_agent === id) || null;
}

const CSS = `
.ap-wrap { padding: 14px 16px 90px; max-width: 880px; margin: 0 auto; width: 100%; box-sizing: border-box; }
.ap-wrap h3 { margin: 0 0 6px; font-size: 17px; }
.ap-note { margin: 0 0 12px; font-size: 13px; line-height: 1.5; opacity: .8; }
.ap-note[data-k=bad] { color: #ff8b8b; opacity: 1; }
.ap-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.ap-row { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid rgba(128,128,128,.35); border-radius: 12px; min-width: 0; }
.ap-row > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ap-row b { display: block; font-size: 14px; }
.ap-row small { display: block; font-size: 12px; line-height: 1.45; opacity: .75; }
.ap-sw { flex: none; min-width: 64px; min-height: 40px; padding: 0 12px; border-radius: 999px; border: 1px solid rgba(128,128,128,.5); background: transparent; color: inherit; font: 600 13px/1 inherit; cursor: pointer; }
.ap-sw[aria-checked=true] { background: #2f8f5b; border-color: #2f8f5b; color: #fff; }
.ap-sw:disabled { opacity: .55; cursor: not-allowed; }
.ap-sw:focus-visible, .ap-filter:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.ap-tools { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
.ap-filter { min-height: 40px; padding: 0 10px; border-radius: 10px; border: 1px solid rgba(128,128,128,.5); background: transparent; color: inherit; font: inherit; }
.ap-item a { color: inherit; text-decoration: underline; }
.ap-empty { padding: 28px 12px; text-align: center; opacity: .75; }
.ap-job { text-align: left; display: flex; flex-direction: column; gap: 6px; padding: 12px; border: 1px solid rgba(128,128,128,.35); border-radius: 12px; min-width: 0; overflow-wrap: anywhere; }
.ap-job[data-bad] { border-color: #e5484d; background: rgba(229,72,77,.10); }
.ap-job[data-warn] { border-color: #d9a52b; }
.ap-job .ap-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ap-job .ap-name { text-align: left; flex: 1 1 160px; min-width: 0; font-weight: 600; font-size: 14px; }
.ap-job .ap-owner { font-weight: 400; opacity: .75; }
.ap-job .ap-owner a { color: inherit; }
.ap-job .ap-what { font-size: 13px; line-height: 1.45; opacity: .85; }
.ap-job .ap-when { font-size: 12px; line-height: 1.45; opacity: .75; }
.ap-job .ap-words { font-size: 13px; line-height: 1.45; }
.ap-job[data-bad] .ap-words { color: #ff9a9d; font-weight: 600; }
.ap-job pre { margin: 0; padding: 8px; border-radius: 8px; background: rgba(0,0,0,.28); font: 11.5px/1.4 ui-monospace, Consolas, monospace; white-space: pre-wrap; word-break: break-word; max-height: 140px; overflow: auto; }
.ap-pill { flex: none; display: inline-block; padding: 3px 9px; border-radius: 999px; font: 700 11px/1.3 system-ui, sans-serif; letter-spacing: .02em; background: rgba(128,128,128,.25); }
.ap-pill[data-v=failed], .ap-pill[data-v=stopped], .ap-pill[data-v=missing] { background: #e5484d; color: #fff; }
.ap-pill[data-v=skipped] { background: #d9a52b; color: #1a1300; }
.ap-pill[data-v=running] { background: #3d7eff; color: #fff; }
.ap-pill[data-v=ok], .ap-pill[data-v=likely] { background: #2f8f5b; color: #fff; }
.ap-btn { flex: none; min-height: 40px; padding: 0 14px; border-radius: 999px; border: 1px solid rgba(128,128,128,.55); background: transparent; color: inherit; font: 600 13px/1 inherit; cursor: pointer; }
.ap-btn[data-arm] { background: #3d7eff; border-color: #3d7eff; color: #fff; }
.ap-btn:disabled { opacity: .55; cursor: not-allowed; }
.ap-btn:focus-visible, .ap-input:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.ap-input { flex: 1 1 220px; min-width: 0; min-height: 40px; padding: 0 12px; border-radius: 10px; border: 1px solid rgba(128,128,128,.5); background: transparent; color: inherit; font: inherit; box-sizing: border-box; }
.ap-form { display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 12px; }
.ap-taps { margin-top: 14px; }
.ap-taps h4 { margin: 0 0 6px; font-size: 14px; }
.ap-tap { font-size: 12.5px; line-height: 1.45; padding: 6px 0; border-top: 1px solid rgba(128,128,128,.2); overflow-wrap: anywhere; }
.ap-tap[data-s=failed] { color: #ff9a9d; }
.ap-sec-title { margin: 18px 0 8px; font-size: 14.5px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ap-folders { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 8px; margin-bottom: 12px; }
.ap-folder { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 10px 12px; border-radius: 12px; border: 1px solid rgba(128,128,128,.35); background: rgba(128,128,128,.06); color: inherit; cursor: pointer; text-align: left; font: inherit; transition: border-color .15s, background .15s; }
.ap-folder:hover { border-color: rgba(128,128,128,.65); background: rgba(128,128,128,.12); }
.ap-folder[aria-pressed=true] { border-color: #3d7eff; background: rgba(61,126,255,.15); }
.ap-folder-top { display: flex; align-items: center; justify-content: space-between; width: 100%; font-weight: 600; font-size: 13.5px; }
.ap-folder-cnt { font-size: 12px; opacity: .75; font-weight: 700; padding: 1px 7px; border-radius: 99px; background: rgba(128,128,128,.2); }
.ap-folder-sub { font-size: 11.5px; opacity: .7; }
.ap-card { display: flex; gap: 12px; align-items: flex-start; padding: 12px; border: 1px solid rgba(128,128,128,.35); border-radius: 12px; min-width: 0; }
.ap-thumb { flex: none; width: 72px; height: 72px; border-radius: 8px; object-fit: cover; background: rgba(128,128,128,.15); border: 1px solid rgba(128,128,128,.25); }
.ap-card-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; overflow-wrap: anywhere; }
.ap-card-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ap-badge { display: inline-block; padding: 2px 8px; border-radius: 99px; font: 600 11px/1.3 system-ui, sans-serif; background: rgba(128,128,128,.22); }
.ap-badge[data-st=published], .ap-badge[data-st=sent] { background: rgba(47,143,91,.25); color: #5ce096; }
.ap-badge[data-st=scheduled], .ap-badge[data-st=approved] { background: rgba(61,126,255,.25); color: #8ab4ff; }
.ap-badge[data-st=ready] { background: rgba(217,165,43,.25); color: #f5c451; }
.ap-preview { font-size: 12.5px; line-height: 1.45; opacity: .82; margin: 2px 0; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.ap-tl-group { margin-top: 14px; }
.ap-tl-date { font-size: 12.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; opacity: .75; margin: 0 0 8px; padding-left: 10px; border-left: 3px solid #3d7eff; }
.ap-tl-list { list-style: none; margin: 0 0 0 10px; padding: 0 0 0 12px; border-left: 1px solid rgba(128,128,128,.3); display: flex; flex-direction: column; gap: 8px; }
`;
function injectCss() {
  if (document.getElementById('agent-panels-css')) return;
  const s = document.createElement('style');
  s.id = 'agent-panels-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

const stampOf = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? new Date(t).toLocaleString() : 'Unknown time'; };
const sizeOf = (n) => (typeof n === 'number' && n >= 0 ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : 'Unknown size');

/** Connections page. Returns a destroy function. */
export function mountConnections(host, id) {
  injectCss();
  const r = rosterFor(id);
  if (!r) { host.innerHTML = `<div class="ap-wrap"><p class="ap-note" data-k="bad">No agent called ${esc(id)}.</p></div>`; return () => {}; }
  let alive = true;
  let rows = r.connections.map((c) => ({ ...c })); // defaults: every connector on
  let saveable = false;
  let note = 'Reading this agent’s connections…';
  let noteKind = '';
  let busy = '';
  const paint = () => {
    if (!alive) return;
    host.innerHTML = `<div class="ap-wrap" data-panel="connections" data-agent="${esc(r.slug)}">
      <h3>${esc(r.name)} · Connections</h3>
      <p class="ap-note" data-note role="status" ${noteKind ? `data-k="${noteKind}"` : ''}>${esc(note)}</p>
      <ul class="ap-list">${rows.map((c) => `<li class="ap-row" data-connector="${esc(c.id)}">
        <div><b>${esc(c.label)}</b>
        <small>${c.keys.length ? `Key names: ${esc(c.keys.join(', '))}` : 'No key: nothing secret is handed over.'}${c.enforcedBy ? ` · ${esc(c.enforcedBy)}` : ''}</small></div>
        <button type="button" class="ap-sw" role="switch" aria-checked="${c.on ? 'true' : 'false'}" aria-label="${esc(c.label)} for ${esc(r.name)}" data-toggle="${esc(c.id)}" ${saveable && !busy ? '' : 'disabled'}>${c.on ? 'On' : 'Off'}</button></li>`).join('')}</ul>
      <p class="ap-note">Passwords are never handed to an agent. A connection that is off gives the agent none of its keys.</p></div>`;
    host.querySelectorAll('[data-toggle]').forEach((b) => { b.onclick = () => toggle(b.dataset.toggle); });
  };
  const adopt = (list) => {
    if (!Array.isArray(list)) throw new Error('The host answered with something that is not a connection list.');
    rows = CONNECTORS.map((base) => {
      const hit = list.find((c) => c && c.id === base.id);
      const mine = r.connections.find((c) => c.id === base.id);
      return { ...mine, ...(hit ? { on: hit.on !== false } : {}) };
    });
  };
  async function toggle(connector) {
    const row = rows.find((c) => c.id === connector);
    if (!row || busy) return;
    busy = connector; noteKind = ''; note = `Saving ${row.label}…`; paint();
    try {
      const j = await api(`/api/agents/${encodeURIComponent(r.slug)}/connections`, { method: 'POST', body: JSON.stringify({ connector, on: !row.on }) });
      if (!j || j.ok !== true) throw new Error((j && j.error) || 'not saved');
      adopt(j.connections);
      note = `Saved. ${row.label} is now ${rows.find((c) => c.id === connector).on ? 'on' : 'off'} for ${r.name}.`;
    } catch (e) { noteKind = 'bad'; note = `Not saved: ${e.message}. ${row.label} stays ${row.on ? 'on' : 'off'}.`; }
    busy = ''; paint();
  }
  paint();
  api(`/api/agents/${encodeURIComponent(r.slug)}/connections`).then((j) => {
    if (!alive) return;
    if (!j || j.ok !== true) throw new Error((j && j.error) || 'no answer');
    adopt(j.connections); saveable = j.saveable !== false; noteKind = '';
    note = saveable ? `Live from the host. ${rows.filter((c) => c.on).length} of ${rows.length} connections are on.`
      : `Read from Workstation: ${rows.filter((c) => c.on).length} of ${rows.length} connections are on, as ${r.name}'s definition sets them. Switching them from here is not wired on Workstation yet.`;
    paint();
  }).catch((e) => {
    if (!alive) return;
    saveable = false; noteKind = 'bad';
    note = `The host did not answer (${e.message}). This is the default list, every connection on. Changes cannot be saved until it answers.`;
    paint();
  });
  return () => { alive = false; };
}

const FOLDER_META = [
  { id: '', label: 'All Items', sub: 'Every folder' },
  { id: 'images', label: 'Images', sub: 'Headers & social cards' },
  { id: 'videos', label: 'Videos', sub: 'Reels, scripts & spoken' },
  { id: 'posts', label: 'Posts', sub: 'X, Instagram, FB & Stories' },
  { id: 'articles', label: 'Articles', sub: 'Newsletters, X Articles & research' }
];
const POST_TYPE_OPTIONS = [
  ['', 'All post types'],
  ['newsletter', 'AgentHub Newsletters'],
  ['x', 'X Posts & Threads'],
  ['x_article', 'X Articles'],
  ['instagram', 'Instagram Posts'],
  ['facebook', 'Facebook Posts'],
  ['story', 'Stories (IG / FB)'],
  ['script', 'Short Video Scripts'],
  ['newsletter_video', 'Spoken AgentHub Editions'],
  ['research', 'Research Dossiers & Digests']
];

function inferFolder(i) {
  if (i.folder) return i.folder;
  if (i.kind === 'image') return 'images';
  if (i.kind === 'video' || i.kind === 'voice') return 'videos';
  if (i.kind === 'post') return 'posts';
  if (i.kind === 'article' || i.kind === 'document') return 'articles';
  return 'articles';
}

function libraryItemHtml(i, r) {
  const url = i.shelf_url || i.url || '';
  const safeHref = /^https:\/\//i.test(url) ? url : '';
  const thumb = i.thumb_url && /^https:\/\//i.test(i.thumb_url)
    ? `<img class="ap-thumb" src="${esc(i.thumb_url)}" alt="" loading="lazy">`
    : '';
  const st = i.status || '';
  const stLabel = st === 'published' || st === 'sent' ? 'Published' : st === 'scheduled' ? 'Scheduled' : st === 'ready' ? 'Ready' : st ? 'Draft' : '';
  const typeLabel = i.post_type_label || i.post_type || i.kind || 'file';
  return `<li class="ap-card ap-item" data-item="${esc(i.name)}" data-folder="${esc(inferFolder(i))}" data-post-type="${esc(i.post_type || '')}">
    ${thumb}
    <div class="ap-card-body">
      <div class="ap-card-top">
        <span class="ap-badge">${esc(typeLabel)}</span>
        ${stLabel ? `<span class="ap-badge" data-st="${esc(st)}">${esc(stLabel)}</span>` : ''}
        <small style="opacity:.7">${esc(stampOf(i.created_at))}</small>
      </div>
      <b>${safeHref ? `<a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer">${esc(i.name)}</a>` : esc(i.name)}</b>
      ${i.preview ? `<div class="ap-preview">${esc(i.preview)}</div>` : ''}
      <small>Made by ${esc(i.maker || r.name)} · ${esc(sizeOf(i.bytes))}${i.home ? ` · ${esc(i.home)}` : ''}${safeHref ? ` · <a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ''}${i.piece_id ? ` · <a href="https://example.com)}" target="_blank" rel="noopener noreferrer">Open in Stack ↗</a>` : ''}</small>
    </div>
  </li>`;
}

/** Library page. Returns a destroy function. */
export function mountLibrary(host, id) {
  injectCss();
  const r = rosterFor(id);
  if (!r) { host.innerHTML = `<div class="ap-wrap"><p class="ap-note" data-k="bad">No agent called ${esc(id)}.</p></div>`; return () => {}; }
  let alive = true;
  let items = null; let err = '';
  let folder = ''; let kind = ''; let postType = ''; let statusFilter = '';
  let viewMode = 'folders'; // 'folders' | 'timeline'
  let sortBy = 'newest'; // 'newest' | 'oldest' | 'type' | 'post_type' | 'title'
  let query = '';
  const paint = () => {
    if (!alive) return;
    const all = items || [];
    const folderCounts = { '': all.length, images: 0, videos: 0, posts: 0, articles: 0 };
    all.forEach((i) => { const f = inferFolder(i); folderCounts[f] = (folderCounts[f] || 0) + 1; });

    const q = query.trim().toLowerCase();
    const shown = all.filter((i) => {
      if (folder && inferFolder(i) !== folder) return false;
      if (kind && i.kind !== kind && inferFolder(i) !== kind) return false;
      if (postType && (i.post_type || '') !== postType) return false;
      if (statusFilter) {
        const st = i.status || '';
        if (statusFilter === 'published' && st !== 'published' && st !== 'sent') return false;
        if (statusFilter === 'scheduled' && st !== 'scheduled' && st !== 'ready' && st !== 'approved') return false;
        if (statusFilter === 'draft' && st !== 'draft' && st !== 'drafting') return false;
      }
      if (q) {
        const hay = `${i.name || ''} ${i.preview || ''} ${i.post_type_label || ''} ${i.post_type || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    }).slice();

    shown.sort((a, b) => {
      if (sortBy === 'oldest') return Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0);
      if (sortBy === 'type') return inferFolder(a).localeCompare(inferFolder(b)) || (Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
      if (sortBy === 'post_type') return String(a.post_type || a.kind || '').localeCompare(String(b.post_type || b.kind || '')) || (Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
      if (sortBy === 'title') return String(a.name || '').localeCompare(String(b.name || ''));
      return Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0);
    });

    let listHtml = '';
    if (viewMode === 'timeline' && shown.length) {
      const groups = new Map();
      shown.forEach((i) => {
        const t = Date.parse(i.created_at || '');
        const key = Number.isFinite(t)
          ? new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
          : 'Undated';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(i);
      });
      listHtml = Array.from(groups.entries()).map(([dayLabel, grp]) =>
        `<div class="ap-tl-group"><div class="ap-tl-date">${esc(dayLabel)} · ${grp.length} item${grp.length === 1 ? '' : 's'}</div><ul class="ap-tl-list">${grp.map((i) => libraryItemHtml(i, r)).join('')}</ul></div>`
      ).join('');
    } else if (shown.length) {
      listHtml = `<ul class="ap-list">${shown.map((i) => libraryItemHtml(i, r)).join('')}</ul>`;
    }

    const body = err ? `<p class="ap-note" data-k="bad">The library is not connected yet (${esc(err)}). Its folder will be ${esc(r.library_dir)} on Workstation.</p>`
      : items === null ? '<p class="ap-note">Reading the library…</p>'
        : !all.length ? `<div class="ap-empty" data-empty>Nothing made yet. When ${esc(r.name)} makes a picture, video, post or article it lands here and on the Shelf.</div>`
          : !shown.length ? `<div class="ap-empty" data-empty>No items match the current folder or filter.</div>`
            : listHtml;

    const foldersBar = items && items.length ? `<div class="ap-folders" role="group" aria-label="Library folders">${FOLDER_META.map((f) =>
      `<button type="button" class="ap-folder" data-folder-btn="${esc(f.id)}" aria-pressed="${folder === f.id ? 'true' : 'false'}">
        <span class="ap-folder-top"><span>📁 ${esc(f.label)}</span><span class="ap-folder-cnt">${folderCounts[f.id] || 0}</span></span>
        <span class="ap-folder-sub">${esc(f.sub)}</span>
      </button>`).join('')}</div>` : '';

    const toolsBar = items && items.length ? `<div class="ap-tools">
      <button type="button" class="ap-btn" data-view-mode="folders" ${viewMode === 'folders' ? 'data-arm' : ''}>Folders View</button>
      <button type="button" class="ap-btn" data-view-mode="timeline" ${viewMode === 'timeline' ? 'data-arm' : ''}>Timeline View</button>
      <select class="ap-filter" aria-label="Filter by kind" data-kind>
        <option value="">All types</option>
        ${[['image', 'Images'], ['video', 'Videos'], ['post', 'Posts'], ['article', 'Articles'], ['voice', 'Voice'], ['document', 'Documents']].map(([k, lbl]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${lbl}</option>`).join('')}
      </select>
      <select class="ap-filter" aria-label="Filter by post type" data-post-type>
        ${POST_TYPE_OPTIONS.map(([v, lbl]) => `<option value="${v}" ${v === postType ? 'selected' : ''}>${lbl}</option>`).join('')}
      </select>
      <select class="ap-filter" aria-label="Filter by status" data-status>
        <option value="">All statuses</option>
        <option value="published" ${statusFilter === 'published' ? 'selected' : ''}>Published</option>
        <option value="scheduled" ${statusFilter === 'scheduled' ? 'selected' : ''}>Scheduled / Ready</option>
        <option value="draft" ${statusFilter === 'draft' ? 'selected' : ''}>Drafts</option>
      </select>
      <select class="ap-filter" aria-label="Sort items" data-sort>
        <option value="newest" ${sortBy === 'newest' ? 'selected' : ''}>Sort: Newest first</option>
        <option value="oldest" ${sortBy === 'oldest' ? 'selected' : ''}>Sort: Oldest first</option>
        <option value="type" ${sortBy === 'type' ? 'selected' : ''}>Sort: By folder (Images, Videos, Posts, Articles)</option>
        <option value="post_type" ${sortBy === 'post_type' ? 'selected' : ''}>Sort: By post type (Newsletter, X, IG, FB…)</option>
        <option value="title" ${sortBy === 'title' ? 'selected' : ''}>Sort: By title (A–Z)</option>
      </select>
      <input class="ap-input" type="search" placeholder="Search images, videos, posts, articles…" aria-label="Search library" data-search value="${esc(query)}">
    </div>` : '';

    host.innerHTML = `<div class="ap-wrap" data-panel="library" data-agent="${esc(r.slug)}">
      <h3>${esc(r.name)} · Library</h3>
      <p class="ap-note" data-count role="status">${items === null || err ? '' : `${shown.length} of ${all.length} items`} · ${esc(r.library_dir)} · <a href="https://example.com" target="_blank" rel="noopener noreferrer">Open the Shelf ↗</a></p>
      ${foldersBar}
      ${toolsBar}
      ${body}</div>`;

    host.querySelectorAll('[data-folder-btn]').forEach((b) => {
      b.onclick = () => { folder = b.getAttribute('data-folder-btn') || ''; paint(); };
    });
    host.querySelectorAll('[data-view-mode]').forEach((b) => {
      b.onclick = () => { viewMode = b.getAttribute('data-view-mode') || 'folders'; paint(); };
    });
    const selKind = host.querySelector('[data-kind]');
    if (selKind) selKind.onchange = () => { kind = selKind.value; paint(); };
    const selPt = host.querySelector('[data-post-type]');
    if (selPt) selPt.onchange = () => { postType = selPt.value; paint(); };
    const selSt = host.querySelector('[data-status]');
    if (selSt) selSt.onchange = () => { statusFilter = selSt.value; paint(); };
    const selSort = host.querySelector('[data-sort]');
    if (selSort) selSort.onchange = () => { sortBy = selSort.value; paint(); };
    const inpSearch = host.querySelector('[data-search]');
    if (inpSearch) {
      inpSearch.oninput = () => {
        query = inpSearch.value;
        const pos = inpSearch.selectionStart;
        paint();
        const nextInp = host.querySelector('[data-search]');
        if (nextInp) { nextInp.focus(); try { nextInp.setSelectionRange(pos, pos); } catch {} }
      };
    }
  };
  paint();
  api(`/api/agents/${encodeURIComponent(r.slug)}/library`).then((j) => {
    if (!alive) return;
    if (!j || j.ok !== true || !Array.isArray(j.items)) throw new Error((j && j.error) || 'no answer');
    items = j.items; err = ''; paint();
  }).catch((e) => { if (!alive) return; err = e.message || 'no answer'; items = null; paint(); });
  return () => { alive = false; };
}

// ── Schedule ──────────────────────────────────────────────────────────────────────────────────────────────────
const VERDICT_LABEL = { failed: 'Failed', stopped: 'Stopped', missing: 'Missing', skipped: 'Skipped', running: 'Running', ok: 'Active', never: 'Never run', off: 'Turned off' };
export const BAD_VERDICTS = ['failed', 'stopped', 'missing'];
const asIso = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? `${v.replace(' ', 'T')}Z` : v); // D1 datetime('now') is UTC without a zone
/** "today 6:30 PM (2 h ago)" style, honest about missing values. */
export function whenText(iso, { future = false } = {}) {
  const t = Date.parse(asIso(iso) || '');
  if (!Number.isFinite(t)) return null;
  const d = new Date(t); const now = new Date();
  const day = d.toDateString() === now.toDateString() ? 'today' : d.toDateString() === new Date(now.getTime() + 864e5).toDateString() ? 'tomorrow'
    : d.toDateString() === new Date(now.getTime() - 864e5).toDateString() ? 'yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const clock = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const mins = Math.round(Math.abs(t - Date.now()) / 60000);
  const span = mins < 60 ? `${mins} min` : mins < 2880 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} days`;
  return `${day} ${clock} (${future || t > Date.now() ? `in ${span}` : `${span} ago`})`;
}
export const ageText = (j) => (j.ageSec === null || j.ageSec === undefined ? 'Workstation has not said when it last looked.'
  : j.stale ? `Workstation last reported ${Math.round(j.ageSec / 60)} min ago, so this may be out of date (is the agent host running?).`
    : `Synced ${j.ageSec < 60 ? `${j.ageSec} s` : `${Math.round(j.ageSec / 60)} min`} ago.`);

/** One job, the same on a desk's Schedule tab and on the roll-up page. canRun: show Run now. agentHtml: the owner, already escaped. */
export function jobHtml(j, { canRun = false, agentHtml = '' } = {}) {
  const bad = BAD_VERDICTS.includes(j.verdict);
  const last = whenText(j.last_run); const next = whenText(j.next_run, { future: true });
  const nextWords = next ? `Next trigger ${next}` : j.kind === 'event_routine' ? 'Triggers automatically when an issue is published' : j.kind === 'service' ? 'Stays running (starts at logon)' : j.verdict === 'off' ? 'No next run: turned off' : 'No next run scheduled';
  const why = j.verdict === 'running' ? 'It is running now' : j.verdict === 'off' ? 'It is turned off' : 'Not available';
  return `<li class="ap-job" data-job="${esc(j.task)}" data-verdict="${esc(j.verdict)}" ${bad ? 'data-bad' : ''} ${j.verdict === 'skipped' ? 'data-warn' : ''}>
    <div class="ap-top"><span class="ap-pill" data-v="${esc(j.verdict)}">${esc(VERDICT_LABEL[j.verdict] || j.verdict)}</span>
      <span class="ap-name">${esc(j.task)}${agentHtml ? ` <small class="ap-owner">· ${agentHtml}</small>` : ''}</span>
      ${canRun ? `<button type="button" class="ap-btn" data-run="${esc(j.task)}" ${j.can_run ? '' : `disabled title="${esc(why)}"`}>Run now</button>` : ''}</div>
    <div class="ap-what">${esc(j.what || '')}</div>
    <div class="ap-words">${esc(j.words || '')}</div>
    ${Array.isArray(j.log_tail) && j.log_tail.length ? `<pre aria-label="Last lines of its log">${esc(j.log_tail.join('\n'))}</pre>` : ''}
    <div class="ap-when">${last ? `Last run ${esc(last)}` : 'Has not run yet'} · ${esc(nextWords)}</div></li>`;
}

function plannedPostHtml(p) {
  const st = p.state || 'drafting';
  const stLabel = st === 'sent' ? 'Published' : st === 'scheduled' ? 'Scheduled' : st === 'approved' ? 'Approved' : st === 'ready' ? 'Ready for review' : 'Drafting';
  const when = whenText(p.scheduled_for, { future: st !== 'sent' }) || stampOf(p.scheduled_for);
  const thumb = p.image_url && /^https:\/\//i.test(p.image_url) ? `<img class="ap-thumb" src="${esc(p.image_url)}" alt="" loading="lazy">` : '';
  return `<li class="ap-card" data-planned="${esc(p.id)}">
    ${thumb}
    <div class="ap-card-body">
      <div class="ap-card-top">
        <span class="ap-badge">${esc(p.kind_label || p.kind)}</span>
        <span class="ap-badge" data-st="${esc(st)}">${esc(stLabel)}</span>
        <small style="opacity:.75">${esc(st === 'sent' ? `Published ${when}` : `Scheduled / Due ${when}`)}</small>
      </div>
      <b><a href="${esc(p.url || `https://example.com`)}" target="_blank" rel="noopener noreferrer">${esc(p.title)}</a></b>
      ${p.preview ? `<div class="ap-preview">${esc(p.preview)}</div>` : ''}
      <small><a href="https://example.com)}" target="_blank" rel="noopener noreferrer">Open in Stack ↗</a> · <a href="https://example.com" target="_blank" rel="noopener noreferrer">Open Planner ↗</a></small>
    </div>
  </li>`;
}

export const tapHtml = (c) => {
  let host = c.arg;
  try { host = new URL(c.arg).hostname; } catch { /* a job name */ }
  const what = c.kind === 'run' ? `Run now: ${c.arg}` : `Sign in: ${host}`;
  const state = c.status === 'pending' ? 'Waiting for Workstation to pick it up…' : c.status === 'claimed' ? 'Workstation is doing it…' : c.result || (c.status === 'done' ? 'Done.' : 'Failed.');
  return `<div class="ap-tap" data-s="${esc(c.status)}"><b>${esc(what)}</b> · ${esc(whenText(c.created_at) || '')}<br>${esc(state)}</div>`;
};

/** Run now with a second tap to confirm (4 s), so a stray touch never starts a job. Calls after(job) once sent. */
export function wireRun(host, slugOf, setNote, after) {
  host.querySelectorAll('[data-run]').forEach((b) => {
    b.onclick = async () => {
      const job = b.dataset.run;
      const slug = typeof slugOf === 'function' ? slugOf(b) : slugOf;
      if (!b.hasAttribute('data-arm')) {
        b.setAttribute('data-arm', ''); b.textContent = 'Tap again to run';
        setTimeout(() => { if (b.isConnected && b.hasAttribute('data-arm')) { b.removeAttribute('data-arm'); b.textContent = 'Run now'; } }, 4000);
        return;
      }
      b.removeAttribute('data-arm'); b.disabled = true; b.textContent = 'Asking…';
      try {
        const j = await api(`/api/agents/${encodeURIComponent(slug)}/schedule/run`, { method: 'POST', body: JSON.stringify({ job }) });
        if (!j || j.ok !== true) throw new Error((j && j.error) || 'not sent');
        setNote(`Started ${job}${j.already ? ' (it was already running)' : ''}. Its result shows here when it finishes.`, '');
      } catch (e) { setNote(`Not started: ${e.message}.`, 'bad'); }
      after(job);
    };
  });
}

/** Schedule page: the jobs/routines this agent owns + planned posts/issues. Returns a destroy function. */
export function mountSchedule(host, id) {
  injectCss();
  const r = rosterFor(id);
  if (!r) { host.innerHTML = `<div class="ap-wrap"><p class="ap-note" data-k="bad">No agent called ${esc(id)}.</p></div>`; return () => {}; }
  let alive = true; let data = null; let err = ''; let note = ''; let noteKind = ''; let fast = 0;
  let postFilter = 'all'; // 'all' | 'upcoming' | 'published'
  const setNote = (t, k) => { note = t; noteKind = k; paint(); };
  const paint = () => {
    if (!alive) return;
    const jobs = data ? data.jobs : [];
    const planned = data && Array.isArray(data.planned_posts) ? data.planned_posts : [];
    const filteredPosts = planned.filter((p) => {
      if (postFilter === 'upcoming') return p.state !== 'sent';
      if (postFilter === 'published') return p.state === 'sent';
      return true;
    });
    const bad = jobs.filter((j) => BAD_VERDICTS.includes(j.verdict)).length;
    const owned = (r.schedule || []).map((j) => j.task);
    const routinesHtml = !jobs.length
      ? `<div class="ap-empty" data-empty>No scheduled jobs belong to ${esc(r.name)}. A job shows here once the agent's Agent Core definition names it.</div>`
      : `<div class="ap-sec-title"><span>Regularly Triggered Routines (${jobs.length})</span><a class="ap-note" style="margin:0" href="https://example.com" target="_blank" rel="noopener">Open in Hub ↗</a></div>
         <ul class="ap-list">${jobs.map((j) => jobHtml(j, { canRun: true })).join('')}</ul>`;
    const postsHtml = planned.length
      ? `<div class="ap-sec-title"><span>Schedule of Planned Posts &amp; Issues (${filteredPosts.length} of ${planned.length})</span>
           <span style="display:flex;gap:6px">
             <button type="button" class="ap-btn" style="min-height:30px;padding:0 10px;font-size:12px" data-pf="all" ${postFilter === 'all' ? 'data-arm' : ''}>All</button>
             <button type="button" class="ap-btn" style="min-height:30px;padding:0 10px;font-size:12px" data-pf="upcoming" ${postFilter === 'upcoming' ? 'data-arm' : ''}>Planned / In Flight</button>
             <button type="button" class="ap-btn" style="min-height:30px;padding:0 10px;font-size:12px" data-pf="published" ${postFilter === 'published' ? 'data-arm' : ''}>Published</button>
           </span>
         </div>
         <ul class="ap-list">${filteredPosts.map(plannedPostHtml).join('')}</ul>`
      : '';
    const body = err ? `<p class="ap-note" data-k="bad">The schedule is not available (${esc(err)}).${owned.length ? ` ${esc(r.name)} owns: ${esc(owned.join(', '))}.` : ''}</p>`
      : !data ? '<p class="ap-note">Reading the schedule…</p>'
        : `${postsHtml}${routinesHtml}`;
    const taps = data && data.commands && data.commands.length ? `<div class="ap-taps"><h4>Recent Run now taps</h4>${data.commands.map(tapHtml).join('')}</div>` : '';
    host.innerHTML = `<div class="ap-wrap" data-panel="schedule" data-agent="${esc(r.slug)}">
      <h3>${esc(r.name)} · Schedule</h3>
      <p class="ap-note" data-fresh ${data && data.stale ? 'data-k="bad"' : ''}>${data ? `${esc(ageText(data))} ${jobs.length} routine${jobs.length === 1 ? '' : 's'}${planned.length ? ` · ${planned.length} scheduled/recent post${planned.length === 1 ? '' : 's'}` : ''}${bad ? `, ${bad} need${bad === 1 ? 's' : ''} attention` : ''}. ` : ''}<a href="#/schedule">Every agent's jobs</a></p>
      ${note ? `<p class="ap-note" data-note role="status" ${noteKind ? `data-k="${noteKind}"` : ''}>${esc(note)}</p>` : ''}
      ${body}${taps}</div>`;
    wireRun(host, r.slug, setNote, () => { fast = 12; load(); });
    host.querySelectorAll('[data-pf]').forEach((b) => {
      b.onclick = () => { postFilter = b.getAttribute('data-pf') || 'all'; paint(); };
    });
  };
  const load = () => api(`/api/agents/${encodeURIComponent(r.slug)}/schedule`).then((j) => {
    if (!alive) return;
    if (!j || j.ok !== true || !Array.isArray(j.jobs)) throw new Error((j && j.error) || 'no answer');
    data = j; err = ''; paint();
  }).catch((e) => { if (!alive) return; err = e.message || 'no answer'; paint(); });
  paint(); load();
  // Every 30 s; every 5 s for a minute after a Run now so the result lands without a reload.
  let tick = 0;
  const timer = setInterval(() => { tick++; if (fast > 0) { fast--; load(); } else if (tick % 6 === 0) load(); }, 5000);
  return () => { alive = false; clearInterval(timer); };
}

// ── Browser ───────────────────────────────────────────────────────────────────────────────────────────────────
const SIGNIN_LABEL = { likely: 'Likely signed in', unknown: 'Unknown' };
/** One https address, or null (Workstation and the hub check again). A bare "x.com/login" gets https:// in front. */
export function cleanSigninUrl(raw) {
  let v = String(raw || '').trim();
  if (v && !/^[a-z][a-z0-9+.-]*:/i.test(v)) v = `https://${v}`;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && u.hostname.includes('.') ? u.href : null; } catch { return null; }
}

/** Browser page: the agent's own hidden Chrome profile on Workstation. Returns a destroy function. */
export function mountBrowser(host, id) {
  injectCss();
  const r = rosterFor(id);
  if (!r) { host.innerHTML = `<div class="ap-wrap"><p class="ap-note" data-k="bad">No agent called ${esc(id)}.</p></div>`; return () => {}; }
  let alive = true; let data = null; let err = ''; let note = ''; let noteKind = ''; let fast = 0; let draft = '';
  const paint = () => {
    if (!alive) return;
    const sites = data && Array.isArray(data.sites) ? data.sites : null;
    const body = err ? `<p class="ap-note" data-k="bad">The browser profile is not available (${esc(err)}).</p>`
      : !data ? '<p class="ap-note">Reading the browser profile from Workstation…</p>'
        : `${data.note ? `<p class="ap-note" ${sites === null ? 'data-k="bad"' : ''}>${esc(data.note)}</p>` : ''}
          ${sites && sites.length ? `<ul class="ap-list">${sites.map((s) => `<li class="ap-row" data-site="${esc(s.site)}"><div><b>${esc(s.site)}</b>
            <small>${esc(s.words)} · ${Number(s.cookies) || 0} cookie${s.cookies === 1 ? '' : 's'}${s.last_used ? ` · last used ${esc(whenText(s.last_used) || '')}` : ''}</small></div>
            <span class="ap-pill" data-v="${esc(s.signed_in)}">${esc(SIGNIN_LABEL[s.signed_in] || s.signed_in)}</span></li>`).join('')}</ul>` : ''}`;
    const taps = data && data.commands && data.commands.length ? `<div class="ap-taps"><h4>Recent sign-in requests</h4>${data.commands.map(tapHtml).join('')}</div>` : '';
    host.innerHTML = `<div class="ap-wrap" data-panel="browser" data-agent="${esc(r.slug)}">
      <h3>${esc(r.name)} · Browser</h3>
      <p class="ap-note">${esc(r.name)}'s own Chrome on Workstation, hidden while the agent works. The sites below hold cookies in it. "Likely signed in" shows only where a known login cookie is there; otherwise it says unknown. Passwords are never handed to the agent.</p>
      <p class="ap-note" data-fresh ${data && data.stale ? 'data-k="bad"' : ''}>${data ? `${esc(ageText(data))}${data.profile ? ` Profile: ${esc(data.profile)}` : ''}${data.in_use ? ' · open right now' : ''}` : ''}</p>
      <form class="ap-form" data-signin novalidate><input class="ap-input" name="url" type="url" inputmode="url" autocomplete="off" placeholder="https://x.com/login" aria-label="Site to sign in to" value="${esc(draft)}">
        <button type="submit" class="ap-btn">Sign in to a site</button></form>
      <p class="ap-note">Opens a Chrome window on Workstation's screen with ${esc(r.name)}'s profile at that address. Sign in there, then close the window; the login stays in the agent's profile.</p>
      ${note ? `<p class="ap-note" data-note role="status" ${noteKind ? `data-k="${noteKind}"` : ''}>${esc(note)}</p>` : ''}
      ${body}${taps}</div>`;
    const f = host.querySelector('[data-signin]');
    const input = f.querySelector('input');
    input.oninput = () => { draft = input.value; };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const url = cleanSigninUrl(input.value);
      if (!url) { note = 'Type one https web address, for example https://x.com/login.'; noteKind = 'bad'; paint(); return; }
      const b = f.querySelector('button'); b.disabled = true; b.textContent = 'Asking…';
      try {
        const j = await api(`/api/agents/${encodeURIComponent(r.slug)}/browser/signin`, { method: 'POST', body: JSON.stringify({ url }) });
        if (!j || j.ok !== true) throw new Error((j && j.error) || 'not sent');
        note = `Asked Workstation to open ${new URL(url).hostname} in ${r.name}'s browser. The window appears on Workstation within a few seconds.`; noteKind = ''; draft = '';
      } catch (e2) { note = `Not sent: ${e2.message}.`; noteKind = 'bad'; }
      fast = 12; paint(); load();
    };
  };
  const typing = () => host.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
  const load = () => api(`/api/agents/${encodeURIComponent(r.slug)}/browser`).then((j) => {
    if (!alive) return;
    if (!j || j.ok !== true) throw new Error((j && j.error) || 'no answer');
    data = j; err = '';
    if (!typing()) paint();
  }).catch((e) => { if (!alive) return; err = e.message || 'no answer'; if (!typing()) paint(); });
  paint(); load();
  let tick = 0;
  const timer = setInterval(() => { tick++; if (fast > 0) { fast--; load(); } else if (tick % 12 === 0) load(); }, 5000);
  return () => { alive = false; clearInterval(timer); };
}

/** Every standard page, for desks that build their own nav (Fieldagent, CARL, the all-agents sheet). */
export const PANELS = Object.freeze([
  { id: 'schedule', label: 'Schedule', mount: mountSchedule },
  { id: 'browser', label: 'Browser', mount: mountBrowser },
  { id: 'connections', label: 'Connections', mount: mountConnections },
  { id: 'library', label: 'Library', mount: mountLibrary },
]);
export const PANEL_IDS = PANELS.map((p) => p.id);
export function mountPanel(which, host, id) {
  const p = PANELS.find((x) => x.id === which);
  return p ? p.mount(host, id) : () => {};
}

/** The standard pages in the shape agent-desk's `pages` array takes. */
export function panelPages(id) {
  return PANELS.map((p) => ({ id: p.id, label: p.label, icon: PANEL_ICONS[p.id], render: (host) => p.mount(host, id) }));
}

/** The panel styles, for the roll-up page (views/schedule.js). */
export const injectPanelCss = () => injectCss();
