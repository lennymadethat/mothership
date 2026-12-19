import { sessionContextLabel } from '../session-context.js';
// Agent Core slice 41 (LK1): the build-session chat mounts THE chat shell's header pieces: the helm chip carries
// Fieldagent's memory bar (steps at 80 and 95 percent of the real Core line, 'Wrapping up' and 'Fresh · part N'
// instead of a dead full bar), and the wrap notes use the bridge's own words (rollover.js WRAPPING_STATUS).
import { mountShellChrome, memoryState, WRAPPING_WORDS } from '../chat-shell.js?v=7';
import { enrich } from '../chat-rich.js?v=3';
import { getProviderLogoSvg } from '../provider-marks.js?v=4';
import { bindComposerDraft } from '../composer-draft.js?v=2';
import { canonModelId, reconcileModels, reconcileProviders, PROVIDER_CLI } from '../registry.js?v=1';
// A chip's state words, and the background upload finishing after he came back (2026-10-24).
const attState = (a, doneWord) => (a.done ? doneWord : a.lost ? ' · not attached, tap to pick again' : a.failed ? ' · failed' : a.waiting ? ' · still uploading' : ` · ${a.pct || 0}%`);
function upgradeWaiting(attachments, files) {
  let changed = false;
  for (const f of files || []) {
    const a = f && f.id && attachments.find((x) => x.id === f.id);
    if (!a || !a.waiting) continue;
    if (f.state === 'done' && f.path) Object.assign(a, { done: true, waiting: false, path: f.path, size: f.size || a.size, pct: 100 });
    else if (f.state === 'failed' || f.state === 'lost') Object.assign(a, { waiting: false, failed: f.state === 'failed', lost: f.state === 'lost' });
    else continue;
    changed = true;
  }
  return changed;
}
// Sessions list + chat-first Claude Code view (the centerpiece).
import * as aloudChat from '../aloud-chat.js?v=8';
import { mediaHtml, withoutMediaEmbeds, installMediaHandlers } from '../chat-media.js';
import {
  S, api, req, send, on, nav, toast, sheet, confirmSheet, esc, md, fmtAgo, fmtBytes, speak, isUnread, markRead,
  applySessionTheme, getSessionThemeId, themeChipHtml, openChatThemePicker,
  getChatFontScale, stepChatFontScale, applyChatFontScale, CHAT_FONT_SCALES,
  getSpeakEngineFor, setSpeakEngineFor,
  getSpeakRate, openSpeedPicker, toggleSpeakPause, seekSpeak,
  isSpeakLoaded, isSpeakPaused, onSpeakState,
  getKokoroVoiceFor, setKokoroVoiceFor,
  speakEngineLabel, speakTierSummary, ensureSpeakTierPrefs,
  getQuickReplyMode, setQuickReplyMode, clearQuickReplySurfaces, SPEAK_TIERS,
  mergeKokoroCatalog, kokoroSample,
  isAppSession, workSessions, appSessions, sessionListRoute,
  forgetSession, rememberSession, leaveSession, switchMachine,
} from '../app.js';
import { watchCarl, carlNow, carlRowHtml, paintCarlRow, injectCarlCss } from '../carl-desk.js?v=321';
import { injectChatLook, wireReveal, wireActsTap, enterChat, adoptMetaLines, metaHtml as detailsHtml, setMeta, yesEcho, YES_WORDS, summariesOn, setSummaries, foldReply, extractPlainEnglish, liftPlainEnglish, actNote, micHtml, wireMic } from '../chat-look.js?v=8';

let unsubs = [];
installMediaHandlers({ pauseSpeech: () => {
  aloudChat.pauseForMedia();
  if (isSpeakLoaded() && !isSpeakPaused()) toggleSpeakPause();
} });
const replySource = (key, row) => (row.role === 'assistant' || row.kind === 'done') && !row.soft && row.ok !== false ? {machine:S.machine, sessionId:key, sourceId:String(row.runId || ''), sourceText:row.text || row.error || '', origin:'collected-output', at:row.finishedAt || row.ts} : null;
const mediaMarkdown = (text, attachments, source = null) => md(withoutMediaEmbeds(text, attachments), source);
function mountReplyMedia(root, attachments) {
  if (!root || root.querySelector(':scope > .chat-media')) return;
  const html = mediaHtml(attachments);
  if (html) root.insertAdjacentHTML('beforeend', html);
}
function createMediaDraft(input) {
  const panel = sheet(`<h2>Create in this chat</h2><p class="sub muted">Describe what you want. Your agent will use its available tools and attach the finished result here.</p>
    <div class="stack"><button class="btn" data-create="an image">Image</button><button class="btn" data-create="a video">Video</button><button class="btn" data-create="an audio clip">Audio</button></div>`);
  panel.el.querySelectorAll('[data-create]').forEach(button => { button.onclick = () => {
    const kind = button.dataset.create;
    input.value = `Create ${kind}: ${input.value || ''}`;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    panel.close(); input.focus();
  }; });
}
let agoTimer = null;
const freshKeys = new Set(); // session keys whose NEXT send starts a fresh Claude context
const txCache = new Map();
const txCacheKey = (key) => `ms_tx_cache_v1:${key}`;
function loadTxCache(key) {
  if (txCache.has(key)) return txCache.get(key);
  try {
    const raw = localStorage.getItem(txCacheKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.transcript)) {
      txCache.set(key, parsed);
      return parsed;
    }
  } catch {}
  return null;
}
function saveTxCache(key, r) {
  if (!r || !Array.isArray(r.transcript)) return;
  const full = {
    transcript: r.transcript.slice(-200),
    carlSent: Array.isArray(r.carlSent) ? r.carlSent : [],
    busy: !!r.busy,
  };
  txCache.set(key, full);
  try {
    const slim = full.transcript.slice(-40).map((t) => (t && Array.isArray(t.tools) ? {
      ...t,
      tools: t.tools.slice(0, 20).map((x) => ({ name: x?.name || x })),
    } : t));
    localStorage.setItem(txCacheKey(key), JSON.stringify({ transcript: slim, carlSent: full.carlSent.slice(-20), busy: full.busy }));
  } catch {}
}
function txSig(r) {
  if (!r || !Array.isArray(r.transcript)) return '';
  const tx = r.transcript;
  const last = tx[tx.length - 1];
  const cs = r.carlSent || [];
  return `${tx.length}:${last?.ts || ''}:${last?.role || ''}:${(last?.text || '').length}:${r.busy ? 1 : 0}:${cs.length}:${cs[cs.length - 1]?.ts || ''}`;
}
const cleanup = () => {
  unsubs.forEach((u) => u()); unsubs = [];
  if (agoTimer) { clearInterval(agoTimer); agoTimer = null; }
  // Never keep a stream pointer into a destroyed chat DOM — re-entry would
  // write deltas into a detached node while the live bubble stayed empty.
  stream = null;
  document.getElementById('app')?.classList.remove('wide', 'chat-immersive');
  const tb = document.getElementById('tabbar');
  if (tb) tb.hidden = false;
};

export function destroy() { cleanup(); }

const DASH_VIEWS = new Set(['list', 'compact']);
const setViewMode = (v) => {
  try {
    localStorage.setItem('ms_sview', v);
    if (DASH_VIEWS.has(v)) localStorage.setItem('ms_sdash', v);
  } catch {}
};
const dashView = () => {
  try {
    const v = localStorage.getItem('ms_sdash');
    if (v === 'compact') return v;
    return 'list';
  } catch { return 'list'; }
};
// Grid (and its Tiles/Chips/Text picker) was deleted 2026-10-23 — a saved 'grid' reads as List.
const currentView = () => {
  try {
    const v = localStorage.getItem('ms_sview') || 'list';
    return v === 'grid' ? 'list' : v;
  } catch { return 'list'; }
};
// Swipe view is a phone gesture surface; on a desktop it's just a two-wide Pro
// that fights the mouse (Lenny 2026-08-19: "totally remove it, desktop only").
const isDesktopWide = () => { try { return matchMedia('(min-width: 1100px)').matches; } catch { return false; } };

export function render(el, params) {
  if (params[0]) return renderChat(el, decodeURIComponent(params[0]));
  const mode = currentView();
  if (mode === 'pro') return renderPro(el, 'grid');
  if (mode === 'swipe') return isDesktopWide() ? renderList(el) : renderPro(el, 'swipe');
  renderList(el);
}

const remount = (el) => { cleanup(); el.innerHTML = ''; render(el, []); };

const viewSegHtml = () => {
  const saved = currentView();
  // A saved 'swipe' pref renders as List on desktop — light the List button.
  const mode = (saved === 'swipe' && isDesktopWide()) ? 'list' : saved;
  const swipeBtn = isDesktopWide() ? '' : `<button data-v="swipe" class="${mode === 'swipe' ? 'active' : ''}">⇆ Swipe</button>`;
  return `
  <div class="seg" id="viewSeg">
    <button data-v="list" class="${mode === 'list' ? 'active' : ''}">☰ List</button>
    <button data-v="compact" class="${mode === 'compact' ? 'active' : ''}">≡ Names</button>
    <button data-v="pro" class="${mode === 'pro' ? 'active' : ''}">⊞ Pro</button>
    ${swipeBtn}
  </div>`;
};

const wireViewSeg = (el) => {
  el.querySelectorAll('#viewSeg button').forEach((b) => b.onclick = () => {
    if (DASH_VIEWS.has(b.dataset.v)) setViewGroup('');
    setViewMode(b.dataset.v);
    remount(el);
  });
};

/* ── session groups (dashboard boxes; Pro/Swipe scope) ──
   Live in localStorage AND hub KV. pruneGroups used to save [] whenever
   draw() ran before the snapshot arrived — every phone reopen wiped the boxes. */
const groupsKey = () => `ms_sess_groups:${S.machine || '_'}`;
const groupsBakKey = () => `ms_sess_groups_bak:${S.machine || '_'}`;
const VIEW_GROUP_SS = 'ms_view_group';
const groupStamp = (g) => Number(g?.updatedAt || g?.createdAt || 0);
/* A session key belongs to one box. Phone + desktop each created their own
   ids, hub merge unioned them, and the grid drew ME+IMPORTANT / two RIRs. */
const exclusiveGroups = (groups) => {
  if (!Array.isArray(groups) || groups.length < 2) return groups || [];
  const ranked = groups
    .map((g, i) => ({ g, i, t: groupStamp(g) }))
    .sort((a, b) => b.t - a.t || b.i - a.i);
  const claimed = new Set();
  const kept = new Map();
  for (const { g, i } of ranked) {
    const orig = [...new Set(g.keys || [])].filter(Boolean);
    const keys = orig.filter((k) => !claimed.has(k));
    // Stale twin lost its chats to a newer box — don't leave a 1-tile husk.
    if (!keys.length || (keys.length < orig.length && keys.length < 2)) continue;
    keys.forEach((k) => claimed.add(k));
    kept.set(i, keys.length === orig.length && keys.every((k, n) => k === orig[n])
      ? g
      : { ...g, keys });
  }
  return groups.map((_, i) => kept.get(i)).filter(Boolean);
};
const normalizeGroups = (raw) => {
  if (!Array.isArray(raw)) return [];
  return exclusiveGroups(
    raw.filter((g) => g && typeof g.id === 'string' && Array.isArray(g.keys) && g.keys.length),
  );
};
const loadGroups = () => {
  try {
    const stored = JSON.parse(localStorage.getItem(groupsKey()) || '[]');
    let raw = normalizeGroups(stored);
    if (!raw.length) {
      const bak = normalizeGroups(JSON.parse(localStorage.getItem(groupsBakKey()) || '[]'));
      if (bak.length) raw = bak;
    }
    if (groupsFingerprint(raw) !== groupsFingerprint(Array.isArray(stored) ? stored : [])) {
      saveGroupsLocal(raw);
    }
    return raw;
  } catch { return []; }
};
const saveGroupsLocal = (groups) => {
  try {
    const payload = JSON.stringify(groups);
    localStorage.setItem(groupsKey(), payload);
    if (groups.length) localStorage.setItem(groupsBakKey(), payload);
  } catch {}
};
let hubGroupsFor = '';
let hubPutTimer = 0;
const pushGroupsToHub = (groups) => {
  const machine = S.machine;
  if (!machine) return;
  clearTimeout(hubPutTimer);
  hubPutTimer = setTimeout(() => {
    api('/api/prefs/sess-groups', {
      method: 'PUT',
      body: JSON.stringify({ machine, groups }),
    }).catch(() => {});
  }, 280);
};
const saveGroups = (groups) => {
  saveGroupsLocal(groups);
  pushGroupsToHub(groups);
};
const groupsFingerprint = (groups) => JSON.stringify(
  (groups || []).map((g) => [g.id, g.name, [...(g.keys || [])].sort()]),
);
const mergeGroupLists = (local, remote) => {
  const byId = new Map();
  for (const g of remote || []) byId.set(g.id, g);
  for (const g of local || []) {
    const prev = byId.get(g.id);
    if (!prev || (g.updatedAt || g.createdAt || 0) >= (prev.updatedAt || prev.createdAt || 0)) {
      byId.set(g.id, g);
    }
  }
  return exclusiveGroups([...byId.values()]);
};
const hydrateGroupsFromHub = async () => {
  const machine = S.machine;
  if (!machine || hubGroupsFor === machine) return false;
  try {
    const r = await api(`/api/prefs/sess-groups?machine=${encodeURIComponent(machine)}`);
    hubGroupsFor = machine;
    const remote = normalizeGroups(r.groups);
    const local = loadGroups();
    if (!remote.length) {
      if (local.length) pushGroupsToHub(local);
      return false;
    }
    if (!local.length) {
      saveGroupsLocal(remote);
      return true;
    }
    const merged = mergeGroupLists(local, remote);
    if (groupsFingerprint(merged) === groupsFingerprint(local)) {
      if (groupsFingerprint(merged) !== groupsFingerprint(remote)) pushGroupsToHub(merged);
      return false;
    }
    saveGroupsLocal(merged);
    if (groupsFingerprint(merged) !== groupsFingerprint(remote)) pushGroupsToHub(merged);
    return true;
  } catch { return false; }
};
const pruneGroups = (sessions) => {
  const cur = loadGroups();
  // Empty list = snapshot not here yet (or machine offline). Never write that.
  if (!sessions || !sessions.length) return cur;
  const live = new Set(sessions.map((s) => s.key));
  const next = cur
    .map((g) => ({ ...g, keys: (g.keys || []).filter((k) => live.has(k)) }))
    .filter((g) => g.keys.length > 0);
  if (groupsFingerprint(next) !== groupsFingerprint(cur)) saveGroups(next);
  return next;
};
const findGroup = (id) => loadGroups().find((g) => g.id === id) || null;
const findGroupFor = (key) => loadGroups().find((g) => (g.keys || []).includes(key)) || null;
const groupedKeySet = (groups) => {
  const out = new Set();
  for (const g of groups || []) for (const k of g.keys || []) out.add(k);
  return out;
};
const newGroupId = () => `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
const setViewGroup = (id) => {
  try {
    if (id) sessionStorage.setItem(VIEW_GROUP_SS, id);
    else sessionStorage.removeItem(VIEW_GROUP_SS);
  } catch {}
};
const getViewGroupId = () => {
  try { return sessionStorage.getItem(VIEW_GROUP_SS) || ''; } catch { return ''; }
};
const getViewGroup = () => {
  const id = getViewGroupId();
  return id ? findGroup(id) : null;
};
const pullKeysFromGroups = (keys, groups) => {
  const drop = new Set(keys);
  return (groups || [])
    .map((g) => ({ ...g, keys: (g.keys || []).filter((k) => !drop.has(k)) }))
    .filter((g) => g.keys.length > 0);
};
const createGroup = (name, keys) => {
  const now = Date.now();
  const groups = pullKeysFromGroups(keys, loadGroups());
  groups.push({
    id: newGroupId(),
    name: String(name || '').trim() || 'Group',
    keys: [...new Set(keys)],
    createdAt: now,
    updatedAt: now,
  });
  saveGroups(groups);
};
const renameGroup = (id, name) => {
  const n = String(name || '').trim();
  if (!n) return;
  saveGroups(loadGroups().map((g) => (g.id === id ? { ...g, name: n, updatedAt: Date.now() } : g)));
};
const dissolveGroup = (id) => {
  saveGroups(loadGroups().filter((g) => g.id !== id));
  if (getViewGroupId() === id) setViewGroup('');
};
const addKeysToGroup = (id, keys) => {
  let groups = pullKeysFromGroups(keys, loadGroups());
  groups = groups.map((g) => (
    g.id === id ? { ...g, keys: [...new Set([...(g.keys || []), ...keys])], updatedAt: Date.now() } : g
  ));
  saveGroups(groups);
};
const suggestGroupName = (sessions) => {
  const names = (sessions || []).map((s) => String(s.name || '').trim()).filter(Boolean);
  if (names.length < 2) return '';
  const firsts = names.map((n) => n.split(/\s+/)[0]);
  if (firsts[0] && firsts[0].length >= 2 && firsts.every((w) => w.toLowerCase() === firsts[0].toLowerCase())) {
    return firsts[0];
  }
  return '';
};
const openNameSheet = ({ title, initial, saveLabel, onSave }) => {
  const s = sheet(`
    <h2>${esc(title)}</h2>
    <div class="field"><label>Name</label>
      <input id="gName" value="${esc(initial || '')}" placeholder="Ops, AgentHub, WORK…" autocomplete="off">
    </div>
    <div class="actions">
      <button class="btn ghost" id="gCancel">Cancel</button>
      <button class="btn" id="gSave">${esc(saveLabel || 'Save')}</button>
    </div>`);
  const input = s.el.querySelector('#gName');
  const go = () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    s.close();
    onSave(name);
  };
  s.el.querySelector('#gCancel').onclick = s.close;
  s.el.querySelector('#gSave').onclick = go;
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
  setTimeout(() => { input.focus(); input.select(); }, 40);
};

const tilePipHtml = ({ busy, unread }) => {
  if (busy) return '<span class="sess-tile-pip running" title="running"></span>';
  if (unread) return '<span class="sess-tile-pip unread" title="new reply"></span>';
  return '';
};
// Compact named chips inside a group. span = outer grid columns.
// 2 members sit side by side (not a skinny 1-col stack). Never span 2 tile-rows.
const groupPack = (n) => {
  const count = Math.max(1, n | 0);
  if (count <= 1) return { cols: 1, rows: 1, span: 2 };
  if (count <= 2) return { cols: 2, rows: 1, span: 2 };
  if (count <= 4) return { cols: 2, rows: 2, span: 2 };
  if (count <= 6) return { cols: 2, rows: 3, span: 2 };
  if (count <= 9) return { cols: 3, rows: 3, span: 2 };
  return { cols: 3, rows: Math.ceil(count / 3), span: 2 };
};

const scopedWorkSessions = () => {
  const all = workSessions();
  const g = getViewGroup();
  if (!g) return all;
  const byKey = new Map(all.map((s) => [s.key, s]));
  const members = (g.keys || []).map((k) => byKey.get(k)).filter(Boolean);
  return members.length ? members : all;
};

const liveOtherMachine = () => (S.machines || []).find((m) => m.online && m.name !== S.machine) || null;
const offlineEmptyHtml = () => {
  const live = liveOtherMachine();
  if (live) {
    return `<div class="empty"><div class="big">🛸</div>${esc(S.machine || 'This machine')} is offline — no sessions here.<br>
      <button type="button" class="btn" id="switchLive" style="margin-top:12px">Open ${esc(live.name)}</button></div>`;
  }
  return '<div class="empty"><div class="big">🛸</div>Machine offline — sessions appear when the bridge connects.</div>';
};
const wireOfflineSwitch = (root) => {
  root?.querySelector('#switchLive')?.addEventListener('click', () => {
    const live = liveOtherMachine();
    if (live) switchMachine(live.name);
  });
};
let machinesRefreshAt = 0;
const maybeRefreshMachines = (redraw) => {
  if (S.online) return;
  const now = Date.now();
  if (now - machinesRefreshAt < 8000) return;
  machinesRefreshAt = now;
  api('/api/machines').then((r) => {
    S.machines = r.machines || [];
    if (liveOtherMachine()) redraw?.();
  }).catch(() => {});
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Content-filter / hard-fail paint (v1.8.8): stream text often said "writing now"
// while ok=false — never look like ✓ success when the turn died.
const isContentFilterErr = (e) => /content.?filter|output blocked by content|blocked by content filtering/i.test(String(e || ''));
const looksFalseSuccess = (text, err) => {
  if (isContentFilterErr(err)) return true;
  if (!String(err || '').trim()) return false;
  return /writing (now|the)|let me write|i'?ll write|starting the|on it\.|writing the actual|i keep saying/i.test(String(text || ''));
};
// Inverse: agy (and similar) can return ok=false + "unable to read the target file"
// after a full successful answer (late tool Read glitch). Don't red-banner those.
// Seen on Harvestor Harry: full Operator Recap + vault write + /events, then
// red "✗ Failed — agy: ERROR — unable to read…" while History Log Status: OK.
// Also covers older transcripts where softPromote never ran on the bridge.
const SOFT_TOOL_ERR_RE = /unable to read the target file|could not read (?:the )?file|file not found|ENOENT|no such file or directory|path does not exist|is not a valid file|target file|no such file/i;
const HARVEST_RECAP_RE = /operator (?:ingest |harvest )?recap|history log status|vault path|sharpest takeaways|\*\*video title\*\*|chosen lens/i;
const isSoftToolFalseFail = (text, err, softPromote) => {
  if (softPromote) return true;
  const t = String(text || '').trim();
  const e = String(err || '');
  // Soft tool noise after a real answer — text body is the truth.
  if (t.length >= 80 && e && SOFT_TOOL_ERR_RE.test(e)) return true;
  // Harvest recaps that already say history/vault landed — never red-fail on soft noise.
  if (t.length >= 200 && HARVEST_RECAP_RE.test(t)) {
    if (!e) return false; // clean success is turnSucceeded via ok, not soft-fail
    if (/not authenticated|quota|rate.?limit|billing|content.?filter|output blocked/i.test(e)) return false;
    // Any non-hard error after a full harvest recap = late tool glitch, not product fail.
    return true;
  }
  // Long complete deliverable + soft tool noise (non-harvest agents).
  if (t.length >= 400
    && /## |### |vault_page|routed projects/i.test(t)
    && e
    && SOFT_TOOL_ERR_RE.test(e)) {
    return true;
  }
  return false;
};
const isHardFail = (ok, soft, text, err, softPromote) =>
  ok === false && !soft && !isSoftToolFalseFail(text, err, softPromote);
const turnSucceeded = (ok, soft, text, err, softPromote) =>
  ok === true || soft === true || isSoftToolFalseFail(text, err, softPromote);
/** Meta chip for soft-promoted wins (agy late Read after harvest etc.) — never red. */
const softWinChipHtml = (softPromote, text, err) =>
  (softPromote || isSoftToolFalseFail(text, err, softPromote))
    ? '<span class="chip green">✓ finished</span>'
    : '';
const failBannerHtml = (err) =>
  `<div class="fail-banner"><strong>✗ Failed</strong> — ${esc(String(err || 'failed').slice(0, 180))}</div>`;
const failBubbleHtml = (text, err) => {
  const body = String(text || '').trim();
  const banner = failBannerHtml(err);
  if (looksFalseSuccess(body, err) && body) {
    return `${banner}<div class="fail-misleading">Stream text looked like progress — the turn actually failed.</div>${md(body)}`;
  }
  return banner + (body ? md(body) : md(String(err || 'failed')));
};
async function waitWsReady() {
  while (!S.wsReady) {
    await sleep(1000);
  }
}
async function reqWithRetry(type, payload, timeoutMs = 25000, maxRetries = 10) {
  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      await waitWsReady();
      return await req(type, payload, timeoutMs);
    } catch (e) {
      attempt++;
      if (attempt >= maxRetries) throw e;
      await sleep(Math.min(5000, 1000 * attempt));
    }
  }
}

// chunked file upload phone/desktop → machine (shared by chat + pro panels)
async function uploadToMachine(file, onPct) {
  const begin = await reqWithRetry('upload.begin', { name: file.name, size: file.size });
  try {
    const CHUNK = 192 * 1024; // ~256 KB as base64, safely under the 1 MiB WS message cap
    for (let off = 0; off < file.size; off += CHUNK) {
      const bytes = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      await reqWithRetry('upload.chunk', { uploadId: begin.uploadId, offset: off, data: btoa(bin) }, 30000);
      onPct?.(Math.min(99, Math.round(((off + CHUNK) / (file.size || 1)) * 100)));
    }
    return await reqWithRetry('upload.end', { uploadId: begin.uploadId }); // {path, size}
  } catch (e) {
    req('upload.abort', { uploadId: begin.uploadId }).catch(() => {});
    throw e;
  }
}
const attachPreamble = (paths) =>
  `[Attached files — uploaded to this machine, read them from these paths:\n${paths.map((p) => `- ${p}`).join('\n')}]\n\n`;

// composer drafts survive navigation — saved per machine+session as you type,
// restored on return, cleared when the message actually sends (or is confirmed
// accepted). Never resurrect a prompt the bridge already took.
const composerDrafts = new WeakMap();
const scrubGhostDraft = (key, sentText, inputEl, at = 0) => composerDrafts.get(inputEl)?.acceptedPrompt(sentText, at);
// His own line, everywhere a session chat draws one: his words in his bubble - or, for the echo of his
// "Yes, do it" tap on a decision card (chat-look.js yesEcho), one short line with the action in its details
// and never the tags (Lenny, 2026-10-22). `pending` = this page just sent it and the bridge has not echoed it
// yet: the bubble is on the page at once, quieter, with "Sending" in its details.
const userMsgHtml = (text, { pending = false } = {}) => {
  const y = yesEcho(text);
  if (y) return `<div class="msg user mu-yes"><div class="bubble">${esc(YES_WORDS)}${detailsHtml([`Yes to: ${y.action}`])}</div><div class="meta-line">${copyBtnHtml(y.action)}</div></div>`;
  return `<div class="msg user"${pending ? ' data-pending' : ''}><div class="bubble">${esc(text)}${pending ? detailsHtml(['Sending…']) : ''}</div><div class="meta-line">${copyBtnHtml(text)}</div></div>`;
};
const setDeliveryReceipt = (row, receipt = {}) => {
  if (!row) return;
  row.dataset.queueId = receipt.queueId || '';
  row.querySelector('.delivery-status')?.remove();
  const label = ({ uncertain: 'Interrupted - check it, then Retry or ✕', capacity: 'Waiting for an AI with room - retries every 10 min' })[receipt.state]
    || (receipt.queued ? 'Received - waiting to run' : 'Received');
  row.insertAdjacentHTML('beforeend', `<div class="delivery-status meta-line">${label}</div>`);
};
// Plain words for a held request (bridge 1.9.121: held work never blocks
// the messages behind it; a plain failure is final and never sits here).
const QT_STATE = { uncertain: 'Interrupted, may have partly run', capacity: 'No AI had room, retries every 10 min' };
const syncDeliveryReceipts = (root, items) => {
  for (const row of root.querySelectorAll('.msg.user[data-queue-id]')) {
    if (row.dataset.queueId) {
      const item = items.find(q=>q.id===row.dataset.queueId);
      setDeliveryReceipt(row, {queueId:row.dataset.queueId, queued:!!item, state:item?.state});
    }
  }
};
function createQueueManager(queueTray, key, scroll) {
  let queueItems = [];
  const editQueueItem = (id) => {
    const it = queueItems.find((x) => x.id === id);
    if (!it) return;
    const s = sheet(`
      <h2>Edit queued message</h2>
      <div class="field"><label>Runs when the live turn finishes</label>
        <textarea id="qeText" rows="5" style="width:100%;min-height:110px;border-radius:8px;padding:10px;font:inherit">${esc(it.prompt || '')}</textarea>
      </div>
      <div class="actions">
        <button class="btn ghost" id="qeCancel">Cancel</button>
        <button class="btn" id="qeSave">Save</button>
      </div>`);
    s.el.querySelector('#qeCancel').onclick = s.close;
    const ta = s.el.querySelector('#qeText');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    s.el.querySelector('#qeSave').onclick = async () => {
      const prompt = ta.value.trim();
      if (!prompt) return toast('Empty prompt', 'err');
      try {
        const r = await req('queue.edit', { sessionKey: key, itemId: id, prompt });
        queueItems = r.items || [];
        drawQueueTray();
        s.close();
        toast('Queue updated', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    };
  };

  const drawQueueTray = () => {
    syncDeliveryReceipts(scroll, queueItems);
    if (!queueItems.length) {
      queueTray.hidden = true;
      queueTray.innerHTML = '';
      return;
    }
    queueTray.hidden = false;
    queueTray.innerHTML = `
      <details><summary class="qt-title">${queueItems.some(it => it.state && it.state !== 'waiting') ? 'Needs a look' : 'Waiting to run'} (${queueItems.length}) - manage</summary>
      <div class="qt-head">
        <button type="button" class="qt-clear" title="Clear queue (keep live run)">clear</button>
      </div>
      <div class="qt-list">${queueItems.map((it) => `
        <div class="qt-item" data-qid="${esc(it.id)}">
          <span class="qt-text" title="Tap to edit">${esc(it.prompt || '')}</span>
          ${it.state && it.state !== 'waiting' ? `<span class="qt-state">${esc(QT_STATE[it.state] || it.state)}${it.reason ? ` (${esc(it.reason)})` : ''}</span><button type="button" class="qt-retry">Retry</button>` : ''}
          <button type="button" class="qt-edit" title="Edit before run">✎</button>
          <button type="button" class="qt-x" title="Remove">✕</button>
        </div>`).join('')}</div></details>`;
    queueTray.querySelector('.qt-clear').onclick = async () => {
      try {
        await req('queue.clear', { sessionKey: key });
        queueItems = [];
        drawQueueTray();
      } catch (e) { toast(e.message, 'err'); }
    };
    queueTray.querySelectorAll('.qt-item').forEach((row) => {
      const qid = row.dataset.qid;
      row.querySelector('.qt-text').onclick = () => editQueueItem(qid);
      row.querySelector('.qt-edit').onclick = () => editQueueItem(qid);
      const retry = row.querySelector('.qt-retry');
      if (retry) retry.onclick = async () => {
        const item = queueItems.find(it => it.id === qid);
        if (item?.state === 'uncertain' && !confirm('This request was interrupted. Check whether its external actions already completed. Retry the request after reviewing those results?')) return;
        try {
          const r = await req('queue.retry', { sessionKey: key, itemId: qid, reviewed: item?.state === 'uncertain' });
          queueItems = r.items || []; drawQueueTray();
        } catch (e) { toast(e.message, 'err'); }
      };
      row.querySelector('.qt-x').onclick = async () => {
        try {
          const r = await req('queue.cancel', { sessionKey: key, itemId: qid });
          queueItems = r.items || [];
          drawQueueTray();
        } catch (e) { toast(e.message, 'err'); }
      };
    });
  };
  return { set(items) { queueItems = items || []; drawQueueTray(); }, refresh: drawQueueTray };
}
const sessionStamp = (t) => {
  const provider = t.provider || t.timing?.provider;
  const model = t.model || t.timing?.model;
  const providerName = ({ anthropic: 'Claude', anthropiccredits: 'Claude (API Credits from Sub)', codex: 'Codex', grok: 'Grok', antigravity: 'Antigravity', opencode: 'OpenCode', muse: 'Muse' })[provider] || provider;
  const duration = t.durationMs ?? t.timing?.helm_ms;
  const bits = [];
  if (t.ts) bits.push(new Date(t.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  if (model) bits.push(model);
  if (providerName) bits.push(providerName);
  if (duration != null) bits.push(`${(duration / 1000).toFixed(1)} s answer`);
  if (t.cost != null) bits.push(`$${Number(t.cost).toFixed(4)} API equiv.`);
  if (provider && !['openai', 'gemini'].includes(provider)) bits.push('Subscription');
  return bits.map(esc).join(' · ');
};
const carlSentHtml = (text, ts, truncated = false) => actNote(`<b>Carl sent:</b> ${esc(text || '')}${truncated ? '…' : ''}`, ts ? esc(fmtAgo(ts)) : '');
const withCarlSends = (r) => [
  ...(r.transcript || []),
  ...(r.carlSent || []).map(x => ({ role: 'carl-sent', text: x.text, ts: x.ts, truncated: x.truncated })),
].sort((a, b) => (new Date(a.ts).getTime() || Number(a.ts) || 0) - (new Date(b.ts).getTime() || Number(b.ts) || 0));
// A timed-out socket reply does not prove that a send failed: the bridge may
// already have queued it. Check its durable transcript before offering Retry.
async function acceptedAfterTimeout(key, text, since) {
  try {
    const r = await req('session.transcript', { key }, 15000);
    return !!r?.transcript?.some(t => t.role === 'user' && t.text === text && (new Date(t.ts).getTime() || Number(t.ts) || 0) >= since - 3000);
  } catch { return false; }
}
// A busy card echoes its accepted queue entry before the RPC reply. Resolve from
// that receipt so a slow response cannot turn an accepted message into Retry.
async function sendToSession(key, text, fresh) {
  const receiptKey = `ms_pending_request:${key}`;
  let pending;
  try { pending = JSON.parse(localStorage.getItem(receiptKey) || 'null'); } catch {}
  const requestId = pending?.text === text ? pending.id : crypto.randomUUID();
  try { localStorage.setItem(receiptKey, JSON.stringify({ id: requestId, text })); } catch {}
  let off = () => {};
  const queued = new Promise((resolve) => {
    off = on('claude.event', (m) => {
      const ev = m.ev || {};
      if (m.key === key && ev.kind === 'user' && ev.text === text && ev.queueId === requestId) {
        resolve({ ok: true, queued: !!ev.queued, id: ev.queueId, position: ev.position });
      }
    });
  });
  try {
    const result = await Promise.race([req('claude.send', { sessionKey: key, prompt: text, fresh: fresh || undefined, requestId }, 60000), queued]);
    try { localStorage.removeItem(receiptKey); } catch {}
    // 2026-10-27: the bridge echoes his line (claude.event user, with this requestId) BEFORE it replies,
    // and for a send that starts at once that echo says queued:false with no runId. The old check read
    // that as "Send not confirmed" and put a message that was already running back in the box.
    // Accepted = the bridge stored it under our id: an echo, a runId, a queue slot or a duplicate.
    return { ...result, accepted: result.ok === true && !!(result.runId || result.id) };
  } finally { off(); }
}
// The line under a composer for a send that really failed ("Didn't send ... Tap to retry"); a tap runs `retry`.
const sendNoteFor = (input) => (msg, retry) => {
  const host = input.parentElement;
  let n = host.parentElement.querySelector(':scope > .mu-send-note, :scope > .mu-send-note');
  if (!n) n = host.previousElementSibling && host.previousElementSibling.classList.contains('mu-send-note') ? host.previousElementSibling : null;
  if (!msg) { if (n) n.remove(); return; }
  if (!n) { n = document.createElement('small'); n.className = 'mu-send-note'; n.setAttribute('role', 'status'); host.before(n); }
  n.textContent = msg;
  n.onclick = () => { n.remove(); if (retry) retry(); };
};
// The bridge echoed a prompt this page sent: its pending bubble becomes the real one (else a new line goes in).
const settlePending = (list, text) => {
  const i = list.findIndex((x) => x.text === text && x.el.isConnected);
  if (i < 0) return false;
  const { el } = list.splice(i, 1)[0];
  el.removeAttribute('data-pending');
  setMeta(el.querySelector('.bubble'), []);
  return el;
};

// Spoken pack — free on-device TTS (see app.js speak).
// 🔈 glance = short recap; 🔊 walk = decision brief; 📖 full = word-for-word helm;
// 🔉/🎧 = second brain. Bridge upgrades glance/walk when dual recap lands;
// fallbacks use the END of the reply (wrap-up), not the scene-setting open.
const plainText = (t) => { const d = document.createElement('div'); d.innerHTML = md(t); return (d.textContent || '').replace(/\s+/g, ' ').trim(); };
const extractiveTail = (t, minFill, maxLen) => {
  const p = plainText(t);
  const sentences = p.match(/[^.!?]+[.!?]+(?=\s|$)/g);
  if (!sentences?.length) return p.slice(-maxLen).trim();
  let out = '';
  while (sentences.length && out.length < minFill) out = `${sentences.pop().trim()} ${out}`;
  return out.trim().slice(0, maxLen);
};
const fallbackRecap = (t) => extractiveTail(t, 140, 320);
// Lenny's standing rule puts a fenced `PLAIN ENGLISH: ...` block at the end of
// every substantive reply — that block is what the Aloud orb reads.
const plainEnglishOf = (t) => aloudChat.extractPlainEnglish(t);
// Summaries only (chat-look.js, 2026-10-22): every finished reply in a thread folds to its
// plain-English block (a row Aloud mode already collapsed, a failed one or a live one is left alone).
function foldRowsIn(scroll) {
  if (!scroll) return;
  scroll.querySelectorAll('.msg.ai').forEach((row) => {
    if (row.classList.contains('pe-collapsed')) {
      // Aloud mode displays .pe-text while its original bubble is hidden. Keep the
      // same swipe stamp beside the visible summary, including saved replies.
      const summary = row.querySelector(':scope > .pe-text');
      const source = row.querySelector(':scope > .bubble > .mu-meta');
      if (summary && source) {
        summary.classList.add('mu-row');
        const current = summary.querySelector(':scope > .mu-meta');
        if (!current) summary.insertAdjacentHTML('beforeend', source.outerHTML);
        else if (current.innerHTML !== source.innerHTML) current.innerHTML = source.innerHTML;
      }
      return;
    }
    if (row.classList.contains('fail') || row.querySelector('.bubble.streaming')) return;
    const copy = row.querySelector(':scope > .meta-line .copybtn');
    foldReply(row, copy ? extractPlainEnglish(copy.dataset.copy || '') : '', { metaFrom: row.querySelector(':scope > .bubble') });
  });
}
const fallbackWalk = (t) => extractiveTail(t, 520, 900);
// Five spoken outcomes — each maps to SPEAK_TIERS / its own voice pick.
const SPEAK_META = {
  glance: { icon: '🔈', title: 'Summary — short recap' },
  walk: { icon: '🔊', title: 'Long summary — walk brief' },
  full: { icon: '📖', title: 'Full reply — word for word' },
  opinionGlance: { icon: '🔉', title: 'Second brain — short summary' },
  opinion: { icon: '🎧', title: 'Second brain — full opinion' },
};
// Full speak payloads live here — not in data-say attributes (Android WebView
// and long second-brain opinions were truncating HTML attrs → 1–2 sentences only).
let speakIdSeq = 0;
const speakTexts = new Map();
const putSpeakText = (text) => {
  const id = `s${++speakIdSeq}`;
  speakTexts.set(id, String(text || ''));
  // Cap map growth on forever-chats
  if (speakTexts.size > 400) {
    const drop = speakTexts.size - 300;
    let n = 0;
    for (const k of speakTexts.keys()) {
      speakTexts.delete(k);
      if (++n >= drop) break;
    }
  }
  return id;
};
const setBtnSpeak = (btn, text) => {
  if (!btn) return;
  const id = btn.dataset.sid || putSpeakText(text);
  if (!btn.dataset.sid) btn.dataset.sid = id;
  speakTexts.set(btn.dataset.sid, String(text || ''));
};
const speakBtnHtml = (say, voice = 'glance') => {
  if (!say) return '';
  const m = SPEAK_META[voice] || SPEAK_META.glance;
  const id = putSpeakText(say);
  return `<button type="button" class="speakbtn speak-${voice}" data-voice="${voice}" data-icon="${m.icon}" data-sid="${id}" title="${m.title}">${m.icon}</button>`;
};
/** 🔈 glance + 🔊 walk + 📖 full under an assistant reply, then transport. */
const speakBtnsHtml = (text, pack = {}) => {
  const glance = pack.glance || fallbackRecap(text || '');
  const walk = pack.walk || fallbackWalk(text || '') || glance;
  const full = pack.full || plainText(text || '');
  return `${speakBtnHtml(glance, 'glance')}${speakBtnHtml(walk, 'walk')}${speakBtnHtml(full, 'full')}${aloudBtnHtml(text, walk, full)}${transportHtml()}`;
};

/** The Aloud orb — reads the reply's PLAIN ENGLISH block (else the walk brief,
    else the whole thing) in the floating right-side dock: blue orb + karaoke.
    Desktop only; CSS hides it below the breakpoint. */
const aloudBtnHtml = (text, walk, full) => {
  const say = plainEnglishOf(text) || walk || full || '';
  if (!say) return '';
  const id = putSpeakText(say);
  return `<button type="button" class="aloudbtn" data-sid="${id}" title="Read aloud — orb + karaoke"><span class="aloud-orb-ico"></span></button>`;
};

/* ── transport: play/pause · back 15s · speed ──
   One shared player drives every message (only one thing reads at a time), so
   these are rendered per-row but all act on the same audio. They stay visible
   when idle and simply do nothing rather than appearing/disappearing under the
   thumb, which would move the copy button around mid-tap. Live state is
   painted by paintTransport() via the app-level onSpeakState subscription. */
const transportHtml = () => {
  // Render CURRENT state, not a fixed default: rows are created while audio may
  // already be playing (each streamed message adds one), and a fresh row
  // showing ▶ mid-read would contradict the row above it.
  const live = isSpeakLoaded();
  const playing = live && !isSpeakPaused();
  return `<span class="speak-transport${live ? '' : ' idle'}" role="group" aria-label="Playback">
    <button type="button" class="trbtn tr-play${live ? ' live' : ''}" data-tr="play" title="Play / pause">${playing ? '⏸' : '▶'}</button>
    <button type="button" class="trbtn tr-back" data-tr="back" title="Back 15 seconds">⟲15</button>
    <button type="button" class="trbtn tr-rate" data-tr="rate" title="Playback speed">${getSpeakRate()}×</button>
  </span>`;
};

/** Repaint every transport row on the page from the shared player state. */
function paintTransport(st) {
  const state = st || { loaded: isSpeakLoaded(), paused: isSpeakPaused(), rate: getSpeakRate() };
  document.querySelectorAll('.speak-transport').forEach((row) => {
    const play = row.querySelector('.tr-play');
    const rate = row.querySelector('.tr-rate');
    if (play) {
      play.textContent = state.loaded && !state.paused ? '⏸' : '▶';
      play.classList.toggle('live', state.loaded);
    }
    if (rate) rate.textContent = `${state.rate}×`;
    row.classList.toggle('idle', !state.loaded);
  });
}

/** Delegated once per view — rows are re-rendered constantly as messages stream. */
function wireTransport(scope) {
  if (!scope || scope.dataset.trWired) return;
  scope.dataset.trWired = '1';
  scope.addEventListener('click', (e) => {
    const b = e.target.closest?.('.trbtn');
    if (!b || !scope.contains(b)) return;
    e.preventDefault();
    e.stopPropagation();
    if (b.dataset.tr === 'play') {
      if (!isSpeakLoaded()) {
        const host = b.closest('.meta-line');
        const start = host?.querySelector('.speakbtn[data-voice="full"]')
          || host?.querySelector('.speakbtn');
        if (start) { start.click(); return; }
        return toast('Tap 🔈 / 🔊 / 📖 first to start a read', '');
      }
      toggleSpeakPause();
    } else if (b.dataset.tr === 'back') {
      if (!isSpeakLoaded()) return;
      seekSpeak(-15);
    } else if (b.dataset.tr === 'rate') {
      openSpeedPicker(b);
      return; // popover owns its own close/outside-click; don't repaint over it
    }
    paintTransport();
  });
}
const applySpeakPack = (root, pack = {}) => {
  if (!root) return;
  if (pack.glance) {
    const b = root.querySelector('.speakbtn[data-voice="glance"]');
    if (b) setBtnSpeak(b, pack.glance);
  }
  if (pack.walk) {
    const b = root.querySelector('.speakbtn[data-voice="walk"]');
    if (b) setBtnSpeak(b, pack.walk);
  }
  if (pack.full) {
    const b = root.querySelector('.speakbtn[data-voice="full"]');
    if (b) setBtnSpeak(b, pack.full);
  }
};
const copyBtnHtml = (text) => text ? `<button class="copybtn" data-copy="${esc(text)}" title="Copy message">📋</button>` : '';
const wirePreBlocks = (scope) => {
  scope.querySelectorAll('.bubble pre, pre.cr-peek').forEach((pre) => {
    if (pre.querySelector('.pre-copy-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'pre-copy-btn';
    btn.type = 'button';
    btn.title = 'Copy content';
    btn.innerHTML = '📋 Copy';
    btn.onclick = async (e) => {
      e.stopPropagation();
      let codeText = '';
      if (pre.querySelector('code')) {
        codeText = pre.querySelector('code').textContent;
      } else {
        const clone = pre.cloneNode(true);
        clone.querySelector('.pre-copy-btn')?.remove();
        codeText = clone.textContent;
      }
      try {
        await navigator.clipboard.writeText(codeText);
        toast('Copied to clipboard', 'ok');
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = codeText;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          toast('Copied to clipboard', 'ok');
        } catch (err) {
          toast('Failed to copy to clipboard', 'err');
        }
      }
    };
    pre.appendChild(btn);
  });
};

const wireSpeak = (scope) => {
  scope.querySelectorAll('.speakbtn').forEach((b) => {
    if (b._wired) return; b._wired = 1;
    b.onclick = (e) => {
      e.stopPropagation();
      const text = (b.dataset.sid && speakTexts.get(b.dataset.sid)) || b.dataset.say || '';
      speak(text, b, { voice: b.dataset.voice || 'glance' });
    };
  });
  scope.querySelectorAll('.aloudbtn').forEach((b) => {
    if (b._wired) return; b._wired = 1;
    b.onclick = (e) => {
      e.stopPropagation();
      const text = (b.dataset.sid && speakTexts.get(b.dataset.sid)) || '';
      if (!text) return;
      import('../aloud-dock.js?v=5').then((m) => m.readInDock(text, { anchor: b.closest('.meta-line') || b.parentElement })).catch(() => {});
    };
  });
  scope.querySelectorAll('.copybtn').forEach((b) => {
    if (b._wired) return; b._wired = 1;
    b.onclick = async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        toast('Copied to clipboard', 'ok');
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = b.dataset.copy;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
          toast('Copied to clipboard', 'ok');
        } catch (err) {
          toast('Failed to copy to clipboard', 'err');
        }
      }
    };
  });
  liftPlainEnglish(scope);   // the plain-English fence reads as prose (chat-look.js), never a scrolling code box
  enrich(scope);             // chart and csv fences, styled tables (chat-rich.js); media cards are the bridge's
  wirePreBlocks(scope);
};

// ── liveness / decision / change-review helpers ──
const fmtElapsed = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}:${String(r).padStart(2, '0')}` : `0:${String(r).padStart(2, '0')}`;
};
const phaseLabel = (phase) => ({
  starting: 'starting',
  thinking: 'thinking',
  writing: 'writing',
  buffering: 'buffering',
  'handing-off': 'handing off',
  background: 'bg agents',
  idle: 'quiet',
}[phase] || 'still working');

// Pull paths out of tool_input previews (Write/Edit/etc.) for the change strip.
const extractPathsFromToolInput = (input) => {
  const s = typeof input === 'string' ? input : JSON.stringify(input || '');
  const out = [];
  const re = /(?:file_path|path|file|target|notebook_path)"?\s*[:=]\s*"([^"]{1,240})"/gi;
  let m;
  while ((m = re.exec(s))) {
    const p = m[1].replace(/\\\\/g, '\\');
    if (p && !out.includes(p)) out.push(p);
  }
  // bare Windows/Unix paths in JSON strings
  const re2 = /"((?:[A-Za-z]:\\|\/)[^"]{2,200})"/g;
  while ((m = re2.exec(s))) {
    const p = m[1];
    if (/\.[a-z0-9]{1,8}$/i.test(p) && !out.includes(p)) out.push(p);
  }
  return out.slice(0, 20);
};

// Heuristic decision chips: numbered / lettered options after a question.
// Hardened: fewer FPs (code blocks / prose lists), Yes/No for real binary questions,
// chips disabled after send (wireDecisionChips).
const extractDecisionOptions = (text) => {
  const t = String(text || '');
  if (t.length < 40 || t.length > 12000) return null;
  // Strip fenced code so we never chip on numbered code lines
  const noCode = t.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  const tail = noCode.slice(-2500);
  // Must look like a real ask — not a changelog or file list
  const asks = /\?/.test(tail)
    || /\b(pick one|choose one|which (one|option)|reply with|say\s+[\"']?yes|tap one|select one|your call|prefer)\b/i.test(tail);
  if (!asks) return null;

  // Binary Yes/No when the closing ask is clearly binary (no multi-option list).
  const lastQ = [...tail.matchAll(/([^.!?\n]{8,160}\?)\s*$/gm)].pop()?.[1] || '';
  const binaryQ = /\b(yes\s*\/\s*no|y\/n|do you want|should i|shall i|ok to|okay to|want me to|ready to|go ahead|ship it|proceed)\b/i.test(lastQ)
    || (/\?$/.test(lastQ.trim()) && /\b(yes|no)\b/i.test(lastQ) && !/^\s*\d/m.test(tail.slice(-400)));
  if (binaryQ && !/^\s*(?:\d{1,2}|[A-D])[\.\)]/m.test(tail.slice(-600))) {
    return ['Yes', 'No'];
  }

  const opts = [];
  for (const line of tail.split(/\r?\n/)) {
    // Require true numbered/lettered choices — not prose bullets like "- Fixed bug"
    const m = line.match(/^\s*(?:(?:\d{1,2}|[A-D])[\.\)\:]\s+)(.{2,100}?)\s*$/);
    if (!m) continue;
    const o = m[1].replace(/\*\*/g, '').replace(/[*_`]/g, '').trim();
    // Reject file paths, long URLs, pure code tokens
    if (/^[A-Za-z]:\\|^\//.test(o) || /^https?:\/\//i.test(o)) continue;
    if (o.length >= 2 && o.length <= 90 && !opts.includes(o)) opts.push(o);
  }
  // AskUserQuestion-style "label — description" only when framed as options
  if (opts.length < 2 && /\b(option|choose|pick|which)\b/i.test(tail)) {
    for (const line of tail.split(/\r?\n/)) {
      const m = line.match(/^\s*[-*•]\s+\*?\*?([A-Za-z][^*\n]{1,60})\*?\*?\s*[—–:]\s*.+\s*$/);
      if (!m) continue;
      const o = m[1].trim();
      if (o.length >= 2 && o.length <= 70 && !opts.includes(o)) opts.push(o);
    }
  }
  if (opts.length < 2 || opts.length > 8) return null;
  return opts.slice(0, 6);
};

const decisionChipsHtml = (opts) =>
  `<div class="decision-chips">${opts.map((o, i) =>
    `<button type="button" class="dchip" data-opt="${i}">${esc(o)}</button>`).join('')}</div>`;

// Parse paths out of git name-status / status lines for the change strip.
const filesFromDiffStat = (diffStat) => {
  const out = [];
  for (const line of String(diffStat || '').split(/\r?\n/)) {
    // name-status: M\tpath  |  A\tpath  |  status porcelain: M path
    let m = line.match(/^[AMDRC?!\s]{1,2}\t+(.+\S)\s*$/);
    if (!m) m = line.match(/^[AMDRC?!\s]{1,2}\s+(.+\S)\s*$/);
    if (!m) m = line.match(/^\s*(?:modified|new file|deleted|renamed):\s+(.+\S)\s*$/i);
    if (!m) continue;
    const p = m[1].replace(/\{.*=>\s*(.+)\}/, '$1').trim();
    if (p && !out.includes(p) && !/^\d+ files? changed/i.test(p)) out.push(p);
  }
  return out.slice(0, 20);
};

const changeReviewHtml = ({ files, diffStat }) => {
  const fromStat = filesFromDiffStat(diffStat);
  const all = [];
  for (const f of [...(files || []), ...fromStat]) {
    if (f && !all.includes(f)) all.push(f);
  }
  const fileBits = all.slice(0, 12).map((f) => {
    const base = String(f).replace(/\\/g, '/').split('/').pop() || f;
    return `<button type="button" class="chip mini blue cr-file" data-file="${esc(f)}" title="${esc(f)} — tap to inspect or steer">📄 ${esc(base)}</button>`;
  }).join('');
  const stat = diffStat
    ? `<pre class="cr-stat">${esc(String(diffStat).slice(0, 600))}</pre>` : '';
  if (!fileBits && !stat) return '';
  return `<div class="change-review"><div class="cr-head">Changes <span class="cr-hint">tap → inspect · steer</span></div><div class="cr-files">${fileBits}</div>${stat}</div>`;
};

/** 🔉 short + 🎧 full for second-brain notes (mirrors helm 🔈/🔊). */
const opinionSpeakBtnsHtml = (text) => {
  if (!text) return '';
  const full = plainText(text);
  if (!full) return '';
  const glance = fallbackRecap(full) || full.slice(0, 280);
  return `${speakBtnHtml(glance, 'opinionGlance')}${speakBtnHtml(full, 'opinion')}`;
};
const opinionHtml = ({ text, provider, ok, error }) => {
  const short = PROVIDER_SHORT[provider] || provider || 'brain';
  const body = ok === false
    ? `<p class="muted">${esc(error || 'opinion failed')}</p>`
    : md(text || '');
  const say = ok === false ? '' : (text || '');
  return `<div class="msg opinion">
    <div class="opinion-head">
      <span class="opinion-badge">◎ Second brain · ${esc(short)}</span>
      <span class="opinion-actions">${opinionSpeakBtnsHtml(say)} ${copyBtnHtml(text || error || '')}</span>
    </div>
    <div class="bubble opinion-bubble">${body}</div>
  </div>`;
};

const FEED_ICON = {
  tool: '🛠', vault: '📚', read: '👁', write: '✏️', shell: '⌨', api: '🔌',
  spend: '💸', hang: '⏳', run: '▶', stop: '◼', opinion: '◎', 'opinion.start': '◎',
};
const feedItemHtml = (it) => {
  const ico = FEED_ICON[it.kind] || '•';
  const label = it.label || it.name || it.kind || 'event';
  const sub = (it.vault && it.vault[0]) || (it.paths && it.paths[0]) || '';
  const kcls = String(it.kind || '').replace(/[^a-z0-9_-]/gi, '-');
  return `<div class="feed-item kind-${esc(kcls)}">
    <span class="feed-ico">${ico}</span>
    <div class="feed-body">
      <div class="feed-label">${esc(String(label).slice(0, 80))}</div>
      ${sub ? `<div class="feed-sub">${esc(String(sub).replace(/\\/g, '/').slice(-60))}</div>` : ''}
    </div>
    <span class="feed-ago">${fmtAgo(it.ts)}</span>
  </div>`;
};

// Mode prompts — named long system/mode texts; click copies to clipboard.
const FALLBACK_MODES = [
  { id: 'expert-coder', name: 'Expert Coder', emoji: '💻', text: 'You are an expert software engineer. Prefer small, correct diffs. Name root cause first. Match repo patterns.' },
  { id: 'web-designer', name: 'Web Designer', emoji: '🎨', text: 'You are a senior product designer for mobile-first dark UIs. Hierarchy, tap targets, restrained motion.' },
  { id: 'financial-expert', name: 'Financial Expert', emoji: '📈', text: 'You are a retail-investor research analyst. Facts vs opinion, no invented numbers, no hype. Education only.' },
  { id: 'ruthless-reviewer', name: 'Ruthless Reviewer', emoji: '🔪', text: 'Blunt reviewer. Correctness → security → UX → style. Prefer delete. If fine, one line and stop.' },
];
let modePromptsCache = null;
let modePromptsAt = 0;
async function loadModePrompts(force) {
  if (!force && modePromptsCache && Date.now() - modePromptsAt < 60_000) return modePromptsCache;
  try {
    const r = await req('prompts.list', {}, 8000);
    modePromptsCache = (r.prompts && r.prompts.length) ? r.prompts : FALLBACK_MODES;
  } catch {
    modePromptsCache = modePromptsCache || FALLBACK_MODES;
  }
  modePromptsAt = Date.now();
  return modePromptsCache;
}
async function copyModePrompt(p) {
  const text = String(p?.text || '').trim();
  if (!text) return toast('Empty prompt', 'err');
  try {
    await navigator.clipboard.writeText(text);
    toast('Prompt copied to clipboard', 'ok');
  } catch {
    // Fallback for older WebViews
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      toast('Prompt copied to clipboard', 'ok');
    } catch {
      toast('Copy blocked — open Settings → Mode prompts', 'err');
    }
  }
}

// Live pulse state for the session list (elapsed + phase + queue depth).
// Module-level so list/pro can read it without opening the chat.
const livePulse = new Map(); // key -> { startedAt, phase, queue }
const touchPulse = (key, patch) => {
  const cur = livePulse.get(key) || { startedAt: Date.now(), phase: 'starting', queue: 0 };
  Object.assign(cur, patch || {});
  if (!cur.startedAt) cur.startedAt = Date.now();
  livePulse.set(key, cur);
};
const clearPulse = (key) => { livePulse.delete(key); };
const pulseChipHtml = (key) => {
  const p = livePulse.get(key);
  if (!S.busy.has(key) && !(p?.queue > 0)) return null;
  if (S.busy.has(key)) {
    const elapsed = p?.startedAt ? fmtElapsed(Date.now() - p.startedAt) : '0:00';
    const phase = phaseLabel(p?.phase || 'thinking');
    const q = p?.queue > 0 ? ` · +${p.queue}` : '';
    return `<span class="chip amber pulse-chip">● ${elapsed} ${phase}…${q}</span>`;
  }
  return `<span class="chip amber pulse-chip">⏳ ${p.queue} queued</span>`;
};

// model + billing chips shared by list cards and pro banners
const modelLabel = (s) => (s.model || S.defaultModel || 'default').replace(/^claude-/, '');
// context meter + stitched-part ticks (bridge tracks usage per run; part
// counts the claude sessions rolled into this one continuous chat)
/** The shell's memory reading for a build session: the bridge's ctx against its Core line (ctx.line), the wrap state. */
export const sessionMemory = (s = {}) => {
  const c = s.ctx || null;
  const known = c && c.pct != null && Number.isFinite(Number(c.pct));
  const occ = c ? Math.max(Number(c.total) || 0, Number(c.used) || 0) : null;
  const line = c && c.line && Number(c.line.tokens) > 0 ? Number(c.line.tokens) : null;
  return memoryState({ tokens: line && !c.estimated && occ != null && (c.total != null || c.used != null) ? occ : null, line, pct: known ? Number(c.pct) : null, estimated: !!(c && c.estimated), part: s.part || 1, phase: s.wrapPhase || null });
};
const ctxChip = (s) => {
  const st = sessionMemory(s);
  const cls = st.step === 'hot' || st.step === 'failed' ? 'red' : st.step === 'warm' || st.step === 'wrapping' ? 'amber' : '';
  return `<span class="chip mini ${cls}" data-step="${st.step}" title="${esc(st.title)}">${esc(st.step === 'unknown' ? 'Context unknown' : st.label)}</span>`;
};
const partTicks = (s) => (s.part || 1) > 1
  ? `<span class="chip mini blue" title="conversation parts stitched into this one chat">⧉ ${s.part}</span>` : '';
const rolloverHtml = (part) =>
  `<div class="rollover">— 🧠 Fresh session · part ${(+part || 1)} · wrapped up with auto-wrap, the chat continues —</div>`;
const wrappingHtml = () => `<div class="rollover" data-wrapping>— 🧠 ${WRAPPING_WORDS} —</div>`;
const authChip = (s) => {
  // Non-Claude providers show a provider chip instead of the Anthropic billing chip.
  if ((s.provider || 'anthropic') !== 'anthropic') return providerChip(s);
  const a = s.auth || S.info?.auth;
  if (!a) return '<span class="chip mini" title="known after the next run">billing —</span>';
  return a === 'api'
    ? '<span class="chip mini blue" title="billed to the Anthropic API key">API</span>'
    : '<span class="chip mini green" title="runs on the claude.ai subscription">claude.ai</span>';
};

// ── LLM providers (the hub is model-agnostic) ──
// Short = UI label (logo + name only). Long labels retired — if tools exist they just work.
const PROVIDER_SHORT = {
  anthropic: 'Claude', anthropiccredits: 'Claude (Sub Credits)', codex: 'GPT', muse: 'Muse', grok: 'XAI', antigravity: 'Anti-Gravity',
  opencode: 'OpenCode', openai: 'OpenAI', gemini: 'Google', forever: 'Forever',
};
// Confirm sheets / titles only — never dumped into pickers.
const PROVIDER_LABEL = {
  anthropic: 'Claude', anthropiccredits: 'Claude (API Credits from Sub)', codex: 'GPT (ChatGPT)', muse: 'Meta (Muse)', grok: 'XAI (Grok)', antigravity: 'Anti-Gravity',
  opencode: 'OpenCode', openai: 'OpenAI (paid, via Workstation-llm-gate)',
  gemini: 'Google Gemini (paid, via Workstation-llm-gate)', forever: 'Forever (chat engine)',
};
// Static catalog so pickers never collapse to "Claude only" when providers.list
// fails or returns empty (empty-array cache was freezing the UI on one option).
const STATIC_PROVIDERS = [
  { id: 'anthropic', short: 'Claude', agentic: true },
  { id: 'anthropiccredits', short: 'Claude (Sub Credits)', agentic: true },
  { id: 'codex', short: 'GPT', agentic: true },
  { id: 'muse', short: 'Muse', agentic: true },
  { id: 'grok', short: 'XAI', agentic: true },
  { id: 'antigravity', short: 'Anti-Gravity', agentic: true },
  { id: 'opencode', short: 'OpenCode', agentic: true },
  { id: 'openai', short: 'OpenAI', metered: true },
  { id: 'gemini', short: 'Google', metered: true },
];
// Free silent-failover / auto-fallback chain only (money-guard — no Claude/metered).
// C2 (slice 9): the bridge now serves the live order as `info.failoverOrder`
// (hello + client.hello's snapshot reply — bridge.js's own FAILOVER_ORDER,
// which respects config.json.failoverOrder). This hand-typed list is now
// ONLY the fallback default for a bridge that predates that field, or before
// the first hello lands — it must not drift from bridge.js's own default,
// but nothing here reads it once the server has answered.
const FREE_FALLBACK_IDS = ['codex', 'muse', 'grok', 'antigravity', 'opencode'];
function failoverOrder() {
  const live = S.info?.failoverOrder;
  return Array.isArray(live) && live.length ? live : FREE_FALLBACK_IDS;
}
// Model menus (ms-v191): the BRIDGE serves every brain's list (live from the
// CLI where it can — grok cache, `agy models`, `opencode models`, Codex
// model/list — verified static elsewhere) in providers.list. The phone keeps
// NO hand-typed catalog any more: two copies (here + Settings) had drifted
// into wrong labels ("Opus 4.8" for an alias that ran Opus 5.5), dead ids
// (Grok 3, north-mini) and missing ones (Gemini 3.8). The last list seen is
// kept per device so the sheet is never empty while the bridge answers.
const CATALOG_KEY = 'ms_model_catalog';
const savedCatalog = () => { try { return JSON.parse(localStorage.getItem(CATALOG_KEY) || '{}') || {}; } catch { return {}; } };
const rememberCatalog = (provs) => {
  try {
    const cat = savedCatalog();
    for (const p of provs || []) if (p && p.id && Array.isArray(p.models) && p.models.length) cat[p.id] = { models: p.models, defaultModel: p.defaultModel || null, defaultEffort: p.defaultEffort || null };
    localStorage.setItem(CATALOG_KEY, JSON.stringify(cat));
  } catch { /* storage may be blocked */ }
};
// Agent Core slice 27 (check R2): the menus are the registry's, not the bridge's or a saved copy's. A floating
// alias (opus, sonnet[1m]) highlights the registry id it runs as (registry.js canonModelId); the bridge only
// supplies extras (efforts, window) for ids the registry already lists. Metered lanes with no CLI pass through.
const modelsFor = (pid) => {
  const live = (providersCache || []).find((x) => x.id === pid);
  const src = (live && Array.isArray(live.models) && live.models.length) ? live : savedCatalog()[pid];
  const served = (src && Array.isArray(src.models) && src.models.length) ? src.models : null;
  const models = PROVIDER_CLI[pid] ? reconcileModels(pid, served || []) : served;
  if (!models || !models.length) return [{ id: '', name: 'Default' }];
  const defId = (src && src.defaultModel) || null;
  const def = defId ? models.find((m) => m.id === defId) : null;
  const defName = def ? def.name : (pid === 'anthropic' ? 'Account default' : (defId || 'Default'));
  return [{ ...(def || {}), id: '', name: def ? `Default (${def.name})` : defName, defaultEffort: (src && src.defaultEffort) || (def && def.defaultEffort) || null }, ...models];
};
// Live usage from the bridge (Codex rate limits / Claude OAuth usage): "5h 26% · 7d 28%".
const usageText = (p) => {
  const u = p && p.usage;
  if (!u) return '';
  if (u.capped === true) return u.resetsAt ? `capped · resets ${new Date(u.resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'capped';
  const bits = [];
  if (u.pct5h != null) bits.push(`5h ${Math.round(u.pct5h)}%`);
  if (u.pct7d != null) bits.push(`7d ${Math.round(u.pct7d)}%`);
  if (u.extraUsage) bits.push('extra usage on');
  return bits.join(' · ');
};
const effortName = e => ({ none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' })[e] || e;
// Agentic providers are real CLIs (tools/vault/CLAUDE.md); the rest are REST
// conversation-fallbacks. Kept in sync with the bridge registry, and we also
// honor the live `agentic` flag from providers.list() so new ones auto-work.
const AGENTIC_PROVIDERS = new Set(['anthropic', 'anthropiccredits', 'codex', 'muse', 'grok', 'antigravity', 'opencode']);
const isAgentic = (id) => AGENTIC_PROVIDERS.has(id) || !!(providersCache || []).find((p) => p.id === id && p.agentic);
// Metered = bills real money per token (bought through the Workstation-llm-gate). These never auto-fire in
// the failover chain and are gated behind an "are you sure" confirm on manual pick.
const METERED_PROVIDERS = new Set(['openai', 'gemini']);
const isMetered = (id) => METERED_PROVIDERS.has(id) || !!(providersCache || []).find((p) => p.id === id && p.metered);
// Heavy = free in money, expensive in MACHINE (a provider that loads a local
// model into RAM/VRAM). Like metered, it never auto-fires and asks before a
// manual pick. The only one, Ollama ('local'), was removed 2026-09-18 when it
// was uninstalled from Workstation — the live `heavy` flag still drives this.
const HEAVY_PROVIDERS = new Set();
const isHeavy = (id) => HEAVY_PROVIDERS.has(id) || !!(providersCache || []).find((p) => p.id === id && p.heavy);
/** Shared "are you sure" for a manual pick of a heavy local-model provider. */
const confirmHeavy = (id) => confirmSheet({
  title: `${PROVIDER_SHORT[id] || id} loads a model into memory 🧠`,
  body: 'This provider loads a model into this machine’s memory and keeps it there. '
    + 'On a busy Workstation that can freeze the Mothership-Bridge. It costs no money — just memory. '
    + 'It is never used automatically; only if you choose it here. Use it anyway?',
  confirmText: 'Yes, load it', danger: false,
});
const isSubProvider = (id) => ['anthropic', 'anthropiccredits', 'codex', 'muse', 'grok', 'antigravity', 'opencode'].includes(id);
const provShort = (id) => PROVIDER_SHORT[id] || id;
// a visible chip whenever a session is NOT on Claude, so you always know who's flying
const providerChip = (s) => {
  const p = s.provider || 'anthropic';
  const helm = p !== 'anthropic'
    ? (() => {
      const kind = isAgentic(p) ? 'an agentic pilot (full tools + vault)' : 'a fallback pilot (no file/vault tools)';
      return `<span class="chip mini blue" title="this session is on ${esc(PROVIDER_LABEL[p] || p)} — ${kind}">🔀 ${esc(provShort(p))}</span>`;
    })()
    : '';
  const sb = s.secondBrain;
  const brain = sb
    ? `<span class="chip mini sb-on" title="Second brain on — opinion after each reply (${sb === true || sb === 'auto' ? 'auto' : provShort(sb)})">🧠 ${esc(sb === true || sb === 'auto' ? 'auto' : provShort(sb))}</span>`
    : '';
  if (!helm && !brain) return '';
  return `${helm}${helm && brain ? ' ' : ''}${brain}`;
};

/** Per-session second-brain picker — Off / Auto / LLM + nested models.
 *  Chat header: switch on/off · ⚙ opens this sheet. */
async function openSecondBrainPicker(key, { onChange } = {}) {
  const cur = S.sessions.find((x) => x.key === key) || {};
  const provs = await loadProviders({ force: !!S.online });
  const sb = cur.secondBrain;
  const sbVal = !sb || sb === false ? '' : (sb === true || sb === 'auto' ? 'auto' : String(sb));
  const sbModel = cur.secondBrainModel || '';
  const helm = cur.provider || 'anthropic';
  let expanded = (sbVal && sbVal !== 'auto') ? sbVal : null;

  const apply = async (v, model) => {
    try {
      await req('session.setsecondbrain', {
        key,
        secondBrain: v || false,
        model: v && v !== 'auto' ? (model || null) : null,
      });
      const live = S.sessions.find((x) => x.key === key);
      if (live) {
        live.secondBrain = v || false;
        live.secondBrainModel = (v && v !== 'auto') ? (model || null) : null;
      }
      const who = !v ? 'off' : (v === 'auto' ? 'auto' : `${PROVIDER_SHORT[v] || v}${model ? ` · ${model}` : ''}`);
      toast(v ? `Second brain → ${who}` : 'Second brain off', 'ok');
      s.close();
      if (typeof onChange === 'function') onChange();
    } catch (err) { toast(err.message, 'err'); }
  };

  const paint = () => {
    const top = `
      <button type="button" class="sb-pick ${sbVal === '' ? 'on' : ''}" data-v="">Off — no second opinion</button>
      <button type="button" class="sb-pick ${sbVal === 'auto' ? 'on' : ''}" data-v="auto">Auto — best free alternate ≠ helm</button>`;
    let body = '';
    for (const p of provs) {
      const same = p.id === helm;
      const active = sbVal === p.id;
      const models = modelsFor(p.id);
      const open = expanded === p.id;
      // Only show · offline after a real providers.list — not the empty fallback catalog.
      const why = same ? ' · at helm' : (providersCache && !p.available ? ' · offline' : '');
      const badge = isMetered(p.id) ? ' 💸' : '';
      body += `
        <div class="sb-prov ${active ? 'on' : ''} ${same ? 'is-helm' : ''}">
          <button type="button" class="sb-pick sb-prov-head ${active ? 'on' : ''}" data-expand="${esc(p.id)}" ${same ? 'disabled' : ''}>
            <span class="sb-prov-logo">${getProviderLogoSvg(p.id, 18)}</span>
            <span class="sb-prov-name">${esc(PROVIDER_SHORT[p.id] || p.short || p.id)}${badge}${esc(why)}</span>
            <span class="llm-expand-chev" style="${open ? 'transform:rotate(180deg)' : ''}">▾</span>
          </button>
          ${open && !same ? `
            <div class="llm-models-list sb-models">
              ${models.map((m) => {
                const modelActive = active && (canonModelId(sbModel) === m.id || (m.id === '' && !sbModel));
                const knownOff = !!(providersCache && !p.available);
                return `<button type="button" class="llm-model-opt ${modelActive ? 'active' : ''}" data-pid="${esc(p.id)}" data-model="${esc(m.id)}" ${knownOff && !active ? 'disabled' : ''}>
                  <span class="dot"></span><span class="model-name">${esc(m.name)}</span>
                </button>`;
              }).join('')}
            </div>` : ''}
        </div>`;
    }
    listEl.innerHTML = top + body;
    listEl.querySelectorAll('.sb-pick[data-v]').forEach((btn) => {
      btn.onclick = () => apply(btn.dataset.v || false, null);
    });
    listEl.querySelectorAll('.sb-prov-head').forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        const id = btn.dataset.expand;
        expanded = expanded === id ? null : id;
        paint();
      };
    });
    listEl.querySelectorAll('.llm-model-opt').forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        apply(btn.dataset.pid, btn.dataset.model || null);
      };
    });
  };

  const s = sheet(`
    <h2>🧠 Second brain</h2>
    <p class="muted" style="margin:0 0 12px">Opinion only — comments after each successful reply on <strong>this session</strong>. Never dual-writes. Pick an LLM, then a model. Off by default. Header: switch on/off · ⚙ this picker.</p>
    <div class="sb-pick-list" id="sbPickList"></div>
    <div class="sub muted small" style="margin-top:12px">Same brain as the header switch. Helm LLM is disabled here (can't second-opinion itself).</div>`);
  const listEl = s.el.querySelector('#sbPickList');
  paint();
}

/**
 * Speak-only sheet. Five independent slots (Summary / Long / Full / 2nd short / 2nd full).
 * Changing one row writes only that row. Quick replies are a separate toolbar pill.
 */
function openSpeakVoicePicker(onChange) {
  let catalog = mergeKokoroCatalog(null);
  ensureSpeakTierPrefs();

  const s = sheet(`
    <h2>🎙 Speak</h2>
    <p class="sub small muted" style="margin:0 0 8px;white-space:normal">All reading runs on the <strong>Workstation Kokoro</strong> plant (Marcus, Lily, June, Charles and Scott) — free, on the box, needs the bridge green. Phone/OS voices were removed.</p>
    <p class="sub muted small" style="margin:10px 0 8px;white-space:normal">Five independent buttons. Changing Summary does not change Long, Full, 2nd short, or 2nd full.</p>
    <div class="sub muted small" id="kokoroPlantStatus" style="margin:0 0 10px;white-space:normal">Checking Kokoro plant…</div>
    <div id="speakTierList"></div>
    <div class="actions" style="margin-top:14px;gap:8px;flex-wrap:wrap">
      <button class="btn ghost" id="voiceClose">Done</button>
    </div>`);

  const repaintHead = () => {
    try { onChange?.(speakEngineLabel()); } catch {}
  };

  const kokoroOptsHtml = (tier) => {
    const cur = getKokoroVoiceFor(tier);
    return catalog.map((v) =>
      `<option value="${esc(v.id)}"${cur === v.id ? ' selected' : ''}>${esc(v.label)} — ${esc(v.desc)}</option>`).join('');
  };

  const paintTiers = () => {
    const list = s.el.querySelector('#speakTierList');
    if (!list) return;
    list.innerHTML = SPEAK_TIERS.map((t) => {
      const summary = speakTierSummary(t.id);
      return `
        <div class="voice-tier speak-tier-card" data-tier="${esc(t.id)}">
          <div class="row" style="align-items:center;gap:8px;margin-bottom:6px">
            <strong class="grow">${t.icon} ${esc(t.label)}</strong>
            <button type="button" class="btn small ghost speak-tier-play" data-tier="${esc(t.id)}" title="Preview this button">▶</button>
          </div>
          <p class="sub small muted" style="margin:0 0 8px;white-space:normal">${esc(t.sub || '')}</p>
          <label class="sub small muted" style="display:block;margin-bottom:4px">Kokoro voice on Workstation</label>
          <select class="voice-tier-sel speak-tier-voice" data-tier="${esc(t.id)}">
            ${kokoroOptsHtml(t.id)}
          </select>
          <div class="sub small muted speak-tier-cur" style="margin-top:4px">Now: ${esc(summary)}</div>
        </div>`;
    }).join('');

    list.querySelectorAll('.speak-tier-voice').forEach((sel) => {
      sel.onchange = () => {
        const tier = sel.dataset.tier;
        setKokoroVoiceFor(tier, sel.value);
        paintTiers();
        repaintHead();
        toast('Voice saved for this button only', 'ok');
      };
    });
    list.querySelectorAll('.speak-tier-play').forEach((btn) => {
      btn.onclick = () => {
        const tier = SPEAK_TIERS.find((t) => t.id === btn.dataset.tier);
        if (!tier) return;
        speak(tier.sample, btn, { voice: tier.id, kokoroVoice: getKokoroVoiceFor(tier.id) });
      };
    });
  };

  s.el.querySelector('#voiceClose').onclick = () => s.close();

  paintTiers();

  const statusEl = s.el.querySelector('#kokoroPlantStatus');
  req('tts.voices', {}, 5000).then((r) => {
    if (!statusEl?.isConnected) return;
    if (r?.available || r?.ok) {
      catalog = mergeKokoroCatalog(r);
      const gpu = r.health?.gpu_name || r.health?.device || 'ok';
      const names = catalog.map((v) => v.id).join(', ');
      statusEl.textContent = `Kokoro plant online · ${gpu} · ${names}`;
      statusEl.classList.remove('muted');
      paintTiers();
    } else {
      statusEl.textContent = r?.error || 'Kokoro plant offline — Phone TTS still works. Start local-tts TTS on Workstation (8787) for the Kokoro cast.';
      statusEl.style.color = 'var(--amber)';
    }
  }).catch(() => {
    if (!statusEl?.isConnected) return;
    statusEl.textContent = 'Bridge offline — Kokoro unavailable. Phone TTS still works on this device.';
    statusEl.style.color = 'var(--amber)';
  });
}

/**
 * Quick replies only — decision chips that type into the composer. Not audio.
 * Own toolbar pill; not paired with Speak.
 */
function openQuickReplyPicker(onChange) {
  const qrMode = getQuickReplyMode();
  const qrRow = (id, label, sub, on) =>
    `<button type="button" class="sb-pick ${on ? 'on' : ''}" data-qr="${id}">
      <strong>${label}</strong>
      <span class="sub small muted" style="display:block;font-weight:400;margin-top:2px">${sub}</span>
    </button>`;

  const s = sheet(`
    <h2>⚡ Quick replies</h2>
    <p class="sub muted" style="margin:0 0 10px;white-space:normal"><strong>Not audio.</strong> One-tap answer chips when a reply ends with a real question + options (or Yes/No). These type a reply into the composer — they do not read anything aloud. Speak is a separate toolbar button.</p>
    <div class="sb-pick-list" id="qrList">
      ${qrRow('off', 'Off', 'Never show chips (default — keeps the composer clear)', qrMode === 'off')}
      ${qrRow('inline', 'Inline', 'Under the message only — does not cover the composer', qrMode === 'inline')}
      ${qrRow('sticky', 'Sticky dock', 'Above the composer — dismissible; can feel like it blocks the screen', qrMode === 'sticky')}
    </div>
    <div class="actions" style="margin-top:14px;gap:8px;flex-wrap:wrap">
      <button class="btn ghost" id="qrClose">Done</button>
    </div>`);

  s.el.querySelectorAll('#qrList .sb-pick').forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.qr;
      setQuickReplyMode(mode);
      s.el.querySelectorAll('#qrList .sb-pick').forEach((b) => b.classList.toggle('on', b === btn));
      try { onChange?.(mode); } catch {}
      if (mode === 'off') {
        clearQuickReplySurfaces(document);
        toast('Quick replies off', 'ok');
      } else {
        toast(mode === 'sticky' ? 'Quick replies → sticky dock' : 'Quick replies → inline under message', 'ok');
      }
    };
  });
  s.el.querySelector('#qrClose').onclick = () => s.close();
}

// Handoff truth strip: "Claude wall → Grok · 0:47" (auto) or plain manual handoff.
const handoffHtml = (h) => {
  const to = provShort(h.to || h.provider);
  const from = provShort(h.from || 'anthropic');
  const sec = h.elapsedSec != null ? +h.elapsedSec : null;
  const time = sec != null && sec >= 0
    ? ` · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
    : '';
  if (h.auto) {
    return `<div class="rollover handoff-truth">— 🔀 ${esc(from)} wall → ${esc(to)}${time}, conversation carried over —</div>`;
  }
  return `<div class="rollover handoff-truth">— 🔀 helm handed to ${esc(to)}, conversation carried over —</div>`;
};
// System breadcrumb / prime-cost chip: subtle divider, not a fake AI bubble.
// ⚡ delta prime = cheap native resume · 🧠 full re-prime = the expensive path.
const systemHtml = (t) => `<div class="rollover prime-chip${t.prime === 'full' ? ' prime-full' : ''}">— ${esc(t.text || '')} —</div>`;

/* ── 🔍 Recall — search this chat's WHOLE archive (every part, on-disk) ── */
function openRecallSheet(key, sessionName) {
  const s = sheet(`
    <h2>🔍 Recall${sessionName ? ` · ${esc(sessionName)}` : ''}</h2>
    <p class="muted" style="margin:0 0 10px">Searches every turn of every part of this forever-chat on the machine — including what's long out of the model's head.</p>
    <div class="row" style="gap:8px">
      <input id="rcQuery" class="grow" placeholder='keywords, "exact phrase", file paths…' autocomplete="off">
      <button class="btn small" id="rcGo">Search</button>
    </div>
    <label class="row small muted" style="gap:6px;margin-top:8px;align-items:center">
      <input type="checkbox" id="rcAny" style="width:auto"> match ANY term (default: all terms)
    </label>
    <div id="rcResults" style="margin-top:12px;max-height:55vh;overflow:auto"></div>`);
  const q = s.el.querySelector('#rcQuery');
  const out = s.el.querySelector('#rcResults');
  const go = async () => {
    const query = q.value.trim();
    if (!query) return;
    out.innerHTML = '<div class="skeleton"></div>';
    try {
      const r = await req('recall.search', { key, query, any: s.el.querySelector('#rcAny').checked, limit: 12 }, 30000);
      if (r.error) { out.innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
      if (!r.matches?.length) {
        out.innerHTML = `<div class="empty"><div class="big">🕳</div>No match in ${r.totalTurns} turns.<br>Try fewer or simpler terms, or ANY-term.</div>`;
        return;
      }
      out.innerHTML = `
        <div class="small muted" style="margin-bottom:8px">${r.matches.length} hit${r.matches.length > 1 ? 's' : ''} across ${r.totalTurns} archived turns${r.relaxed ? ' · relaxed to any-term' : ''}</div>
        ${r.matches.map((m) => `
          <div class="card" style="margin-bottom:8px">
            <div class="small muted" style="margin-bottom:4px">part ${m.part} · turn ${m.idx} · ${m.role === 'user' ? 'you' : 'agent'}${m.ts ? ` · ${new Date(m.ts).toLocaleDateString()}` : ''}</div>
            <div class="small" style="white-space:pre-wrap;word-break:break-word">${esc(m.text)}</div>
          </div>`).join('')}`;
    } catch (e) { out.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };
  s.el.querySelector('#rcGo').onclick = go;
  q.onkeydown = (e) => { if (e.key === 'Enter') go(); };
  setTimeout(() => q.focus(), 60);
}

/* ── 🔍 Global search — every session on the machine, one query ── */
export function openGlobalSearchSheet() {
  const s = sheet(`
    <h2>🔍 Search everything</h2>
    <p class="muted" style="margin:0 0 10px">Searches every turn of every session on this machine — active and archived. "Which chat was I discussing X in?"</p>
    <div class="row" style="gap:8px">
      <input id="gsQuery" class="grow" placeholder='keywords, "exact phrase", file paths…' autocomplete="off">
      <button class="btn small" id="gsGo">Search</button>
    </div>
    <label class="row small muted" style="gap:6px;margin-top:8px;align-items:center">
      <input type="checkbox" id="gsAny" style="width:auto"> match ANY term (default: all terms)
    </label>
    <div id="gsResults" style="margin-top:12px;max-height:60vh;overflow:auto"></div>`);
  const q = s.el.querySelector('#gsQuery');
  const out = s.el.querySelector('#gsResults');
  const go = async () => {
    const query = q.value.trim();
    if (!query) return;
    out.innerHTML = '<div class="skeleton"></div>';
    try {
      const r = await req('recall.searchAll', { query, any: s.el.querySelector('#gsAny').checked, limit: 40 }, 30000);
      if (r.error) { out.innerHTML = `<div class="empty">${esc(r.error)}</div>`; return; }
      if (!r.matches?.length) {
        out.innerHTML = `<div class="empty"><div class="big">🕳</div>No match across ${r.sessionsSearched} sessions.<br>Try fewer or simpler terms, or ANY-term.</div>`;
        return;
      }
      out.innerHTML = `
        <div class="small muted" style="margin-bottom:8px">${r.totalMatches} hit${r.totalMatches > 1 ? 's' : ''} across ${r.sessionsWithHits} of ${r.sessionsSearched} sessions</div>
        ${r.matches.map((m) => `
          <div class="card tap gs-hit" data-key="${esc(m.key)}" style="margin-bottom:8px">
            <div class="small" style="margin-bottom:4px"><strong>${esc(m.name)}</strong>${m.archived ? ' <span class="chip mini">archived</span>' : ''}</div>
            <div class="small muted" style="margin-bottom:4px">part ${m.part} · turn ${m.idx} · ${m.role === 'user' ? 'you' : 'agent'}${m.ts ? ` · ${new Date(m.ts).toLocaleDateString()}` : ''}</div>
            <div class="small" style="white-space:pre-wrap;word-break:break-word">${esc(m.text)}</div>
          </div>`).join('')}`;
      out.querySelectorAll('.gs-hit').forEach((card) => {
        card.onclick = () => { s.close(); nav(`sessions/${encodeURIComponent(card.dataset.key)}`); };
      });
    } catch (e) { out.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };
  s.el.querySelector('#gsGo').onclick = go;
  q.onkeydown = (e) => { if (e.key === 'Enter') go(); };
  setTimeout(() => q.focus(), 60);
}

let providersCache = null; // null = not loaded; only set from a successful providers.list
let providersInflight = null;
let providersPolicyOrder = null; // the bridge's synced policy order from the last providers.list — the ladder the Subscription tab must show
function mergeProviders(live) {
  const byId = new Map((live || []).map((p) => [p.id, p]));
  const out = STATIC_PROVIDERS.map((base) => {
    const l = byId.get(base.id);
    return {
      id: base.id,
      short: base.short,
      label: (l && (l.label || l.short)) || base.short,
      agentic: !!(l ? l.agentic : base.agentic),
      metered: !!(l ? l.metered : base.metered),
      available: l ? !!l.available : false,
      defaultModel: (l && l.defaultModel) || null,
      defaultEffort: (l && l.defaultEffort) || null,
      models: (l && Array.isArray(l.models)) ? l.models : null,
      modelCatalogSource: (l && l.modelCatalogSource) || null,
      usage: (l && l.usage) || null,
      killed: !!(l && l.killed),
    };
  });
  for (const p of (live || [])) {
    if (!out.some((x) => x.id === p.id)) {
      out.push({
        id: p.id, short: p.short || p.id, label: p.label || p.short || p.id,
        agentic: !!p.agentic, metered: !!p.metered, available: !!p.available,
        defaultModel: p.defaultModel || null, defaultEffort: p.defaultEffort || null,
        models: Array.isArray(p.models) ? p.models : null, modelCatalogSource: p.modelCatalogSource || null,
        usage: p.usage || null, killed: !!p.killed,
      });
    }
  }
  return out;
}
function loadProviders({ force } = {}) {
  if (!force && providersCache) return Promise.resolve(providersCache);
  if (!force && providersInflight) return providersInflight;
  // Live status only — never cache a failed fetch as "all offline" (that stuck
  // free fallbacks with · offline for the whole SPA session after a pre-WS race).
  const fetch = req('providers.list')
    .then((r) => {
      if (r && r.policy && Array.isArray(r.policy.order) && r.policy.order.length) providersPolicyOrder = r.policy.order.slice();
      providersCache = mergeProviders(reconcileProviders(r.providers || []));
      rememberCatalog(providersCache);
      return providersCache;
    })
    .catch(() => providersCache || mergeProviders([]))
    .finally(() => { providersInflight = null; });
  providersInflight = fetch;
  return fetch;
}
// Re-probe when Workstation reconnects so offline labels clear without hard refresh.
on('machine.online', () => {
  providersCache = null;
  loadProviders({ force: true }).catch(() => {});
});

/* ───────────── list ───────────── */

// what archive/delete actually do — shown in every confirm so it's never a mystery
const DELETE_BODY = 'Removes the card and its Mothership chat history, and stops it if running. '
  + 'The underlying Claude Code conversation on the machine is NOT touched — it stays in ~/.claude '
  + 'and is still resumable from the terminal. Archive instead if you might come back to it.';

function renderList(el) {
  const selected = new Set();
  let selecting = false;

  // CARL, pinned above the first session card and stuck under the page header
  // (Lenny, 2026-10-09: "A stuck session at the top of sessions pages"). Not a
  // session card — no provider, no model, no ⋯ — and no swipe or select: a
  // tap opens his chat (#/talk). His state word and last line come from
  // carl-desk.js's light reader (op.status + op.desk {tail}, never a turn);
  // a change repaints the row in place, never the list.
  injectCarlCss();
  unsubs.push(watchCarl((w) => paintCarlRow(el, w), { lastLine: true }));

  /* ---- save & archive everything ----------------------------------------
     The Sessions-tab twin of the Machine tab's "Save & close everything".
     Same contract: two at a time, verify the vault pages actually landed,
     then put away ONLY what saved. Different verb — a chat is ARCHIVED, which
     comes back from the 🗂 list, never deleted, which does not. */
  let sweepState = null;
  let sweepTimer = null;
  const stopSweepWatch = () => { if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } };
  // Leaving the tab must not leave a poller behind hitting the bridge forever.
  unsubs.push(stopSweepWatch);

  // A sweep started before this tab was opened — or from another device — is
  // still the bridge's, not this browser's. Pick it up rather than pretend
  // nothing is happening.
  req('sessions.sweep.status').then((sw) => {
    if (sw && sw.state === 'running') { sweepState = sw; renderSweep(); watchSweep(); }
  }).catch(() => {});

  const renderSweep = () => {
    const box = el.querySelector('#sessSweepReport');
    if (!box) return;
    const sw = sweepState;
    if (!sw || sw.state === 'none') { box.innerHTML = ''; return; }
    const items = sw.items || [];
    const settled = items.filter((i) => i.state !== 'queued' && i.state !== 'running');
    const put = items.filter((i) => i.archived);
    const stuck = settled.filter((i) => !i.archived);
    box.innerHTML = `<div class="card" style="margin-bottom:10px">
      <div><strong>${sw.state === 'running' ? 'Saving…' : 'Finished'}</strong>
        <span class="muted">${settled.length} of ${items.length} done${sw.archive ? ` · ${put.length} archived` : ''}</span></div>
      ${items.map((i) => `<div class="small" style="margin-top:4px">${
        i.archived ? '<span class="chip mini green">saved &amp; archived</span> '
          : i.state === 'running' ? '<span class="chip mini blue">saving…</span> '
            : i.state === 'queued' ? '<span class="chip mini">waiting</span> '
              : i.state === 'saved' || i.state === 'empty' ? '<span class="chip mini green">saved</span> '
                : '<span class="chip mini red">left alone</span> '
      }${esc(i.name || i.key)}${
        i.reason && i.state !== 'saved' ? ` <span class="muted">${esc(String(i.reason).slice(0, 140))}</span>` : ''
      }</div>`).join('')}
      ${(sw.skipped || []).length ? `<div class="small muted" style="margin-top:8px">Left alone: ${
        sw.skipped.map((k) => `${esc(k.name || k.key)} (${esc(k.why)})`).join(' · ')
      }</div>` : ''}
      ${sw.state !== 'running' && sw.archive && stuck.length ? `<div class="small" style="margin-top:8px"><strong>${stuck.length}</strong> ${
        stuck.length === 1 ? 'chat is' : 'chats are'
      } still here because ${stuck.length === 1 ? 'its save' : 'their saves'} could not be proven. Nothing was lost.</div>` : ''}
    </div>`;
  };

  const watchSweep = () => {
    if (sweepTimer) return;
    const tick = async () => {
      try { sweepState = await req('sessions.sweep.status'); } catch { return; }
      renderSweep();
      if (!sweepState || sweepState.state !== 'running') { stopSweepWatch(); draw(); }
    };
    sweepTimer = setInterval(tick, 2500);
    tick();
  };

  const sweepAll = async () => {
    const live = (S.sessions || []).filter((x) => !x.archived && !isAppSession(x) && !S.busy.has(x.key));
    const busy = (S.sessions || []).filter((x) => !x.archived && !isAppSession(x) && S.busy.has(x.key));
    if (!live.length) { toast('Nothing to save — every chat is busy or already archived', 'ok'); return; }
    const ok = await confirmSheet({
      title: `Save and archive ${live.length} chat${live.length > 1 ? 's' : ''}?`,
      body: `${live.map((x) => x.name).join(', ')}. Each one is written up into the vault first, and only archived once its pages are confirmed on disk. `
        + `Anything that fails to save stays exactly where it is. Archived chats come back from the 🗂 list below — nothing is deleted.`
        + (busy.length ? ` ${busy.length} still working and will be left alone.` : ''),
      confirmText: 'Save & archive',
      typeToConfirm: 'SAVE AND ARCHIVE',
    });
    if (!ok) return;
    try {
      const r = await req('sessions.sweep', { archive: true, confirm: 'SAVE AND ARCHIVE' }, 30000);
      if (r.error) { toast(r.error, 'err'); return; }
      sweepState = r;
      renderSweep();
      watchSweep();
    } catch (e) { toast(e.message, 'err'); }
  };

  // Bulk save rides the SAME sweep the big button uses, with the archive half
  // switched off. Firing one request per selected chat — which is what this
  // used to do — starts every model turn at once and reports success the moment
  // the requests are accepted, neither of which is true.
  const wrapKeys = async (keys) => {
    if (!keys.length) return;
    try {
      const r = await req('sessions.sweep', { archive: false, keys }, 30000);
      if (r.error) { toast(r.error, 'err'); return; }
      sweepState = r;
      renderSweep();
      watchSweep();
    } catch (e) { toast(e.message, 'err'); }
  };

  const archiveKeys = async (keys) => {
    if (!keys.length) return;
    for (const k of keys) forgetSession(k);
    draw();
    toast(keys.length > 1 ? `Archived ${keys.length} sessions` : 'Archived — restorable from 🗂 Archived below', 'ok');
    for (const k of keys) {
      req('session.archive', { key: k }).catch((e) => {
        rememberSession(k);
        toast(e.message, 'err');
        draw();
      });
    }
  };
  const deleteKeys = async (keys) => {
    const ok = await confirmSheet({
      title: keys.length > 1 ? `Delete ${keys.length} sessions?` : 'Delete session?',
      body: DELETE_BODY, confirmText: 'Delete',
    });
    if (!ok) return false;
    for (const k of keys) forgetSession(k);
    draw();
    toast('Deleted', 'ok');
    for (const k of keys) {
      req('session.delete', { key: k }).catch((e) => {
        const msg = e?.message || 'delete failed';
        if (/unknown session/i.test(msg)) return;
        rememberSession(k);
        toast(msg, 'err');
        draw();
      });
    }
    return true;
  };

  // A chat's save, in one chip. `wrapVerdict` is written by the bridge only
  // AFTER the pages the wrap claimed to write are confirmed on disk — the plain
  // `wrapState === 'done'` this used to read went green the moment the model's
  // turn finished, which is not the same thing and never was.
  const wrapChip = (s) => {
    if (s.wrapState === 'wrapping') return '<span class="chip mini blue">saving…</span>';
    const v = s.wrapVerdict;
    if (!v) {
      if (s.wrapState === 'error') return `<span class="chip mini red" title="${esc(s.wrapError || '')}">save failed</span>`;
      return '';
    }
    const files = (v.artifacts || []).length;
    if (v.state === 'saved') {
      return `<span class="chip mini green" title="${esc((v.artifacts || []).join(', '))}">saved${files ? ` · ${files}` : ''}</span>`;
    }
    if (v.state === 'empty') return '<span class="chip mini green">nothing to save</span>';
    if (v.state === 'unverified') return `<span class="chip mini red" title="${esc(v.reason || '')}">save not proven</span>`;
    return `<span class="chip mini red" title="${esc(v.reason || s.wrapError || '')}">save failed</span>`;
  };

  const rowHtml = (s) => {
    const busy = S.busy.has(s.key);
    const unread = isUnread(s);
    const p = livePulse.get(s.key);
    let meta = '';
    if (busy) {
      const elapsed = p?.startedAt ? fmtElapsed(Date.now() - p.startedAt) : '0:00';
      meta = `<span class="sess-row-st running">● ${elapsed}</span>`;
    } else if (p?.queue > 0) {
      meta = `<span class="sess-row-st running">⏳ ${p.queue}</span>`;
    } else {
      meta = `<span class="sess-row-ago">${esc(fmtAgo(s.lastUsed))}</span>`;
      if (unread) meta += '<span class="sess-row-st unread">new reply</span>';
    }
    const wc = wrapChip(s);
    return `
    <div class="swipe-wrap sess-row-wrap" data-key="${esc(s.key)}">
      <div class="swipe-under archive">🗂</div>
      <div class="swipe-under delete">🗑</div>
      <div class="card tap sess-row ${selected.has(s.key) ? 'selected' : ''}">
        ${selecting ? `<span class="selmark">${selected.has(s.key) ? '☑' : '☐'}</span>` : ''}
        <div class="sess-row-name" style="display:flex;align-items:center;gap:6px">${esc(s.name)} ${wc}</div>
        <div style="display:flex;align-items:center;gap:4px">
          <div class="sess-row-meta">${meta}</div>
          ${selecting ? '' : `<button type="button" class="iconbtn sess-more" data-sk="${esc(s.key)}" title="Session options" style="padding:0; margin:0 4px; background:none; border:none; color:inherit; font-size:16px; cursor:pointer" aria-label="Session options">⋯</button>`}
        </div>
      </div>
    </div>`;
  };

  const cardHtml = (s) => {
    const wc = wrapChip(s);
    return `
    <div class="swipe-wrap" data-key="${esc(s.key)}">
      <div class="swipe-under archive">🗂 Archive</div>
      <div class="swipe-under delete">Delete 🗑</div>
      <div class="card tap ${selected.has(s.key) ? 'selected' : ''}">
        <div class="row">
          ${selecting ? `<span class="selmark">${selected.has(s.key) ? '☑' : '☐'}</span>` : ''}
          <div class="grow"><h3>${esc(s.name)}</h3>
            <div class="sub">${esc(s.repo || 'home directory')}</div></div>
          <div style="display:flex;align-items:center;gap:6px">
            ${wc}
            ${pulseChipHtml(s.key) || (S.busy.has(s.key) ? '<span class="chip amber">● running</span>' : isUnread(s) ? '<span class="chip mini blue">● new reply</span>' : '<span class="chip">idle</span>')}
            ${selecting ? '' : `<button type="button" class="iconbtn sess-more" data-sk="${esc(s.key)}" title="Session options" style="padding:4px 8px; font-size:16px; background:none; border:none; color:inherit; cursor:pointer" aria-label="Session options">⋯</button>`}
          </div>
        </div>
        ${s.summary ? `<div class="sub sess-preview" style="margin-top:6px">${esc(s.summary)}</div>` : ''}
        <div class="small muted" style="margin-top:5px">${fmtAgo(s.lastUsed)}${s.model ? ` · ${esc(s.model)}` : ''} ${providerChip(s)} ${ctxChip(s)} ${partTicks(s)}</div>
      </div>
    </div>`;
  };

  const groupBlockHtml = (row, { compact } = {}) => {
    const g = row.group;
    const members = [...row.members].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    const anyBusy = members.some((s) => S.busy.has(s.key));
    const anyUnread = members.some((s) => isUnread(s));
    const allOn = members.length > 0 && members.every((s) => selected.has(s.key));
    const n = members.length;
    const pack = groupPack(n);
    const chip = compact
      ? (anyBusy || anyUnread ? tilePipHtml({ busy: anyBusy, unread: anyUnread }) : '')
      : anyBusy
        ? '<span class="chip amber">● running</span>'
        : anyUnread
          ? '<span class="chip mini blue">● new reply</span>'
          : `<span class="chip">${n} chat${n === 1 ? '' : 's'}</span>`;
    const more = selecting ? '' : `<button type="button" class="iconbtn group-more" data-gmore="${esc(g.id)}" title="Group options" aria-label="Group options">⋯</button>`;
    const membersHtml = members.map((s) => (compact ? rowHtml(s) : cardHtml(s))).join('');
    const headMeta = compact
        ? `<div class="sub">${fmtAgo(row.lastUsed)}</div>`
        : `<div class="sub">${n} conversation${n === 1 ? '' : 's'} · ${fmtAgo(row.lastUsed)}</div>`;
    return `
      <div class="sess-group-block${compact ? ' in-compact' : ''}${allOn ? ' selected' : ''}" data-group="${esc(g.id)}" style="--gcols:${pack.cols};--grows:${pack.rows};--gspan:${pack.span}">
        <div class="sess-group-head">
          ${selecting ? `<span class="selmark">${allOn ? '☑' : '☐'}</span>` : ''}
          <div class="grow">
            <h3>${esc(g.name)}</h3>
            ${headMeta}
          </div>
          ${chip}
          ${more}
        </div>
        <div class="sess-group-members">${membersHtml}</div>
      </div>`;
  };

  const openGroupMenu = (groupId) => {
    const g = findGroup(groupId);
    if (!g) return;
    const s = sheet(`
      <h2>${esc(g.name)}</h2>
      <p class="muted small" style="margin:0 0 12px">Chats in this box. Tap a name to open. ⋯ is Rename / Ungroup.</p>
      <div class="actions" style="flex-direction:column;align-items:stretch;gap:8px">
        <button class="btn ghost" id="gmRename">Rename</button>
        <button class="btn ghost" id="gmUngroup">Ungroup</button>
        <button class="btn ghost" id="gmClose">Close</button>
      </div>`);
    s.el.querySelector('#gmClose').onclick = s.close;
    s.el.querySelector('#gmRename').onclick = () => {
      s.close();
      openNameSheet({
        title: 'Rename group',
        initial: g.name,
        saveLabel: 'Rename',
        onSave: (name) => { renameGroup(g.id, name); draw(); },
      });
    };
    s.el.querySelector('#gmUngroup').onclick = () => {
      dissolveGroup(g.id);
      s.close();
      toast('Ungrouped', 'ok');
      draw();
    };
  };

  const promptNewGroup = (keys) => {
    const items = workSessions().filter((s) => keys.includes(s.key));
    if (items.length < 2) return toast('Pick at least two sessions', '');
    openNameSheet({
      title: `Group ${items.length} sessions`,
      initial: suggestGroupName(items),
      saveLabel: 'Group',
      onSave: (name) => {
        createGroup(name, keys);
        selecting = false;
        selected.clear();
        toast(`Grouped as ${name}`, 'ok');
        draw();
      },
    });
  };

  const openAddToGroup = (keys) => {
    const groups = loadGroups();
    if (!keys.length || !groups.length) return;
    const s = sheet(`
      <h2>Add to group</h2>
      <p class="muted small" style="margin:0 0 10px">${keys.length} session${keys.length === 1 ? '' : 's'} — pick a box.</p>
      <div class="sess-rail">
        ${groups.map((g) => `<button type="button" class="sess-rail-item" data-gid="${esc(g.id)}">
          <span class="sri-name">${esc(g.name)}</span>
          <span class="sri-meta">${g.keys.length} chat${g.keys.length === 1 ? '' : 's'}</span>
        </button>`).join('')}
      </div>
      <div class="actions"><button class="btn ghost" id="atCancel">Cancel</button></div>`);
    s.el.querySelector('#atCancel').onclick = s.close;
    s.el.querySelectorAll('[data-gid]').forEach((btn) => {
      btn.onclick = () => {
        addKeysToGroup(btn.dataset.gid, keys);
        selecting = false;
        selected.clear();
        s.close();
        toast('Added to group', 'ok');
        draw();
      };
    });
  };

  const draw = () => {
    // Work desks only — active harness chats live under Admin sessions.
    const items = workSessions();
    const groups = pruneGroups(items);
    const inGroup = groupedKeySet(groups);
    const loose = items.filter((s) => !inGroup.has(s.key));
    const rows = [
      ...groups.map((g) => {
        const members = (g.keys || []).map((k) => items.find((s) => s.key === k)).filter(Boolean);
        const lastUsed = Math.max(0, ...members.map((s) => s.lastUsed || 0));
        return { type: 'group', group: g, members, lastUsed };
      }),
      ...loose.map((s) => ({ type: 'sess', sess: s, lastUsed: s.lastUsed || 0 })),
    ].sort((a, b) => b.lastUsed - a.lastUsed);
    const harnessN = appSessions().length;
    // How many chats the sweep would actually take on right now. Shown on the
    // button so the count is honest before you tap, not discovered after.
    const sweepable = (S.sessions || [])
      .filter((x) => !x.archived && !isAppSession(x) && !S.busy.has(x.key)).length;
    const mode = currentView();
    const compact = mode === 'compact';
    for (const k of [...selected]) if (!items.some((s) => s.key === k)) selected.delete(k);
    if (!items.length) selecting = false;
    const listBody = !items.length
      ? (S.online ? '<div class="empty"><div class="big">💬</div>No work sessions yet.<br>Tap + to open one.</div>'
                  : offlineEmptyHtml())
      : rows.map((row) => {
          if (row.type === 'group') return groupBlockHtml(row, { compact });
          return compact ? rowHtml(row.sess) : cardHtml(row.sess);
        }).join('');
    el.innerHTML = `
      <div class="viewbar">
        ${selecting ? `
          <button class="iconbtn" id="selCancel">✕</button>
          <div class="section-title" style="margin:0">${selected.size} selected</div>
          <span class="grow"></span>
          <button class="btn small ghost" id="selAll">All</button>
          <button class="btn small ghost" id="selGroup" ${selected.size >= 2 ? '' : 'disabled'}>Group</button>
          <button class="btn small ghost" id="selAddTo" ${selected.size && groups.length ? '' : 'disabled'}>Add to…</button>
          <button class="btn small ghost" id="selWrap" ${selected.size ? '' : 'disabled'}>Wrap</button>
          <button class="btn small ghost" id="selArchive" ${selected.size ? '' : 'disabled'}>🗂 Archive</button>
          <button class="btn small danger" id="selDelete" ${selected.size ? '' : 'disabled'}>🗑 Delete</button>
        ` : `
          <div class="section-title" style="margin:0">Work desks on ${esc(S.machine || '—')}</div>
          <span class="grow"></span>
          <button class="btn small ghost" id="selManage" title="Select sessions to group">Manage</button>
          ${viewSegHtml()}
          <div class="seg" style="margin-left: 4px;">
            <button id="newSessHeader" title="New session" style="font-size: 13px; padding: 5px 9px; color: var(--primary);">＋</button>
          </div>
        `}
      </div>
      <div id="sessSweepReport"></div>
      ${carlRowHtml(carlNow())}
      <div id="sessList" class="${!items.length || !compact ? '' : 'sess-compact'}">${listBody}</div>
      ${sweepable ? `<button class="linklike" id="sweepAllLink">🧹 Save &amp; archive everything · ${sweepable}</button>` : ''}
      <button class="linklike" id="adminSessLink">⚙ Admin sessions${harnessN ? ` · ${harnessN}` : ''}</button>
      <button class="linklike" id="archivedLink">🗂 Archived sessions</button>
      <button class="fab" id="newSess">+</button>`;
    el.querySelectorAll('.swipe-wrap[data-key]').forEach(wireCard);
    el.querySelectorAll('.sess-group-block').forEach(wireGroupBlock);
    el.querySelector('#newSess').onclick = openNewSession;
    el.querySelector('#archivedLink').onclick = openArchived;
    const sweepLink = el.querySelector('#sweepAllLink');
    if (sweepLink) sweepLink.onclick = sweepAll;
    // draw() rebuilds the report container, so repaint whatever the last poll
    // knew. Without this the report vanishes on the next snapshot mid-sweep.
    renderSweep();
    el.querySelector('#adminSessLink').onclick = () => nav('admin-sessions');
    if (selecting) {
      el.querySelector('#selCancel').onclick = () => { selecting = false; selected.clear(); draw(); };
      el.querySelector('#selAll').onclick = () => { items.forEach((s) => selected.add(s.key)); draw(); };
      el.querySelector('#selGroup').onclick = () => promptNewGroup([...selected]);
      el.querySelector('#selAddTo').onclick = () => openAddToGroup([...selected]);
      el.querySelector('#selWrap').onclick = async () => { const keys = [...selected]; selecting = false; selected.clear(); await wrapKeys(keys); draw(); };
      el.querySelector('#selArchive').onclick = async () => { const keys = [...selected]; selecting = false; selected.clear(); await archiveKeys(keys); draw(); };
      el.querySelector('#selDelete').onclick = async () => { if (await deleteKeys([...selected])) { selecting = false; selected.clear(); } draw(); };
    } else {
      el.querySelector('#newSessHeader').onclick = openNewSession;
      el.querySelector('#selManage').onclick = () => { selecting = true; draw(); };
      wireViewSeg(el);
    }
    wireOfflineSwitch(el);
    if (!items.length && !S.online) maybeRefreshMachines(draw);
  };

  // long-press (touch only) = multi-select; swipe right = archive, swipe left = delete
  // Desktop: plain click opens; Ctrl/Cmd-click or right-click enters multi-select.
  // (v1.8.7) mousedown long-press was eating desktop clicks — click-out-and-back
  // was the only way into a chat when the hold timer / suppress raced the click.
  function wireCard(w) {
    const key = w.dataset.key;
    const card = w.querySelector('.card');
    let startX = 0, startY = 0, dx = 0, swiping = null, lpTimer = null, suppress = false;

    const cancelLP = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    const startLP = () => {
      if (selecting) return;
      cancelLP();
      lpTimer = setTimeout(() => {
        lpTimer = null; suppress = true;
        try { navigator.vibrate?.(15); } catch {}
        selecting = true; selected.add(key); draw();
      }, 450);
    };
    const enterSelect = (e) => {
      e.preventDefault();
      e.stopPropagation();
      selecting = true;
      selected.add(key);
      draw();
    };

    card.addEventListener('touchstart', (e) => {
      if (e.target.closest('.sess-more')) return;
      const t = e.touches[0]; startX = t.clientX; startY = t.clientY; dx = 0; swiping = null;
      startLP();
    }, { passive: true });
    card.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      const mx = t.clientX - startX, my = t.clientY - startY;
      if (Math.abs(mx) > 8 || Math.abs(my) > 8) cancelLP();
      if (selecting) return;
      if (swiping === null && (Math.abs(mx) > 14 || Math.abs(my) > 14)) swiping = Math.abs(mx) > Math.abs(my);
      if (!swiping) return;
      dx = Math.max(-140, Math.min(140, mx));
      card.style.transition = 'none';
      card.style.transform = `translateX(${dx}px)`;
      w.classList.toggle('show-archive', dx > 0);
      w.classList.toggle('show-delete', dx < 0);
    }, { passive: true });
    card.addEventListener('touchend', () => {
      cancelLP();
      if (swiping) {
        suppress = true;
        const commit = Math.abs(dx) > 80;
        card.style.transition = 'transform .18s';
        card.style.transform = '';
        w.classList.remove('show-archive', 'show-delete');
        if (commit && dx > 0) archiveKeys([key]);
        else if (commit && dx < 0) deleteKeys([key]);
      }
      swiping = null; dx = 0;
      setTimeout(() => { suppress = false; }, 350);
    });
    card.addEventListener('touchcancel', cancelLP);

    // Desktop multi-select without stealing normal left-clicks
    card.addEventListener('contextmenu', enterSelect);
    card.addEventListener('click', (e) => {
      const moreBtn = e.target.closest('.sess-more');
      if (moreBtn) {
        e.preventDefault();
        e.stopPropagation();
        sessionMenu(key);
        return;
      }
      if (suppress) { suppress = false; e.preventDefault(); return; }
      if (e.ctrlKey || e.metaKey) { enterSelect(e); return; }
      if (selecting) {
        selected.has(key) ? selected.delete(key) : selected.add(key);
        draw();
        return;
      }
      const home = findGroupFor(key);
      setViewGroup(home ? home.id : '');
      nav(`sessions/${encodeURIComponent(key)}`);
    });
  }

  function wireGroupBlock(w) {
    const gid = w.dataset.group;
    const head = w.querySelector('.sess-group-head');
    const more = w.querySelector('[data-gmore]');
    if (more) {
      more.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        openGroupMenu(gid);
      };
    }
    if (!head) return;
    const toggleAll = () => {
      const g = findGroup(gid);
      if (!g) return;
      const members = g.keys || [];
      const allOn = members.length && members.every((k) => selected.has(k));
      if (allOn) members.forEach((k) => selected.delete(k));
      else members.forEach((k) => selected.add(k));
      draw();
    };
    head.addEventListener('click', (e) => {
      if (e.target.closest('[data-gmore]')) return;
      if (selecting) toggleAll();
    });
    head.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      selecting = true;
      (findGroup(gid)?.keys || []).forEach((k) => selected.add(k));
      draw();
    });
  }

  // archived drawer — restore or permanently delete
  async function openArchived() {
    const s = sheet(`
      <h2>Archived sessions</h2>
      <div class="sub muted" style="margin-bottom:10px">Hidden, not gone — restore brings the card back with its history and full Claude context.</div>
      <div id="archList"><div class="skeleton"></div></div>
      <div class="actions"><button class="btn ghost" id="archClose">Close</button></div>`);
    s.el.querySelector('#archClose').onclick = s.close;
    const list = s.el.querySelector('#archList');
    const load = () => req('session.list', { archived: true }).then((r) => {
      // Work archives only — harness archives live under Admin sessions.
      const items = (r.sessions || []).filter((a) => !isAppSession(a));
      list.innerHTML = items.length ? items.map((a) => `
        <div class="row arch-row" data-key="${esc(a.key)}">
          <div class="grow"><strong>${esc(a.name)}</strong>
            <div class="sub small muted">${esc(a.repo || 'home')} · ${fmtAgo(a.lastUsed)}</div></div>
          <button class="btn small ghost" data-act="restore">Restore</button>
          <button class="btn small danger" data-act="del">🗑</button>
        </div>`).join('') : '<div class="empty small">Nothing archived.</div>';
      list.querySelectorAll('.arch-row').forEach((row) => {
        const key = row.dataset.key;
        row.querySelector('[data-act=restore]').onclick = async () => {
          try { await req('session.unarchive', { key }); toast('Restored', 'ok'); load(); } catch (e) { toast(e.message, 'err'); }
        };
        row.querySelector('[data-act=del]').onclick = async () => { if (await deleteKeys([key])) load(); };
      });
    }).catch((e) => { list.innerHTML = `<div class="empty small">${esc(e.message)}</div>`; });
    load();
  }

  draw();
  hydrateGroupsFromHub().then((changed) => { if (changed) draw(); });
  // Live pulse: keep cards current without opening the chat.
  let pulseTimer = setInterval(() => {
    const active = [...S.busy].length || [...livePulse.values()].some((p) => p.queue > 0);
    const hasPulse = !!el.querySelector('.pulse-chip, .chip.amber, .sess-row-st.running');
    if (!active && !hasPulse) return;
    // Only repaint chips when something is live (avoid thrashing the list DOM).
    el.querySelectorAll('.swipe-wrap').forEach((w) => {
      const k = w.dataset.key;
      if (!k) return;
      const rowMeta = w.querySelector('.sess-row-meta');
      if (rowMeta) {
        const s = S.sessions.find((x) => x.key === k) || {};
        const p = livePulse.get(k);
        if (S.busy.has(k)) {
          const elapsed = p?.startedAt ? fmtElapsed(Date.now() - p.startedAt) : '0:00';
          rowMeta.innerHTML = `<span class="sess-row-st running">● ${elapsed}</span>`;
        } else if (p?.queue > 0) {
          rowMeta.innerHTML = `<span class="sess-row-st running">⏳ ${p.queue}</span>`;
        } else {
          const unread = isUnread(s);
          rowMeta.innerHTML = `<span class="sess-row-ago">${esc(fmtAgo(s.lastUsed))}</span>${unread ? '<span class="sess-row-st unread">new reply</span>' : ''}`;
        }
        return;
      }
      const chipHost = w.querySelector('.card .row');
      if (!chipHost) return;
      const html = pulseChipHtml(k)
        || (S.busy.has(k) ? '<span class="chip amber">● running</span>'
          : isUnread(S.sessions.find((x) => x.key === k) || {}) ? '<span class="chip mini blue">● new reply</span>'
            : '<span class="chip">idle</span>');
      // Replace the trailing status chip in the row (last chip-like node)
      const chips = chipHost.querySelectorAll('.chip');
      const last = chips[chips.length - 1];
      if (last) last.outerHTML = html;
    });
  }, 1000);
  unsubs.push(() => { clearInterval(pulseTimer); pulseTimer = null; });
  unsubs.push(on('sessions', draw), on('snapshot', (m) => {
    // Drop pulse for sessions no longer busy
    for (const k of [...livePulse.keys()]) {
      if (!(m?.busy || []).includes?.(k) && !S.busy.has(k)) clearPulse(k);
    }
    draw();
  }),
    on('claude.event', (m) => {
      const ev = m.ev || {};
      const s = S.sessions.find((x) => x.key === m.key);
      if (s) {
        s.lastUsed = Date.now();
        if (ev.text && (ev.kind === 'delta' || ev.kind === 'done')) {
          s.summary = ev.text.slice(0, 160);
        }
        S.sessions.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
      }
      if (ev.kind === 'init') {
        S.busy.add(m.key);
        touchPulse(m.key, { startedAt: Date.now(), phase: 'starting' });
        draw();
      } else if (ev.kind === 'activity') {
        S.busy.add(m.key);
        touchPulse(m.key, { phase: ev.phase || 'thinking' });
      } else if (ev.kind === 'delta') {
        S.busy.add(m.key);
        touchPulse(m.key, { phase: 'writing' });
      } else if (ev.kind === 'queue') {
        touchPulse(m.key, { queue: (ev.items || []).length });
        draw();
      } else if (ev.kind === 'done' || ev.kind === 'stopped') {
        if (ev.kind === 'done' && ev.soft) {
          touchPulse(m.key, { phase: 'handing-off' });
        } else {
          S.busy.delete(m.key);
          // keep queue count if still queued
          const q = livePulse.get(m.key)?.queue || 0;
          if (q > 0) touchPulse(m.key, { phase: 'starting', startedAt: Date.now() });
          else clearPulse(m.key);
        }
        draw();
      } else if (ev.kind === 'handoff') {
        touchPulse(m.key, { phase: 'handing-off' });
        draw();
      }
    }));
}

/* ───────────── pro view — horizontal linear multi-feed desk ─────────────
   Layout: one horizontal deck (left/right). Each panel scrolls its feed
   vertically. Never wraps into a vertical CSS grid.
   Visible count (1–4 / Auto) = how many panels fit on screen; extra panels
   live off-screen and scroll into view. Pick which sessions sit in the rail
   (or smart = busy → unread → recent). Another browser tab can pick a
   different set — two monitors / two desks. Swipe is 1 or 2 at once. */

const PRO_KEYS_LS = 'ms_pro_keys';
// Per-tab (sessionStorage) so two mothership tabs / monitors can hold different rails.
// null = smart (all sessions, ranked). [] = intentionally empty rail. [keys] = fixed pick.
const loadProKeys = () => {
  try {
    const raw = sessionStorage.getItem(PRO_KEYS_LS);
    if (raw === null) return null;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((k) => typeof k === 'string') : null;
  } catch { return null; }
};
const saveProKeys = (keys) => {
  try {
    if (keys === null) sessionStorage.removeItem(PRO_KEYS_LS);
    else sessionStorage.setItem(PRO_KEYS_LS, JSON.stringify(keys));
  } catch {}
};
const smartProSessions = (all) => [...all].sort((a, b) => {
  const ba = S.busy.has(a.key) ? 1 : 0;
  const bb = S.busy.has(b.key) ? 1 : 0;
  if (bb !== ba) return bb - ba;
  const ua = isUnread(a) ? 1 : 0;
  const ub = isUnread(b) ? 1 : 0;
  if (ub !== ua) return ub - ua;
  return (b.lastUsed || 0) - (a.lastUsed || 0);
});
const proSessions = () => {
  // Pro rail = work desks only (same lane as Sessions list).
  // Inside a group box, the rail is that group — not the global Smart pick.
  const scoped = scopedWorkSessions();
  if (getViewGroup()) return smartProSessions(scoped);
  const all = workSessions();
  const picked = loadProKeys();
  if (picked === null) return smartProSessions(all);
  // preserve picker order; drop keys that no longer exist or are harness
  const byKey = new Map(all.map((s) => [s.key, s]));
  return picked.map((k) => byKey.get(k)).filter(Boolean);
};

function renderPro(el, layout = 'grid') {
  document.getElementById('app')?.classList.add('wide');
  const panels = new Map(); // key -> {root, feed, input, sendBtn, stream, ago}
  const swipe = layout === 'swipe';
  let keysSig = '';
  let visibleItems = []; // sessions currently in the deck (pro pick / all for swipe)

  // Visible-count is per-tab too (second screen can show 2 while this one shows 4).
  const cols = () => {
    const raw = sessionStorage.getItem('ms_procols') || localStorage.getItem('ms_procols') || '0';
    if (raw === '5' || raw === '6') return '4';
    return raw;
  };
  const setCols = (c) => {
    try { sessionStorage.setItem('ms_procols', c); } catch {}
    try { localStorage.setItem('ms_procols', c); } catch {} // seed new tabs
  };
  const swipeN = () => {
    const v = sessionStorage.getItem('ms_swipen') || localStorage.getItem('ms_swipen') || '1';
    return v === '2' ? 2 : 1;
  };
  const setSwipeN = (n) => {
    const v = +n === 2 ? '2' : '1';
    try { sessionStorage.setItem('ms_swipen', v); } catch {}
    try { localStorage.setItem('ms_swipen', v); } catch {}
  };
  const resolveN = (deck) => {
    let n = +cols();
    if (!n || n < 1) {
      const w = (deck?.clientWidth || window.innerWidth || 1200);
      n = w < 560 ? 1 : w < 900 ? 2 : w < 1300 ? 3 : 4;
    }
    return Math.max(1, Math.min(4, n));
  };
  const applySwipeN = () => {
    if (!swipe) return;
    const deck = el.querySelector('#proGrid');
    if (!deck) return;
    const n = swipeN();
    deck.style.setProperty('--pro-n', String(n));
    deck.dataset.n = String(n);
    el.querySelectorAll('#swipeNSeg button').forEach((b) => {
      b.classList.toggle('active', b.dataset.n === String(n));
    });
  };
  const applyCols = () => {
    if (swipe) return;
    const deck = el.querySelector('#proGrid');
    if (!deck) return;
    const n = resolveN(deck);
    deck.style.setProperty('--pro-n', String(n));
    el.querySelectorAll('#colSeg button').forEach((b) => b.classList.toggle('active', b.dataset.c === cols()));
    syncPickLabel();
  };

  const syncPickLabel = () => {
    const btn = el.querySelector('#proPickBtn');
    if (!btn) return;
    const picked = loadProKeys();
    const n = visibleItems.length;
    if (picked === null) btn.textContent = `Smart · ${n}`;
    else if (!picked.length) btn.textContent = 'None';
    else btn.textContent = `${picked.length} selected`;
  };

  const panelStep = (deck) => {
    const p = deck.querySelector('.pro-panel');
    if (!p) return deck.clientWidth;
    const gap = swipe ? 10 : 12;
    return p.getBoundingClientRect().width + gap;
  };
  const advance = (dir) => {
    const deck = el.querySelector('#proGrid');
    if (!deck) return;
    deck.scrollBy({ left: dir * panelStep(deck), behavior: 'smooth' });
  };

  /* Remember deck scroll index (no pip dots — Pro uses ◀▶, Swipe uses gesture) */
  const updateDeckIdx = () => {
    const deck = el.querySelector('#proGrid');
    if (!deck || !visibleItems.length) return;
    const step = panelStep(deck) || 1;
    const idx = Math.max(0, Math.min(visibleItems.length - 1, Math.round(deck.scrollLeft / step)));
    try { localStorage.setItem(swipe ? 'ms_swipe_idx' : 'ms_pro_idx', String(idx)); } catch {}
  };

  const openProPick = () => {
    const all = smartProSessions(workSessions());
    const cur = loadProKeys();
    const smartMode = cur === null;
    const selected = new Set(smartMode ? all.map((s) => s.key) : cur.filter((k) => !isAppSession(k)));
    const s = sheet(`
      <h2>Pro sessions</h2>
      <p class="muted small">Work desks only — harness chats live under Admin sessions. Pick which sit in this pro rail. Per tab, so a second monitor can hold a different set.</p>
      <div class="actions" style="margin-bottom:8px">
        <button class="btn ghost" id="ppSmart">Smart (busy → new → recent)</button>
        <button class="btn ghost" id="ppAll">All</button>
        <button class="btn ghost" id="ppNone">None</button>
      </div>
      <div class="pro-pick-list" id="ppList"></div>
      <div class="actions">
        <button class="btn ghost" id="ppCancel">Cancel</button>
        <button class="btn" id="ppSave">Save rail</button>
      </div>`);
    let useSmart = smartMode;
    const list = s.el.querySelector('#ppList');
    const drawList = () => {
      list.innerHTML = all.map((sess) => {
        const on = selected.has(sess.key);
        const busy = S.busy.has(sess.key);
        return `<label class="pro-pick-row ${on ? 'on' : ''}" data-k="${esc(sess.key)}">
          <input type="checkbox" ${on ? 'checked' : ''}>
          <span class="grow">
            <strong>${esc(sess.name || sess.title || sess.key)}</strong>
            <span class="small muted"> · ${esc(sess.repo || 'home')}</span>
            ${busy ? ' <span class="chip mini amber">● run</span>' : ''}
            ${isUnread(sess) ? ' <span class="chip mini blue">new</span>' : ''}
          </span>
        </label>`;
      }).join('') || '<div class="empty small">No sessions yet.</div>';
      list.querySelectorAll('.pro-pick-row').forEach((row) => {
        const cb = row.querySelector('input');
        const sync = () => {
          if (cb.checked) selected.add(row.dataset.k); else selected.delete(row.dataset.k);
          row.classList.toggle('on', cb.checked);
          useSmart = false;
        };
        cb.onchange = sync;
      });
    };
    drawList();
    s.el.querySelector('#ppSmart').onclick = () => {
      useSmart = true;
      selected.clear();
      all.forEach((sess) => selected.add(sess.key));
      drawList();
    };
    s.el.querySelector('#ppAll').onclick = () => {
      useSmart = false;
      all.forEach((sess) => selected.add(sess.key));
      drawList();
    };
    s.el.querySelector('#ppNone').onclick = () => {
      useSmart = false;
      selected.clear();
      drawList();
    };
    s.el.querySelector('#ppCancel').onclick = s.close;
    s.el.querySelector('#ppSave').onclick = () => {
      if (useSmart) saveProKeys(null);
      else {
        // keep relative order from current smart ranking among checked
        const order = all.map((sess) => sess.key).filter((k) => selected.has(k));
        saveProKeys(order);
      }
      s.close();
      keysSig = ''; // force panel rebuild
      draw();
    };
  };

  const shell = () => {
    const group = getViewGroup();
    el.innerHTML = `
      <div class="viewbar">
        <div class="section-title" style="margin:0">${group ? `Group · ${esc(group.name)}` : `Claude desk · ${esc(S.machine || '—')}`}</div>
        <span class="grow"></span>
        ${swipe || group ? '' : `
          <button class="btn ghost" id="proPickBtn" title="Choose sessions for this pro rail" style="font-size:12px;padding:5px 10px">Smart</button>`}
        ${swipe ? `
          <div class="seg" id="swipeNSeg" title="Panels visible at once">
            <button data-n="1">1</button>
            <button data-n="2">2</button>
          </div>` : `
          <div class="seg pro-nav" id="proNav" title="Scroll rail">
            <button type="button" data-dir="-1" aria-label="Previous">◀</button>
            <button type="button" data-dir="1" aria-label="Next">▶</button>
          </div>
          <div class="seg" id="colSeg" title="Panels visible at once">
            <button data-c="0">Auto</button>
            <button data-c="1">1</button><button data-c="2">2</button>
            <button data-c="3">3</button><button data-c="4">4</button>
          </div>`}
        ${viewSegHtml()}
        <div class="seg" style="margin-left: 4px;">
          <button id="newSessHeader" title="New session" style="font-size: 13px; padding: 5px 9px; color: var(--primary);">＋</button>
        </div>
      </div>
      <div class="${swipe ? 'swipe-deck' : 'pro-deck'}" id="proGrid"></div>`;
    el.querySelector('#newSessHeader').onclick = openNewSession;
    el.querySelectorAll('#colSeg button').forEach((b) => b.onclick = () => {
      setCols(b.dataset.c); applyCols(); updateDeckIdx();
    });
    el.querySelectorAll('#swipeNSeg button').forEach((b) => b.onclick = () => {
      setSwipeN(b.dataset.n); applySwipeN(); updateDeckIdx();
    });
    el.querySelector('#proPickBtn')?.addEventListener('click', openProPick);
    el.querySelectorAll('#proNav button').forEach((b) => b.onclick = () => advance(+b.dataset.dir));
    wireViewSeg(el);
    applyCols();
    applySwipeN();
    const deck = el.querySelector('#proGrid');
    deck.onscroll = () => requestAnimationFrame(updateDeckIdx);
    if (!swipe) {
      window.addEventListener('resize', applyCols, { passive: true });
      unsubs.push(() => window.removeEventListener('resize', applyCols));
    }
  };

  const bannerMeta = (p, s) => {
    p.root.querySelector('.pname').textContent = s.name;
    const ml = modelLabel(s);
    const pm = p.root.querySelector('.pmodel');
    if (pm) {
      pm.textContent = ml;
      pm.hidden = !ml || ml === 'default';
    }
    const helm = p.root.querySelector('.phelm');
    if (helm) helm.innerHTML = helmPillHtml(s);
    p.root.querySelector('.pctx').innerHTML = `${ctxChip(s)} ${partTicks(s)}`;
    updateAgo(p, s);
  };

  const updateAgo = (p, s) => {
    const busy = S.busy.has(s.key);
    p.root.classList.toggle('running', busy);
    p.ago.innerHTML = busy
      ? '<span class="chip mini amber">● running</span>'
      : `<span class="chip mini">idle</span> <span class="muted small">replied ${fmtAgo(s.lastUsed)}</span>`;
    const send = p.root.querySelector('.psend');
    const stop = p.root.querySelector('.pstop');
    send.textContent = '➤';
    send.classList.remove('stop');
    if (stop) stop.hidden = !busy;
    setPanelStatus(p, busy);
    updateDeckIdx();
  };

  // same done/working word as the full chat — pin "working" ONLY on the live
  // streaming bubble (never the previous finished reply)
  const livePanelStream = (p) => {
    if (p.stream?.root?.isConnected) return p.stream;
    p.stream = null;
    return null;
  };
  const setPanelStatus = (p, busy) => {
    const state = busy ? 'working' : 'done';
    p.feed.querySelectorAll('.statuschip').forEach((c) => c.remove());
    let meta = null;
    if (busy) {
      meta = livePanelStream(p)?.root?.querySelector('.meta-line');
      if (!meta) return; // no live bubble yet — chip appears once startAI runs
    } else {
      meta = p.lastDone?.querySelector('.meta-line');
      if (!meta) {
        const ais = [...p.feed.querySelectorAll('.msg.ai')];
        for (let i = ais.length - 1; i >= 0; i--) {
          if (!ais[i].querySelector('.bubble.streaming')) {
            meta = ais[i].querySelector('.meta-line');
            break;
          }
        }
      }
    }
    if (!meta) return;
    const cur = meta.querySelector('.statuschip');
    if (cur && cur.dataset.state === state) return;
    meta.insertAdjacentHTML('beforeend', busy
      ? '<span class="chip mini amber statuschip working" data-state="working">● working…</span>'
      : '<span class="chip mini green statuschip" data-state="done">✓ done</span>');
  };

  const panelHtml = (s) => `
    <div class="pro-panel" data-panel="${esc(s.key)}">
      <div class="pro-banner">
        <div class="pro-name-row">
          <span class="pdot"></span>
          <strong class="pname tap" title="Open full chat"></strong>
          <button class="iconbtn pexpand" title="Open full chat">⤢</button>
        </div>
        <div class="pro-pills">
          ${themeChipHtml(getSessionThemeId(s.key), { mini: true, title: 'Chat colors — this session' })}
          <span class="phelm"></span>
          <span class="chip mini pmodel"></span>
          <span class="pctx"></span>
          <span class="pro-ago"></span>
        </div>
      </div>
      <div class="pro-feed"><div class="skeleton"></div></div>
      <div class="pro-attach attach-row" hidden></div>
      <div class="pro-composer">
        <button class="pattach" title="Attach files">＋</button>
        <button type="button" class="pcreate" title="Create image, video or audio" aria-label="Create media">✦</button>
        <textarea rows="1" autocomplete="off" autocorrect="off" autocapitalize="off" placeholder="Message ${esc(s.name)}…"></textarea>
        <button type="button" class="pnl" title="New line (add line break)" aria-label="New line">↵</button>
        <button type="button" class="punstuck" title="Session stuck — unstick">🔄</button>
        <button type="button" class="pstop" hidden title="Stop run">◼</button>
        <button class="psend" title="Send">➤</button>
        <input type="file" class="pfiles" multiple hidden>
      </div>
    </div>`;

  const atBottom = (feed) => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 100;
  const stick = (feed) => { feed.scrollTop = feed.scrollHeight; };

  const aiMsgHtml = (t, key) => {
    const hardFail = isHardFail(t.ok, t.soft, t.text, t.error, t.softPromote);
    const bubble = hardFail
      ? failBubbleHtml(t.text, t.error)
      : mediaMarkdown(t.text || t.error || '', t.attachments, replySource(key, t));
    const win = !hardFail ? softWinChipHtml(t.softPromote, t.text, t.error) : '';
    const errChip = hardFail && t.error
      ? `<span class="chip mini red">✗ ${esc(String(t.error).slice(0, 60))}</span> · `
      : (win ? `${win.replace('chip green', 'chip mini green')} · ` : '');
    return `
    <div class="msg ai${hardFail ? ' fail' : ''}">
      ${(t.tools || []).length ? `<div class="toolchips">${t.tools.slice(0, 12).map((x) => `<span class="chip mini blue">🛠 ${esc(x.name || x)}</span>`).join('')}${t.tools.length > 12 ? `<span class="chip mini">+${t.tools.length - 12}</span>` : ''}</div>` : ''}
      <div class="bubble">${bubble}</div>
      ${mediaHtml(t.attachments)}
      <div class="meta-line">${errChip}${sessionStamp(t)} ${speakBtnsHtml(t.text || '')} ${copyBtnHtml(t.text || t.error || '')}</div>
    </div>`;
  };

  const addUser = (p, text, pending = false) => {
    if (p.feed.querySelector('.empty')) p.feed.innerHTML = '';
    p.feed.insertAdjacentHTML('beforeend', userMsgHtml(text, { pending }));
    stick(p.feed);
    return p.feed.lastElementChild;
  };
  const startAI = (p) => {
    const live = livePanelStream(p);
    if (live) return live;
    p.feed.insertAdjacentHTML('beforeend',
      `<div class="msg ai"><div class="toolchips"></div><div class="bubble streaming"></div><div class="meta-line"></div></div>`);
    const m = p.feed.lastElementChild;
    p.stream = { root: m, bubble: m.querySelector('.bubble'), chips: m.querySelector('.toolchips'), text: '' };
    stick(p.feed);
    return p.stream;
  };

  const paintPanelFeed = (p, key, r) => {
    p.feed.innerHTML = '';
    p.stream = null;
    let lastAI = null;
    for (const t of withCarlSends(r).slice(-40)) {
      if (t.role === 'carl-sent' || (t.role === 'user' && t.source === 'carl')) p.feed.insertAdjacentHTML('beforeend', carlSentHtml(t.text, t.ts, t.truncated));
      else if (t.role === 'user') { p.feed.insertAdjacentHTML('beforeend', userMsgHtml(t.text)); setDeliveryReceipt(p.feed.lastElementChild, {queueId:t.queueId}); }
      else if (t.role === 'rollover') p.feed.insertAdjacentHTML('beforeend', rolloverHtml(t.part));
      else if (t.role === 'handoff') p.feed.insertAdjacentHTML('beforeend', handoffHtml(t));
      else if (t.role === 'system') p.feed.insertAdjacentHTML('beforeend', systemHtml(t));
      else if (t.role === 'recap') {
        applySpeakPack(lastAI, { glance: t.text });
      } else if (t.role === 'walk') {
        applySpeakPack(lastAI, { walk: t.text });
      } else {
        p.feed.insertAdjacentHTML('beforeend', aiMsgHtml(t, p.key));
        lastAI = p.feed.lastElementChild;
      }
    }
    p.queueManager?.refresh();
    wireSpeak(p.feed);
    if (!p.feed.children.length) p.feed.innerHTML = '<div class="empty small">Fresh session — say the word.</div>';
    p.lastDone = lastAI;
    if (r.busy) S.busy.add(key); else S.busy.delete(key);
    // In-flight run: placeholder bubble so deltas don't land after a later user msg
    if (r.busy) startAI(p);
    const s = S.sessions.find((x) => x.key === key);
    if (s) updateAgo(p, s);
    stick(p.feed);
  };

  const loadFeed = (p, key) => {
    const gen = (p._loadGen = (p._loadGen || 0) + 1);
    const cached = loadTxCache(key);
    let paintedSig = '';
    if (cached && p.feed?.isConnected) {
      paintPanelFeed(p, key, cached);
      paintedSig = txSig(cached);
    }
    reqWithRetry('session.transcript', { key }, 35000, 6).then((r) => {
      if (p._loadGen !== gen || !p.feed?.isConnected) return; // stale / navigated away
      saveTxCache(key, r);
      if (paintedSig && paintedSig === txSig(r) && !p.stream) {
        if (r.busy) S.busy.add(key); else S.busy.delete(key);
        const s = S.sessions.find((x) => x.key === key);
        if (s) updateAgo(p, s);
        return;
      }
      paintPanelFeed(p, key, r);
    }).catch((e) => {
      if (p._loadGen !== gen || !p.feed?.isConnected || paintedSig) return;
      p.feed.innerHTML = `<div class="empty small">${esc(e.message)}
        <div style="margin-top:8px"><button type="button" class="btn small" data-retry>Retry</button></div></div>`;
      p.feed.querySelector('[data-retry]')?.addEventListener('click', () => loadFeed(p, key));
    });
  };

  const wirePanel = (p, key) => {
    const open = () => nav(`sessions/${encodeURIComponent(key)}`);
    const sess = () => S.sessions.find((x) => x.key === key);
    p.root.querySelector('.pname').onclick = open;
    p.root.querySelector('.pexpand').onclick = open;
    applySessionTheme(key, p.root);
    const wireThemeChip = () => {
      const chip = p.root.querySelector('.theme-chip');
      if (!chip) return;
      chip.onclick = (e) => {
        e.stopPropagation();
        openChatThemePicker(key, {
          scopeEl: p.root,
          sessionName: sess()?.name || key,
          onPick: () => {
            const next = themeChipHtml(getSessionThemeId(key), { mini: true, title: 'Chat colors — this session' });
            const wrap = document.createElement('div');
            wrap.innerHTML = next;
            chip.replaceWith(wrap.firstElementChild);
            wireThemeChip();
          },
        });
      };
    };
    wireThemeChip();
    const tray = document.createElement('div'); tray.className = 'queue-tray'; tray.hidden = true;
    p.feed.after(tray);
    p.queueManager = createQueueManager(tray, key, p.feed);
    req('queue.list', { sessionKey: key }).then(r => p.queueManager.set(r.items)).catch(() => {});
    const input = p.root.querySelector('textarea');
    p.root.querySelector('.pcreate').onclick = () => createMediaDraft(input);
    const sendBtn = p.root.querySelector('.psend');
    const draft = bindComposerDraft(input, { machine: S.machine, thread: key });
    composerDrafts.set(input, draft);
    unsubs.push(() => draft.destroy());
    input.oninput = () => { const s = sess(); if (s) updateAgo(p, s); };
    input.addEventListener('draftchange', input.oninput);

    // per-panel attachments (photos/files → this machine, paths injected into the prompt)
    // 2026-10-24: the draft keeps each upload, so the chips come back after leaving the page or a reload.
    const attachments = draft.savedAttachments();
    const attachRow = p.root.querySelector('.pro-attach');
    const fileInput = p.root.querySelector('.pfiles');
    const drawAtt = () => {
      draft.files(attachments);
      attachRow.hidden = attachments.length === 0;
      attachRow.innerHTML = attachments.map((a, i) => `
        <span class="chip mini ${a.failed || a.lost ? 'red' : a.done ? 'blue' : 'amber'}" data-att="${i}"${a.lost ? ' data-lost' : ''} title="${a.lost ? 'Not attached any more: tap to pick it again' : 'Tap to remove'}">
          📎 ${esc(a.name)}${attState(a, '')} ✕
        </span>`).join('');
      attachRow.querySelectorAll('[data-att]').forEach((c) => c.onclick = () => { attachments.splice(+c.dataset.att, 1); drawAtt(); if (c.hasAttribute('data-lost')) fileInput.click(); });
    };
    unsubs.push(draft.onFiles((files) => { if (upgradeWaiting(attachments, files)) drawAtt(); }));
    if (attachments.length) drawAtt();
    p.root.querySelector('.pattach').onclick = () => fileInput.click();
    fileInput.onchange = async () => {
      const files = [...fileInput.files];
      fileInput.value = '';
      for (const f of files) {
        const att = { name: f.name, pct: 0, done: false, failed: false };
        attachments.push(att); drawAtt();
        try { const end = await uploadToMachine(f, (pct) => { att.pct = pct; drawAtt(); }); att.path = end.path; att.done = true; }
        catch (e) { att.failed = true; toast(`Upload failed: ${e.message}`, 'err'); }
        drawAtt();
      }
    };

    const sendNote = sendNoteFor(input);
    const doSend = async () => {
      const typed = input.value.trim();
      const ready = attachments.filter((a) => a.done);
      if (attachments.some((a) => a.lost)) return toast(`${attachments.find((a) => a.lost).name} is not attached any more: tap its chip to pick it again, or remove it`, 'err');
      if (attachments.some((a) => !a.done && !a.failed)) return toast('Still uploading…', '');
      if (!typed && !ready.length) return;
      let text = typed || 'Take a look at the attached file(s).';
      if (ready.length) text = attachPreamble(ready.map((a) => a.path)) + text;
      if (sendBtn.disabled) return;
      // The box and the chips clear the moment he sends (2026-10-22); his line is on the page at once.
      sendNote(S.busy.has(key) ? 'Adding to the queue…' : '');
      const ticket = draft.begin(text);
      const sentAt = Date.now();
      for (const att of ready) { const i = attachments.indexOf(att); if (i >= 0) attachments.splice(i, 1); }
      drawAtt();
      const pend = addUser(p, text, true);
      (p.pendingSends || (p.pendingSends = [])).push({ el: pend, text });
      sendBtn.disabled = true;
      try {
        const r = await sendToSession(key, text);
        if (!r.accepted) throw new Error(r.reason || r.error || 'Send not confirmed.');
        draft.accepted(ticket);
        if (r.failed) sendNote(`It couldn’t start: ${r.error || 'unknown error'}. Send it again when you’re ready.`);
        else if (r.retained) sendNote(`Received, but no AI has room right now (${r.error || r.state}). It retries by itself; nothing behind it is blocked.`);
        else if (r.queued) { sendNote('Queued — this session will answer when ready.'); toast(r.position ? `Queued (#${r.position})` : 'Queued', ''); }
        else sendNote('');
      } catch (e) {
        if (/timeout|timed out/i.test(String(e.message || e))) {
          if (await acceptedAfterTimeout(key, text, sentAt)) {
            draft.accepted(ticket);
            settlePending(p.pendingSends || [], text);
            sendNote('Received by the bridge. Check the message status above.');
            return;
          }
          const i = p.pendingSends.findIndex((x) => x.el === pend); if (i >= 0) p.pendingSends.splice(i, 1);
          pend.remove();
          draft.restore(ticket);
          attachments.push(...ready); drawAtt();
          sendNote('Couldn’t confirm delivery. Check the conversation before sending again.');
          return;
        }
        // A real failure: his words and chips come back, with a plain note that retries on a tap.
        const i = p.pendingSends.findIndex((x) => x.el === pend); if (i >= 0) p.pendingSends.splice(i, 1);
        pend.remove();
        draft.restore(ticket);
        attachments.push(...ready); drawAtt();
        sendNote(`Didn’t send — it’s back in the box. Tap to retry. (${e.message})`, doSend);
        toast(e.message, 'err');
      }
      finally { sendBtn.disabled = false; }
    };
    // Same contract as the full chat: Enter sends, Shift+Enter newlines, and
    // an in-flight IME/dictation composition is never treated as a send.
    input.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.shiftKey) return;
      e.preventDefault();
      doSend();
    };
    const stopBtn = p.root.querySelector('.pstop');
    const unstuckP = p.root.querySelector('.punstuck');
    const nlBtn = p.root.querySelector('.pnl');
    if (nlBtn) {
      const insertNewline = (e) => {
        if (e) e.preventDefault();
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        const val = input.value;
        input.value = val.slice(0, start) + '\n' + val.slice(end);
        input.selectionStart = input.selectionEnd = start + 1;
        input.dispatchEvent(new Event('input'));
        input.focus();
      };
      nlBtn.addEventListener('pointerdown', (e) => e.preventDefault());
      nlBtn.addEventListener('mousedown', (e) => e.preventDefault());
      nlBtn.onclick = (e) => { insertNewline(e); };
    }
    sendBtn.onclick = () => { doSend(); };
    if (stopBtn) {
      stopBtn.onclick = async () => {
        try { await req('claude.stop', { sessionKey: key }); } catch (e) { toast(e.message, 'err'); }
      };
    }
    if (unstuckP) {
      unstuckP.onclick = () => requestUnstuck(key, { name: sess()?.name || key });
    }
  };

  const draw = () => {
    // Swipe/Pro = work desks only (harness chats → Admin sessions).
    // Group context (from a box on the dashboard) scopes both layouts.
    const items = swipe ? scopedWorkSessions() : proSessions();
    visibleItems = items;
    const pk = loadProKeys();
    const g = getViewGroup();
    const pickSig = (swipe || g)
      ? (g ? `group:${g.id}` : 'all')
      : (pk === null ? 'smart' : `pick:${pk.join(',')}`);
    const sig = `${pickSig}::${items.map((s) => s.key).join('|')}`;
    if (sig !== keysSig) {
      keysSig = sig;
      const grid = el.querySelector('#proGrid');
      panels.clear();
      grid.innerHTML = items.length ? items.map(panelHtml).join('') :
        (S.online
          ? (swipe
            ? '<div class="empty"><div class="big">💬</div>No work sessions yet.<br>Tap + to open one.</div>'
            : '<div class="empty"><div class="big">💬</div>No sessions in this pro rail.<br>Tap <strong>Smart</strong> / pick, or + for a new desk.</div>')
          : offlineEmptyHtml());
      for (const s of items) {
        const root = grid.querySelector(`[data-panel="${CSS.escape(s.key)}"]`);
        if (!root) continue;
        const p = { key:s.key, root, feed: root.querySelector('.pro-feed'), ago: root.querySelector('.pro-ago'), stream: null };
        panels.set(s.key, p);
        bannerMeta(p, s);
        wirePanel(p, s.key);
        wireTransport(p.feed); // Pro/Swipe rows carry the same transport strip
        loadFeed(p, s.key);
      }
      applyCols();
      syncPickLabel();
      wireOfflineSwitch(grid);
      if (!items.length && !S.online) maybeRefreshMachines(draw);
      const deck = el.querySelector('#proGrid');
      const idxKey = swipe ? 'ms_swipe_idx' : 'ms_pro_idx';
      const saved = Math.min(Math.max(0, items.length - 1), Math.max(0, +(localStorage.getItem(idxKey) || 0)));
      if (saved > 0) {
        requestAnimationFrame(() => {
          deck.scrollLeft = saved * panelStep(deck);
          updateDeckIdx();
        });
      } else updateDeckIdx();
    } else {
      for (const s of items) { const p = panels.get(s.key); if (p) bannerMeta(p, s); }
      syncPickLabel();
      updateDeckIdx();
    }
  };

  shell();
  draw();

  // Keep every panel's transport strip in step with the one shared player.
  unsubs.push(onSpeakState(paintTransport));
  paintTransport();

  // live events routed to the owning panel
  unsubs.push(on('claude.event', (m) => {
    const p = panels.get(m.key);
    const ev = m.ev || {};
    if (ev.kind === 'init') S.busy.add(m.key);
    if (ev.kind === 'done' || ev.kind === 'stopped') S.busy.delete(m.key);
    if (!p) return;
    if (ev.kind === 'user') {
      if (p.feed.querySelector('.empty')) p.feed.innerHTML = '';
      if (ev.source === 'carl') p.feed.insertAdjacentHTML('beforeend', carlSentHtml(ev.text, ev.ts));
      else setDeliveryReceipt(settlePending(p.pendingSends || (p.pendingSends = []), ev.text) || addUser(p, ev.text), ev);
      // Bridge accepted — scrub ghost draft from this panel's composer.
      const ta = p.root.querySelector('textarea');
      scrubGhostDraft(m.key, ev.text, ta);
      if (!ev.queued) { startAI(p); S.busy.add(m.key); }
    } else if (ev.kind === 'queue') {
      p.queueManager?.set(ev.items || []);
    } else if (ev.kind === 'init') {
      // failover / drainQueue have no user event — open a bubble before deltas
      if (!livePanelStream(p)) startAI(p);
      S.busy.add(m.key);
    } else if (ev.kind === 'delta') {
      const st = livePanelStream(p) || startAI(p);
      st.text += ev.text;
      st.bubble.textContent = st.text;
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'tool') {
      const st = livePanelStream(p) || startAI(p);
      st.chips.insertAdjacentHTML('beforeend', `<span class="chip mini blue">🛠 ${esc(ev.name)}</span>`);
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'activity') {
      if (!livePanelStream(p)) startAI(p);
      // phase only — full chat owns the elapsed chip; pro stays light
    } else if (ev.kind === 'done') {
      const st = livePanelStream(p) || startAI(p);
      st.text = ev.text || st.text;
      st.bubble.classList.remove('streaming');
      if (ev.soft) {
        // Soft failover / content-filter retry: no red — handoff/retry is the truth
        st.root.classList.remove('fail');
        if (!(st.text || '').trim()) st.bubble.innerHTML = md('_handing off…_');
        else st.bubble.innerHTML = mediaMarkdown(st.text, ev.attachments);
        mountReplyMedia(st.root, ev.attachments);
        st.root.querySelector('.meta-line').innerHTML =
          `<span class="chip mini amber">↻ ${esc(ev.failoverTo || 'next')}…</span>`;
        p.lastDone = st.root;
        p.stream = null;
        if (atBottom(p.feed)) stick(p.feed);
      } else {
        const hardFail = isHardFail(ev.ok, ev.soft, st.text, ev.error, ev.softPromote);
        st.root.classList.toggle('fail', hardFail);
        if (!hardFail) st.root.classList.remove('fail');
        st.bubble.innerHTML = hardFail
          ? failBubbleHtml(st.text, ev.error)
          : mediaMarkdown(st.text || (ev.ok || isSoftToolFalseFail(st.text, ev.error, ev.softPromote) ? '(no output)' : ''), ev.attachments, replySource(m.key, {...ev, runId:m.runId || ev.runId, text:st.text}));
        mountReplyMedia(st.root, ev.attachments);
        const bits = [];
        if (hardFail && ev.error) bits.push(`<span class="chip mini red">✗ ${esc(String(ev.error).slice(0, 80))}</span>`);
        else {
          const softChip = softWinChipHtml(ev.softPromote, st.text, ev.error);
          if (softChip) bits.push(softChip.replace('chip green', 'chip mini green'));
        }
        bits.push(sessionStamp({ ...ev, ts: Date.now() }));
        st.root.querySelector('.meta-line').innerHTML = `${bits.join(' · ')} ${speakBtnsHtml(st.text || '')}`;
        wireSpeak(st.root);
        if (ev.diffStat) {
          st.root.insertAdjacentHTML('beforeend', changeReviewHtml({ diffStat: ev.diffStat }));
        }
        p.lastDone = st.root;
        p.stream = null;
        if (atBottom(p.feed)) stick(p.feed);
      }
    } else if (ev.kind === 'recap') {
      applySpeakPack(p.lastDone, { glance: ev.text });
    } else if (ev.kind === 'walk') {
      applySpeakPack(p.lastDone, { walk: ev.text });
    } else if (ev.kind === 'rollover.start') {
      p.feed.insertAdjacentHTML('beforeend', wrappingHtml());
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'rollover.done') {
      // A failed / refused wrap did NOT roll — say so, never paint "archived".
      p.feed.insertAdjacentHTML('beforeend', ev.ok === false
        ? systemHtml({ text: `rollover wrap failed — still on part ${(+ev.part || 1)}${ev.error ? ` · ${ev.error}` : ''}` })
        : rolloverHtml(ev.part));
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'handoff') {
      const s = S.sessions.find((x) => x.key === m.key);
      if (s) s.provider = ev.to;
      p.feed.insertAdjacentHTML('beforeend', handoffHtml(ev));
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'prime') {
      p.feed.insertAdjacentHTML('beforeend', systemHtml({ text: ev.label, prime: ev.mode }));
      if (atBottom(p.feed)) stick(p.feed);
    } else if (ev.kind === 'stopped') {
      const st = livePanelStream(p);
      if (st) { st.bubble.classList.remove('streaming'); p.stream = null; }
      p.feed.insertAdjacentHTML('beforeend', '<div class="small muted" style="text-align:center">— stopped —</div>');
    }
    const s = S.sessions.find((x) => x.key === m.key);
    if (s) updateAgo(p, s);
  }), on('sessions', draw), on('snapshot', () => {
    draw();
    for (const [key, p] of panels) req('queue.list', { sessionKey: key }).then(r => p.queueManager?.set(r.items)).catch(() => {});
  }));

  // tick the "replied Xs ago" labels
  agoTimer = setInterval(() => {
    for (const s of S.sessions) { const p = panels.get(s.key); if (p) updateAgo(p, s); }
  }, 15000);
}

async function openNewSession() {
  let pickedProvider = S.info?.sharedPolicy?.defaultProvider || localStorage.getItem('ms_provider') || 'grok';
  const s = sheet(`
    <h2>New session</h2>
    <div class="field"><label>Name</label><input id="nsName" placeholder="Ops audit, AgentHub fix…" autofocus></div>
    <div class="field"><label>Repo / working folder</label>
      <input id="nsRepo" list="repoList" value="" placeholder="blank = home (full memory bank)">
      <datalist id="repoList"></datalist></div>
    <div class="field"><label>Brain</label><label><input type="checkbox" id="nsUseShared" ${S.info?.sharedPolicy?'checked':''}> Use shared defaults and keep the backups</label>
      <div id="nsProviderList" class="prov-pick-list"><div class="sub muted small">Loading…</div></div>
      <input type="hidden" id="nsProvider" value="${esc(pickedProvider)}"></div>
    <div class="field"><label id="nsModelLabel">Model</label>
      <select id="nsModel"><option value="">Default</option></select></div>
    <div class="actions"><button class="btn ghost" id="nsCancel">Cancel</button><button class="btn" id="nsGo">Open session</button></div>`);
  // repo suggestions = folders in Documents
  req('fs.list', { path: 'C:\\Users\\operator\\Documents' }).then((r) => {
    const dl = s.el.querySelector('#repoList');
    if (dl && r.items) dl.innerHTML = r.items.filter((i) => i.dir).map((i) => `<option value="${esc(r.path)}\\${esc(i.name)}">`).join('');
  }).catch(() => {});

  // The model menu follows the BRAIN (Lenny 2026-09-19: "silly that you can only
  // select the model if you're picking Claude"). Every helm's menu comes from the
  // same modelsFor() the chat header uses, so GPT's live catalog shows here too.
  // The pick is remembered per provider — switching brains must not carry an
  // Opus id onto Grok.
  const modelKey = (pid) => `ms_model_${pid}`;
  const paintModels = () => {
    const sel = s.el.querySelector('#nsModel');
    const label = s.el.querySelector('#nsModelLabel');
    if (!sel) return;
    const list = modelsFor(pickedProvider);
    const short = PROVIDER_SHORT[pickedProvider] || pickedProvider;
    if (label) label.textContent = `${short} model`;
    sel.innerHTML = list.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('')
      || '<option value="">Default</option>';
    const saved = localStorage.getItem(modelKey(pickedProvider))
      ?? (pickedProvider === 'anthropic' ? localStorage.getItem('ms_model') : null);
    const shared=s.el.querySelector('#nsUseShared')?.checked&&pickedProvider===S.info?.sharedPolicy?.defaultProvider?S.info.sharedPolicy.defaultModel:null;
    if(shared){if(!list.some(m=>m.id===shared))sel.insertAdjacentHTML('beforeend',`<option value="${esc(shared)}">Shared default · ${esc(shared)}</option>`);sel.value=shared;}
    else if (saved && list.some((m) => m.id === saved)) sel.value = saved;
  };

  const paintProvList = (provs) => {
    const list = s.el.querySelector('#nsProviderList');
    const hid = s.el.querySelector('#nsProvider');
    if (!list) return;
    const rows = (provs.length ? provs : [
      { id: 'anthropic', available: true },
      { id: 'codex', available: true },
      { id: 'grok', available: true },
      { id: 'antigravity', available: true },
      { id: 'opencode', available: true },
    ]).map((p) => {
      const name = PROVIDER_SHORT[p.id] || p.short || p.id;
      const on = p.id === pickedProvider;
      const off = !p.available;
      const badge = isMetered(p.id) ? '<span class="prov-badge metered">💸</span>'
        : isHeavy(p.id) ? '<span class="prov-badge metered" title="Loads a ~2 GB model into memory">🧠</span>'
        : (off ? '<span class="prov-badge off">off</span>' : '');
      return `<button type="button" class="prov-pick ${on ? 'on' : ''} ${off ? 'disabled' : ''}" data-pid="${esc(p.id)}" ${off ? 'disabled' : ''} aria-pressed="${on}">
        <span class="prov-pick-logo">${getProviderLogoSvg(p.id, 22)}</span>
        <span class="prov-pick-name">${esc(name)}${usageText(p) ? `<span class="sub small muted" style="display:block">${esc(usageText(p))}</span>` : ''}</span>
        ${badge}
        <span class="prov-pick-radio" aria-hidden="true"></span>
      </button>`;
    }).join('');
    list.innerHTML = rows;
    list.querySelectorAll('.prov-pick').forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        s.el.querySelector('#nsUseShared').checked=false;
        pickedProvider = btn.dataset.pid;
        if (hid) hid.value = pickedProvider;
        list.querySelectorAll('.prov-pick').forEach((b) => {
          const active = b.dataset.pid === pickedProvider;
          b.classList.toggle('on', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        paintModels();
      };
    });
    paintModels(); // providersCache is warm now — GPT's live catalog can render
  };
  loadProviders().then(paintProvList).catch(() => paintProvList([]));
  s.el.querySelector('#nsModel').onchange=()=>{s.el.querySelector('#nsUseShared').checked=false;};
  s.el.querySelector('#nsUseShared').onchange=()=>{if(s.el.querySelector('#nsUseShared').checked&&S.info?.sharedPolicy){pickedProvider=S.info.sharedPolicy.defaultProvider;s.el.querySelector('#nsProvider').value=pickedProvider;loadProviders().then(paintProvList);}paintModels();};
  paintModels(); // static catalog first, so the field is never empty while loading
  s.el.querySelector('#nsCancel').onclick = s.close;
  s.el.querySelector('#nsGo').onclick = async () => {
    const name = s.el.querySelector('#nsName').value.trim() || 'session';
    const key = (name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'session').slice(0, 40) + '-' + Date.now().toString(36).slice(-4);
    const provider = s.el.querySelector('#nsProvider').value || pickedProvider || 'anthropic';
    if (isMetered(provider) && !(await confirmSheet({
      title: `${PROVIDER_SHORT[provider] || provider} costs real money 💸`,
      body: `${PROVIDER_SHORT[provider] || provider} bills per message on a paid API key. Subscription brains (Claude, xAI, Antigravity, opencode) don't. Use it anyway?`,
      confirmText: 'Yes, use it', danger: false,
    }))) return;
    if (isHeavy(provider) && !(await confirmHeavy(provider))) return;
    localStorage.setItem('ms_provider', provider);
    const chosenModel = s.el.querySelector('#nsModel').value || '';
    localStorage.setItem(modelKey(provider), chosenModel);
    if (provider === 'anthropic') localStorage.setItem('ms_model', chosenModel);
    try {
      await req('session.create', {
        key, name,
        repo: s.el.querySelector('#nsRepo').value.trim() || null,
        model: chosenModel || null,
        provider,
        useSharedDefaults:s.el.querySelector('#nsUseShared').checked,
      });
      s.close();
      nav(`sessions/${encodeURIComponent(key)}`);
    } catch (e) { toast(e.message, 'err'); }
  };
}

/* ───────────── chat ───────────── */

let stream = null; // {key, root, bubble, chips, text} — MUST be in-document
let activeChatEl = null; // {key, modesBar, activityRail, el, paintModesBar, paintFeed, feedItems}



/** Compact helm mark for Pro banners — logo + short name, Inter, no 🔀. */
const helmPillHtml = (s) => {
  const p = s.provider || 'anthropic';
  const kind = isAgentic(p) ? 'an agentic pilot' : 'a fallback pilot';
  return `<span class="pro-helm brand-${esc(p)}" title="${esc(PROVIDER_LABEL[p] || p)} — ${kind}">
    ${getProviderLogoSvg(p, 14)}
    <span class="pro-helm-name">${esc(provShort(p))}</span>
  </span>`;
};

function renderChat(el, key) {
  // Drop any pointer from a previous visit — detached nodes eat deltas silently
  // and make the next `done` paint a brand-new bubble under later user turns.
  stream = null;
  // Dense chat chrome. Tabbar stays — desktop + phone, every screen.
  document.getElementById('app')?.classList.add('chat-immersive');
  const tabbar = document.getElementById('tabbar');
  if (tabbar) tabbar.hidden = false;
  const sess = () => S.sessions.find((x) => x.key === key) || { key, name: key };
  
  // Pre-load providers so switching / menus are latency-free — but AFTER the
  // transcript request below has gone out (ms-v166): providers.list used to
  // be the first RPC on chat open and, on a bridge that probes synchronously,
  // it held the loop 5–28 s while the chat sat on a skeleton.
  setTimeout(() => loadProviders().catch(() => {}), 0);

  el.innerHTML = `
    <div class="chat" id="chatRoot" data-session="${esc(key)}">
      <div class="chat-head dense">
        <!-- Skinny full-width name row: never crushed by icon cluster (was "MO…") -->
        <!-- One floating row (Lenny, 2026-10-15): ‹ name · helm chip · ⋯ ▾.
             No folder line. Pro and Swipe moved into the Switch session sheet;
             text size, Aloud and Feed moved down by the message box. -->
        <div class="chat-title-band">
          <button class="back" id="chatBack" aria-label="Back to sessions">‹</button>
          <div class="chat-title-main" title="${esc(sess().repo || 'home')}">
            <strong id="chatName">${esc(sess().name)}</strong>
          </div>
          <button type="button" id="chatLlmBtn" class="llm-btn-top chat-float-helm brand-anthropic" title="Switch model at the helm">
            <span class="llm-logo" id="chatLlmLogo"></span>
            <span class="chat-float-name"><span id="chatLlmName">Helm</span><span class="chat-float-dot" aria-hidden="true">·</span><span id="chatPartBadge" class="part-badge" title="Current conversation part"></span></span>
            <span class="llm-pct" id="chatLlmPct">Context unknown</span>
            <span class="chat-float-meter" aria-hidden="true"><span id="chatCtxBar" class="chat-float-meter-fill"></span></span>
          </button>
          <div class="chat-title-actions">
            <button type="button" class="title-view-btn title-menu-btn" id="chatMenu" title="Session options" aria-label="Session options">
              <span class="title-menu-dots" aria-hidden="true"></span>
            </button>
            <button type="button" class="title-view-btn title-view-chev" id="chatSwitch" title="Switch session (Pro and Swipe are in there too)" aria-label="Switch session">▾</button>
          </div>
        </div>
      </div>
      <div class="chat-body">
        <div class="chat-scroll" id="chatScroll"><div class="skeleton"></div></div>
        <aside class="activity-rail" id="activityRail" hidden>
          <div class="ar-head"><span>Live feed</span><button type="button" class="ar-x" id="feedClose" title="Close">✕</button></div>
          <div class="ar-list" id="feedList"><div class="sub muted small" style="padding:8px">No activity yet</div></div>
        </aside>
      </div>
      <button type="button" class="jump-live" id="jumpLive" hidden title="Jump to live">↓ live</button>
      <div class="run-status" id="runStatus" hidden></div>
      <div class="queue-tray" id="queueTray" hidden></div>
      <div class="decision-sticky" id="decisionSticky" hidden></div>
      <div class="modes-bar" id="modesBar" hidden></div>
      <div class="attach-row" id="attachRow" hidden></div>
      <div class="composer has-tools">
        <button class="mic" id="chatAttach" title="Attach files">＋</button>
        <div class="composer-tools" role="toolbar" aria-label="Message tools">
          <button type="button" class="ctool" id="chatQuick" title="Quick replies" aria-label="Quick replies">⚡</button>
          <button type="button" class="ctool" id="chatBrain" title="Second brain" aria-label="Second brain" aria-haspopup="dialog">🧠</button>
          <button type="button" class="ctool" id="chatModes" title="Modes" aria-label="Modes" aria-pressed="false">✦</button>
          <button type="button" class="ctool" id="chatCreateMedia" title="Create image, video or audio" aria-label="Create media">🎨</button>
          <button type="button" class="ctool" id="chatRecall" title="Search this chat's full archive" aria-label="Search this chat">🔍</button>
          <span class="ctool-sep" aria-hidden="true"></span>
          <span class="chat-float-font" role="group" aria-label="Chat text size" title="Chat text size">
            <button type="button" class="chat-font-btn" id="chatFontMinus" title="Smaller text" aria-label="Smaller text">−</button>
            <span class="chat-font-lbl" id="chatFontLbl">Aa</span>
            <button type="button" class="chat-font-btn" id="chatFontPlus" title="Larger text" aria-label="Larger text">+</button>
          </span>
          <button type="button" class="ctool" id="chatAloudMode" title="Aloud mode — replies collapse to a pill, the summary reads itself" aria-label="Aloud mode"><span class="aloud-orb-ico"></span></button>
          <button type="button" class="ctool" id="chatFeed" title="Live activity feed" aria-label="Activity feed" aria-pressed="false">📡</button>
        </div>
        <textarea id="chatInput" rows="1" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="true" placeholder="Message ${esc(S.machine)}… ( / for commands )"></textarea>
        <div class="composer-acts">
          ${micHtml('chatMic', 'Speak your message')}
          <button type="button" class="nl-btn" id="chatNewline" title="New line (add line break)" aria-label="New line">↵</button>
          <button type="button" class="unstuck-btn" id="chatUnstuck" hidden title="Session stuck — stop, clear poisoned resume, recover">🔄</button>
          <button type="button" class="stop-btn" id="chatStop" hidden title="Stop run">◼</button>
          <button class="send" id="chatSend" title="Send">➤</button>
        </div>
        <input type="file" id="chatFiles" multiple hidden>
      </div>
      <div id="llmDropdown" class="llm-dropdown" hidden></div>
    </div>`;

  const scroll = el.querySelector('#chatScroll');
  // The Muse look (chat-look.js, 2026-10-22): the app bar steps aside (⋯ wears the dot while the
  // bell or Carl's inbox has something); nothing is written under a message — the cost, the
  // seconds and the time move into the column a swipe left reveals; a tap on a bubble shows
  // its speak and copy buttons.
  injectChatLook();
  unsubs.push(enterChat({ dotHosts: [el.querySelector('#chatMenu')] }));
  const reveal = wireReveal(scroll);
  unsubs.push(() => reveal.destroy());
  unsubs.push(adoptMetaLines(scroll));
  const onSummaries = () => foldRowsIn(scroll);
  document.addEventListener('mu-summaries', onSummaries);
  unsubs.push(() => document.removeEventListener('mu-summaries', onSummaries));
  unsubs.push(wireActsTap(scroll, '.msg', '.bubble'));
  const runStatus = el.querySelector('#runStatus');
  const jumpLive = el.querySelector('#jumpLive');
  const queueTray = el.querySelector('#queueTray');
  const decisionSticky = el.querySelector('#decisionSticky');
  const modesBar = el.querySelector('#modesBar');
  const activityRail = el.querySelector('#activityRail');
  const feedList = el.querySelector('#feedList');
  const input = el.querySelector('#chatInput');
  el.querySelector('#chatCreateMedia').onclick = () => createMediaDraft(input);
  const sendBtn = el.querySelector('#chatSend');
  const stopBtn = el.querySelector('#chatStop');
  const unstuckBtn = el.querySelector('#chatUnstuck');
  // THE chat shell on a build session: the page is marked as mounting it, the helm chip is its helm chip and the
  // hairline under it is its memory bar (drawCtx paints both from sessionMemory); the 🔄 button is its Stuck?.
  {
    const root = el.querySelector('#chatRoot');
    const meterEl = el.querySelector('.chat-float-meter');
    const helmBtn = el.querySelector('#chatLlmBtn');
    if (helmBtn) helmBtn.dataset.cshHelm = '';
    if (meterEl) meterEl.dataset.cshMem = '';
    if (unstuckBtn) { unstuckBtn.dataset.cshStuck = ''; unstuckBtn.setAttribute('aria-label', 'Stuck? Stop, clear and recover this session'); }
    const shellChrome = mountShellChrome({ root, agent: `session:${key}`, kind: 'session', yesAgent: null });
    unsubs.push(() => shellChrome.destroy());
  }
  const dropdown = el.querySelector('#llmDropdown');
  const llmBtn = el.querySelector('#chatLlmBtn');

  const chatRoot = el.querySelector('#chatRoot');
  // Aloud chat mode — orb at the top of the thread, replies as karaoke pills.
  aloudChat.enter(chatRoot, key, el.querySelector('#chatScroll'));
  aloudChat.setName((S.sessions || []).find((x) => x.key === key)?.name || key);
  unsubs.push(() => aloudChat.leave());
  {
    const amBtn = el.querySelector('#chatAloudMode');
    if (amBtn) {
      amBtn.classList.toggle('on', aloudChat.isOn());
      amBtn.onclick = () => {
        aloudChat.setOn(!aloudChat.isOn());
        cleanup();
        el.innerHTML = '';
        renderChat(el, key);
      };
    }
  }
  applySessionTheme(key, chatRoot);
  { const onApp = () => applySessionTheme(key, chatRoot); document.addEventListener('mu-app-theme', onApp); unsubs.push(() => document.removeEventListener('mu-app-theme', onApp)); }
  applyChatFontScale(getChatFontScale(), chatRoot);
  // The floating header's real height decides where the thread starts.
  {
    const head = chatRoot.querySelector('.chat-head');
    if (head && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        chatRoot.style.setProperty('--chat-head-h', `${Math.max(36, Math.round(head.offsetHeight - 10))}px`);
      });
      ro.observe(head);
      unsubs.push(() => ro.disconnect());
    }
  }

  // Theme moved to Session options (⋯) — 2026-10-14.
  const openThemeForChat = () => {
    openChatThemePicker(key, {
      scopeEl: chatRoot,
      sessionName: sess().name,
    });
  };

  // Chat type size Aa −/+ (global on this device)
  const paintFontTool = () => {
    const scale = getChatFontScale();
    applyChatFontScale(scale, chatRoot);
    const lbl = el.querySelector('#chatFontLbl');
    const minus = el.querySelector('#chatFontMinus');
    const plus = el.querySelector('#chatFontPlus');
    if (lbl) {
      // 100% = default; show % only when stepped away so the pill stays compact
      lbl.textContent = scale === 1 ? 'Aa' : `${Math.round(scale * 100)}%`;
    }
    if (minus) minus.disabled = scale <= CHAT_FONT_SCALES[0];
    if (plus) plus.disabled = scale >= CHAT_FONT_SCALES[CHAT_FONT_SCALES.length - 1];
  };
  el.querySelector('#chatFontMinus')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepChatFontScale(-1);
    paintFontTool();
  });
  el.querySelector('#chatFontPlus')?.addEventListener('click', (e) => {
    e.stopPropagation();
    stepChatFontScale(1);
    paintFontTool();
  });
  paintFontTool();

  el.querySelector('#chatBack').onclick = () => {
    setViewGroup('');
    setViewMode(dashView());
    nav(sessionListRoute(key));
  };
  el.querySelector('#chatMenu').onclick = () => sessionMenu(key);
  el.querySelector('#chatRecall').onclick = () => openRecallSheet(key, sess().name);
  const enterDeskView = (mode) => {
    const own = findGroupFor(key);
    if (own) setViewGroup(own.id);
    else setViewGroup('');
    setViewMode(mode);
    nav(sessionListRoute(key));
  };
  el.querySelector('#chatGoPro')?.addEventListener('click', (e) => {
    e.stopPropagation();
    enterDeskView('pro');
  });
  el.querySelector('#chatGoSwipe')?.addEventListener('click', (e) => {
    e.stopPropagation();
    enterDeskView('swipe');
  });

  // Brain: one button by the message box; tap opens the picker (Off · auto ·
  // a helm). Lit when a second opinion is on.
  const paintSbBtn = () => {
    const btn = el.querySelector('#chatBrain');
    if (!btn) return;
    const sb = sess().secondBrain;
    const on = !!sb && sb !== false;
    const who = !on ? '' : ((sb === true || sb === 'auto') ? 'auto' : (PROVIDER_SHORT[sb] || sb));
    btn.classList.toggle('on', on);
    btn.title = on ? `Second brain: ${who} — tap to change or turn off` : 'Second brain: off — tap to turn on';
    btn.setAttribute('aria-label', btn.title);
  };
  const openBrainForChat = () => openSecondBrainPicker(key, { onChange: paintSbBtn });
  el.querySelector('#chatBrain')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openBrainForChat();
  });
  paintSbBtn();
  const quickHeadBtn = el.querySelector('#chatQuick');
  const paintQuickHead = () => {
    if (!quickHeadBtn) return;
    const mode = getQuickReplyMode();
    quickHeadBtn.classList.toggle('on', mode !== 'off');
    quickHeadBtn.title = mode === 'off'
      ? 'Quick replies off — tap to turn on'
      : `Quick replies: ${mode}`;
  };
  paintQuickHead();
  if (quickHeadBtn) quickHeadBtn.onclick = () => openQuickReplyPicker(paintQuickHead);
  el.querySelector('#chatSwitch').onclick = () => openSessionSwitcher(key);
  const syncFeedBtn = () => {
    const btn = el.querySelector('#chatFeed');
    if (!btn) return;
    const open = !activityRail.hidden;
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-pressed', open ? 'true' : 'false');
  };
  el.querySelector('#feedClose').onclick = () => {
    activityRail.hidden = true;
    syncFeedBtn();
  };
  refreshSkills(); // so "/" surfaces the machine's real skills, not just snippets

  // LLM Switcher Dropdown — every provider expands to its model list
  let activeTab = 'subscription';
  let expandedProvider = null;

  const renderLlmDropdown = async () => {
    const s = sess();
    const curProv = s.provider || 'anthropic';
    const curModel = s.model || '';
    const visibleProvs = await loadProviders({ force: !!S.online && !providersCache });

    const filtered = visibleProvs.filter((p) =>
      activeTab === 'subscription' ? isSubProvider(p.id) : !isSubProvider(p.id)
    );
    // Subscription tab shows the ladder itself (Nov 17, 2026): rows follow the
    // live policy order the bridge synced (the gate document's build ladder),
    // not the static catalog order. Providers outside the policy keep their
    // catalog order after the ladder rows (sort is stable).
    if (activeTab === 'subscription' && Array.isArray(providersPolicyOrder) && providersPolicyOrder.length) {
      const rank = new Map(providersPolicyOrder.map((id, i) => [id, i]));
      filtered.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : 1e3) - (rank.has(b.id) ? rank.get(b.id) : 1e3));
    }

    let listHtml = '';
    for (const p of filtered) {
      const active = curProv === p.id;
      const models = modelsFor(p.id);
      const isExpanded = expandedProvider === p.id
        || (active && (expandedProvider === null || expandedProvider === undefined));

      // "off" only after a real providers.list — empty fallback catalog is not truth.
      const knownOff = !!(providersCache && (!p.available || p.killed));
      const badge = p.killed
        ? '<span class="prov-badge off">killed</span>'
        : (knownOff
          ? '<span class="prov-badge off">off</span>'
          : (isMetered(p.id) ? '<span class="prov-badge metered">💸</span>'
            : isHeavy(p.id) ? '<span class="prov-badge metered" title="Loads a ~2 GB model into memory">🧠</span>' : ''));

      listHtml += `
        <div class="llm-item-container brand-${p.id} ${active ? 'active-helm' : ''}">
          <button type="button" class="llm-item ${active ? 'active' : ''} ${knownOff ? 'disabled' : ''}" data-pid="${esc(p.id)}">
            <div class="llm-icon">${getProviderLogoSvg(p.id)}</div>
            <div class="llm-name-group">
              <div class="llm-name">${esc(PROVIDER_SHORT[p.id] || p.short || p.id)}</div>
              ${usageText(p) ? `<div class="sub small muted llm-usage">${esc(usageText(p))}</div>` : ''}
            </div>
            ${badge}
            <span class="llm-expand-chev" style="${isExpanded ? 'transform: rotate(180deg)' : ''}">▾</span>
          </button>
          ${isExpanded ? `
            <div class="llm-models-list">
              ${models.map((m) => {
                const modelActive = active && (canonModelId(curModel) === m.id || (m.id === '' && !curModel));
                return `
                  <button type="button" class="llm-model-opt ${modelActive ? 'active' : ''}" data-pid="${esc(p.id)}" data-model="${esc(m.id)}" ${knownOff && !active ? 'disabled' : ''}>
                    <span class="dot"></span>
                    <span class="model-name">${esc(m.name)}</span>
                  </button>
                  ${modelActive && m.efforts?.length ? `<label class="sub small" style="display:block;padding:6px 16px 12px">Reasoning effort
                    <select class="voice-tier-sel llm-effort" aria-label="Reasoning effort" data-pid="${esc(p.id)}" data-model="${esc(m.id)}">
                      ${m.efforts.map(e => `<option value="${esc(e)}" ${e === (s.effort || m.defaultEffort) ? 'selected' : ''}>${esc(effortName(e))}</option>`).join('')}
                    </select></label>` : ''}
                `;
              }).join('') || '<div class="sub muted small" style="padding:12px">Model catalog unavailable. Reconnect this machine to refresh.</div>'}
            </div>
          ` : ''}
        </div>
      `;
    }

    const warningBanner = activeTab === 'api' ? `
      <div class="llm-warning">
        ⚠️ Paid API keys will be used. Every sent message and tool invocation incurs real-time costs on your personal API balances.
      </div>
    ` : '';

    dropdown.innerHTML = `
      <div class="llm-tabs">
        <button type="button" class="llm-tab ${activeTab === 'subscription' ? 'active' : ''}" data-tab="subscription">Subscription</button>
        <button type="button" class="llm-tab ${activeTab === 'api' ? 'active' : ''}" data-tab="api">API Keys 💸</button>
      </div>
      <div class="llm-list">
        ${listHtml || '<div class="sub muted small" style="padding:10px">No providers in this tab</div>'}
      </div>
      ${warningBanner}
    `;

    dropdown.querySelectorAll('.llm-tab').forEach((tab) => {
      tab.onclick = (e) => {
        e.stopPropagation();
        activeTab = tab.dataset.tab;
        expandedProvider = null;
        renderLlmDropdown();
      };
    });

    dropdown.querySelectorAll('.llm-item').forEach((item) => {
      item.onclick = async (e) => {
        e.stopPropagation();
        const pid = item.dataset.pid;
        const pObj = visibleProvs.find((x) => x.id === pid);
        if (!pObj) return;
        // Always expand/collapse — model pick commits the switch
        expandedProvider = expandedProvider === pid ? '' : pid;
        renderLlmDropdown();
      };
    });

    dropdown.querySelectorAll('.llm-model-opt').forEach((opt) => {
      opt.onclick = async (e) => {
        e.stopPropagation();
        if (opt.disabled) return;
        await performLlmSwitch(opt.dataset.pid, opt.dataset.model);
      };
    });
    dropdown.querySelectorAll('.llm-effort').forEach(sel => {
      sel.onclick = e => e.stopPropagation();
      sel.onchange = () => performLlmSwitch(sel.dataset.pid, sel.dataset.model, sel.value);
    });
  };

  // ── Governed helm picks (checklist D9 wiring, Nov 16, 2026) ──
  // For a GOVERNED build session, a pick in this panel routes through
  // the counting gate instead of the bridge-local path: the gate
  // executes the switch (Subscription tab) or the owner pin (API Keys
  // tab) and logs it in its chain; the card then re-seats from the
  // gate's recorded position via session.gateapply, and the toast
  // names where the gate actually landed the session — including a
  // drop to the next step with usage when the picked pool is empty
  // (Lenny's ruled manual-switch behaviour). A gate refusal is shown
  // and the helm stays where the gate has it: for governed sessions
  // there is NO silent fallback to session.setprovider. Ungoverned
  // sessions keep the pre-gate path in performLlmSwitch, untouched.
  //
  // Mirror of bridge/lib/gate-session.js poolForProvider (pure; the
  // two are held equal by the helm wiring check): Anti-Gravity splits
  // by model group — Gemini models ride subscription-antigravity,
  // Claude / GPT-OSS models ride subscription-antigravity-partner.
  const gatePoolForPick = (pid, model) => {
    const m = String(model || '');
    switch (pid) {
      case 'anthropic': return 'subscription-anthropic';
      case 'anthropiccredits': return 'subscription-anthropiccredits';
      case 'antigravity': return /^(claude|gpt-oss)/i.test(m) || /^(Claude|GPT-OSS)\s/.test(m)
        ? 'subscription-antigravity-partner' : 'subscription-antigravity';
      case 'codex': return 'subscription-codex';
      case 'grok': return 'subscription-grok';
      case 'opencode': return 'subscription-opencode';
      case 'muse': return 'subscription-muse';
      case 'openai': return 'paid-openai-api';
      case 'gemini': return 'paid-gemini-api';
      default: return null;
    }
  };
  const gateSessionId = () => 'desk:' + String(key).toLowerCase();
  const gateDoor = (action, body) => api('/api/gate/session/' + action, { method: 'POST', body: JSON.stringify(body) });
  // The gate's recorded position for this session, read through the
  // desk's own registry door (the readout the Gate Registry renders).
  const gatePosition = async () => {
    const reg = await api('/api/gate/registry').catch(() => null);
    const rows = (reg && Array.isArray(reg.sessions)) ? reg.sessions : [];
    return rows.find((x) => x.session_id === gateSessionId()) || null;
  };

  const performGovernedSwitch = async (pid, model, effort) => {
    const pool = gatePoolForPick(pid, model);
    if (!pool) {
      toast(`The gate has no pool for ${PROVIDER_SHORT[pid] || pid} — a governed session's pick cannot be routed there. Nothing changed.`, 'err');
      return;
    }
    const sid = gateSessionId();
    let gateTo = pool;
    let landedNote = '';
    if (isSubProvider(pid)) {
      // On-ladder pick. A subscription pick means "back on the
      // ladder": clear an owner pin first, then the gate switches.
      const pos = await gatePosition();
      if (pos && pos.pin_pool) {
        const un = await gateDoor('unpin', { session_id: sid });
        if (!un || un.error) {
          toast(`Gate refused the unpin — this session stays pinned to ${pos.pin_pool}. ${un && un.error ? un.error : ''}`, 'err');
          return;
        }
      }
      let res = await gateDoor('switch', { session_id: sid, target_pool: pool });
      // Leaving a DRY pool: the gate will not fund a move out of a
      // latched pool — it offers Lenny the checkpoint seed instead.
      // Ask in the panel's own confirm sheet; retry only on his yes.
      if (res && res.error && Array.isArray(res.options) && res.options.includes('seed_from_checkpoint')) {
        const yes = await confirmSheet({
          title: 'Current pool is dry',
          body: `${res.error}. Switch anyway, seeding the new helm from this session's latest checkpoint?`,
          confirmText: 'Switch from checkpoint', danger: false,
        });
        if (!yes) { toast(`Gate refused the switch: ${res.error}`, 'err'); return; }
        res = await gateDoor('switch', { session_id: sid, target_pool: pool, seed: 'checkpoint' });
      }
      if (!res || res.error) {
        toast(`Gate refused the switch — the helm stays where the gate has it. ${res && res.error ? res.error : ''}`, 'err');
        return;
      }
      gateTo = res.to || pool;
      if (res.skipped_empty_target) landedNote = ` — ${pool} was empty, so the gate landed the next step with usage`;
    } else {
      // API Keys pick = the owner pin: hold this session on the paid
      // pool, off the ladder, until a subscription pick unpins it.
      // (The paid confirm sheet in performLlmSwitch already ran.)
      const res = await gateDoor('pin', { session_id: sid, pool, ...(model ? { model } : {}) });
      if (!res || res.error) {
        toast(`Gate refused the pin — nothing changed. ${res && res.error ? res.error : ''}`, 'err');
        return;
      }
      gateTo = res.pinned || pool;
      if (res.credit_warning) landedNote = ` — ⚠ ${res.credit_warning}`;
    }
    // Re-seat the card from the gate's recorded position. The bridge
    // refuses the apply while a turn is running; surface that — the
    // gate's position is the record and the card seats at the next
    // gate event. Never fall back to the local path.
    let applied = null;
    try { applied = await req('session.gateapply', { key }); } catch (e) { applied = { error: e.message }; }
    if (!applied || applied.error) {
      toast(`The gate moved this session to ${gateTo}${landedNote}, but the card could not seat it now (${(applied && applied.error) || 'no reply'}). The gate's position stands.`, 'err');
      return;
    }
    // Effort is a runner detail the gate does not govern. When the
    // pick came from the effort select, write the effort back against
    // the helm exactly as the gate seated it (provider/model read
    // back from the bridge, never the local guess) so only the
    // effort changes.
    if (effort) {
      try {
        const seated = await req('session.gateinfo', { key });
        if (seated && seated.provider) {
          await req('session.setprovider', { key, provider: seated.provider, model: seated.model, effort });
        }
      } catch { /* the gate seat stands; the effort keeps its prior value */ }
    }
    toast(`Gate helm → ${applied.pool}${applied.pinned ? ' (pinned)' : ''}${landedNote}`, 'ok');
    dropdown.hidden = true;
    expandedProvider = null;
  };

  const performLlmSwitch = async (pid, model, effort) => {
    if (isMetered(pid) && !(await confirmSheet({
      title: `${PROVIDER_SHORT[pid] || pid} costs real money 💸`,
      body: `${PROVIDER_LABEL[pid] || pid} bills per message on a paid API key — every reply spends. Grok and opencode-free don't. Put it at the helm anyway?`,
      confirmText: 'Yes, use it', danger: false,
    }))) {
      dropdown.hidden = true;
      return;
    }
    if (isHeavy(pid) && !(await confirmHeavy(pid))) {
      dropdown.hidden = true;
      return;
    }

    try {
      // Governed sessions route the pick through the counting gate
      // (D9 wiring, Nov 16, 2026); the bridge's gateinfo is the
      // authority on governed status. Ungoverned sessions keep the
      // pre-gate local path below, byte for byte.
      const gateInfo = await req('session.gateinfo', { key }).catch(() => null);
      if (gateInfo && gateInfo.governed) { await performGovernedSwitch(pid, model, effort); return; }
      const selected = modelsFor(pid).find(m => m.id === (model || ''));
      await req('session.setprovider', { key, provider: pid, model: model || null, effort: effort || selected?.defaultEffort || null });
      toast(`Helm → ${PROVIDER_SHORT[pid] || pid}${model ? ` (${model})` : ''}${effort ? ` · ${effortName(effort)}` : ''}`, 'ok');
      dropdown.hidden = true;
      expandedProvider = null;
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  llmBtn.onclick = (e) => {
    e.stopPropagation();
    const open = dropdown.hidden;
    if (open) {
      renderLlmDropdown();
      dropdown.hidden = false;
    } else {
      dropdown.hidden = true;
    }
  };

  const handleDocClick = (e) => {
    if (dropdown && !dropdown.hidden && !llmBtn.contains(e.target) && !dropdown.contains(e.target)) {
      dropdown.hidden = true;
    }
  };
  document.addEventListener('click', handleDocClick);
  unsubs.push(() => document.removeEventListener('click', handleDocClick));

  // ── Mode prompts bar (toolbar Modes switch shows/hides purple strip) ──
  const paintModesBar = (prompts) => {
    modesBar.innerHTML = `
      <div class="modes-label">Modes · tap to copy</div>
      <div class="modes-chips">${(prompts || []).map((p) =>
        `<button type="button" class="mode-chip" data-mid="${esc(p.id)}" title="${esc((p.text || '').slice(0, 120))}">${esc(p.emoji || '✦')} ${esc(p.name)}</button>`
      ).join('')}</div>`;
    modesBar.querySelectorAll('.mode-chip').forEach((btn) => {
      btn.onclick = async () => {
        const p = (prompts || []).find((x) => x.id === btn.dataset.mid);
        if (p) await copyModePrompt(p);
      };
    });
  };
  const syncModesBtn = () => {
    const btn = el.querySelector('#chatModes');
    if (!btn) return;
    const open = !modesBar.hidden;
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    btn.title = open ? 'Modes showing — tap to hide' : 'Modes — tap for prompt chips';
  };
  // Modes open just above the message box (Lenny: "a pop-up at the lower end").
  const toggleModes = async () => {
    const open = modesBar.hidden;
    modesBar.hidden = !open;
    syncModesBtn();
    if (open) {
      const prompts = await loadModePrompts();
      paintModesBar(prompts);
    }
  };
  const cbModes = el.querySelector('#chatModes');
  if (cbModes) {
    cbModes.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleModes();
    };
  }
  syncModesBtn();
  loadModePrompts().then((p) => paintModesBar(p)).catch(() => {});

  // ── Activity / vault feed rail ──
  // paintFeed/pushFeed MUST be declared before activeChatEl — using them in the
  // object literal first hit the const TDZ and aborted renderChat mid-setup
  // (list view opened a shell with a forever skeleton; pro/swipe never hit this).
  const feedItems = [];
  const paintFeed = () => {
    if (!feedItems.length) {
      feedList.innerHTML = '<div class="sub muted small" style="padding:8px">No activity yet — tools, vault, spend show up here live.</div>';
      return;
    }
    feedList.innerHTML = feedItems.slice(0, 50).map(feedItemHtml).join('');
  };
  const pushFeed = (item) => {
    if (!item) return;
    feedItems.unshift(item);
    if (feedItems.length > 60) feedItems.length = 60;
    if (!activityRail.hidden) paintFeed();
  };
  activeChatEl = {
    key, modesBar, activityRail, el, paintModesBar, paintFeed, feedItems,
    syncModesBtn, paintSbBtn,
    // Session options (⋯) reaches the same controls (2026-10-14).
    toggleModes, openBrain: openBrainForChat, openTheme: openThemeForChat,
    openQuick: () => openQuickReplyPicker(paintQuickHead),
    toggleReveal: () => reveal.toggle(),
  };
  const cbFeed = el.querySelector('#chatFeed');
  if (cbFeed) {
    cbFeed.onclick = async () => {
      const open = activityRail.hidden;
      activityRail.hidden = !open;
      syncFeedBtn();
      if (open) {
        try {
          const r = await req('activity.list', { sessionKey: key }, 8000);
          feedItems.length = 0;
          for (const it of (r.items || [])) feedItems.push(it);
          paintFeed();
        } catch { paintFeed(); }
      }
    };
  }

  // always-visible context meter + part indicator — the "how full is this
  // session's brain" gauge; auto-rollover fires at 92% bridge-side.
  const partIndicator = (part) => `Archive ${part}`;
  const drawCtx = () => {
    const s = sess();
    const meter = sessionContextLabel(s);
    const part = meter.part;
    // THE shell's memory reading (chat-shell.js): steps at 80 / 95 percent of the Core line, wrap states.
    const mem = sessionMemory(s);
    const pct = mem.fill;
    const cls = mem.step === 'hot' || mem.step === 'failed' ? 'red' : mem.step === 'warm' || mem.step === 'wrapping' ? 'amber' : '';
    const pctLabel = mem.step === 'unknown' ? meter.label : mem.label;

    // Track under header: hide the empty dashed line when usage is 0.
    // Title-band % was a duplicate of the helm pill — dropped; helm keeps the number.
    // The old full-width line under the header is gone (2026-10-14): a
    // hairline under the helm chip carries the same reading.
    const ctxBar = el.querySelector('#chatCtxBar');
    if (ctxBar) {
      ctxBar.style.width = `${Math.min(100, pct)}%`;
      ctxBar.className = `chat-float-meter-fill${cls ? ` ${cls}` : ''}`;
      const bar = ctxBar.parentElement;
      if (bar) { bar.dataset.step = mem.step; bar.dataset.part = String(mem.part); bar.title = mem.title; }
    }

    // Helm pill: brand + name + 0% (was moved off this tab — put it back).
    const llmLogo = el.querySelector('#chatLlmLogo');
    const llmName = el.querySelector('#chatLlmName');
    const llmPct = el.querySelector('#chatLlmPct');
    if (llmLogo) {
      const p = s.provider || 'anthropic';
      llmLogo.innerHTML = getProviderLogoSvg(p, 20);
      llmBtn.className = `llm-btn-top chat-float-helm brand-${p}`;
      const short = PROVIDER_SHORT[p] || p;
      if (llmName) llmName.textContent = short;
      if (llmPct) {
        llmPct.textContent = pctLabel;
        // unknown: the words stay for the title and readers; the chip hides them (they pushed it off a phone, 2026-10-27)
        llmPct.className = `llm-pct${cls ? ` ${cls}` : ''}${mem.step === 'unknown' ? ' unknown' : ''}`;
      }
      llmBtn.dataset.step = mem.step;
      llmBtn.title = `${short}: ${mem.step === 'unknown' ? meter.detail : mem.title} — tap to switch helm`;
    }

    // Update part badge
    const badge = el.querySelector('#chatPartBadge');
    if (badge) {
      badge.innerHTML = partIndicator(part);
      badge.title = `Archive ${part} of the stitched conversation. Model handoffs preserve history and do not increment archive numbers.`;
    }

    // Second-brain header — toggle state (paintSbBtn owns ico/label)
    paintSbBtn();
  };
  drawCtx();
  unsubs.push(on('sessions', drawCtx));

  const atBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120;
  const stick = () => { scroll.scrollTop = scroll.scrollHeight; updateJump(); };
  const updateJump = () => {
    // ↓ live FAB: only when mid-run and scrolled up (long forever-chats)
    jumpLive.hidden = !(S.busy.has(key) && !atBottom());
  };
  jumpLive.onclick = () => { stick(); };
  scroll.addEventListener('scroll', updateJump, { passive: true });

  // Live stream only if the bubble is still in THIS chat's DOM (not a ghost
  // from a previous mount of the same session key).
  const liveStream = () => {
    if (stream && stream.key === key && stream.root?.isConnected) return stream;
    stream = null;
    return null;
  };

  // Per-turn seq so a reconnect snapshot that seals a bubble + a late `done`
  // event can't paint the same reply twice under the next user message.
  // runId ownership: seal/delta only when the event matches the live turn's run.
  let turnSeq = 0;
  let sealedSeq = 0;
  let sealedRunId = null;
  let workStartedAt = 0;
  let workPhase = '';
  let elapsedTimer = null;
  let queueItems = [];

  const eventOwnsStream = (m, st) => {
    if (!m?.runId) return true; // legacy / user events
    if (!st?.runId) return true; // attach on first tagged event
    return st.runId === m.runId;
  };
  const claimRun = (st, m) => {
    if (st && m?.runId && !st.runId) st.runId = m.runId;
  };

  const pendingSends = [];   // {el, text}: lines this page sent that the bridge has not echoed yet
  const addUser = (text, pending = false) => {
    if (scroll.querySelector('.empty')) scroll.innerHTML = '';
    scroll.insertAdjacentHTML('beforeend', userMsgHtml(text, { pending }));
    stick();
    return scroll.lastElementChild;
  };
  const startAI = (runId) => {
    const live = liveStream();
    if (live) {
      if (runId && !live.runId) live.runId = runId;
      return live;
    }
    turnSeq += 1;
    scroll.insertAdjacentHTML('beforeend',
      `<div class="msg ai"><div class="toolchips"></div><div class="bubble streaming"></div><div class="meta-line"></div></div>`);
    const m = scroll.lastElementChild;
    stream = {
      key, root: m, bubble: m.querySelector('.bubble'), chips: m.querySelector('.toolchips'),
      text: '', seq: turnSeq, runId: runId || null, files: [],
    };
    aloudChat.onStart(m);
    stick();
    return stream;
  };
  let lastDoneEl = null;

  // Decision / quick-reply chips.
  // Mode (Settings or ms_quick_reply): off | inline (default) | sticky.
  // Sticky dock sat above the composer and ate half the phone on multi-option
  // turns — that's why it felt like it "blocked the screen". Default is now
  // inline-only under the bubble; sticky is opt-in; always dismissible.
  const paintStickyDecision = (opts) => {
    if (!opts || !opts.length || getQuickReplyMode() !== 'sticky') {
      decisionSticky.hidden = true;
      decisionSticky.innerHTML = '';
      decisionSticky._opts = null;
      el.classList.remove('has-sticky-decision');
      return;
    }
    // Same option set already painted — keep DOM so scroll position isn't jolted.
    if (decisionSticky._opts
      && decisionSticky._opts.length === opts.length
      && decisionSticky._opts.every((o, i) => o === opts[i])
      && !decisionSticky.hidden) {
      return;
    }
    decisionSticky._opts = opts.slice();
    decisionSticky.hidden = false;
    decisionSticky.innerHTML = `
      <div class="dstick-head">
        <div class="dstick-label">Quick reply</div>
        <button type="button" class="dstick-never" id="dstickNever" title="Turn off quick replies">Never</button>
        <button type="button" class="dstick-x" id="dstickDismiss" title="Dismiss">✕</button>
      </div>
      ${decisionChipsHtml(opts)}`;
    wireDecisionChips(decisionSticky, opts);
    decisionSticky.querySelector('#dstickDismiss')?.addEventListener('click', () => {
      paintStickyDecision(null);
      // Keep inline chips under the message so answers still one-tap.
    });
    decisionSticky.querySelector('#dstickNever')?.addEventListener('click', () => {
      setQuickReplyMode('off');
      clearDecisionChips();
      toast('Quick replies off — re-enable in ⚡ Quick or Settings', 'ok');
    });
    el.classList.add('has-sticky-decision');
  };
  const clearDecisionChips = () => {
    paintStickyDecision(null);
    scroll.querySelectorAll('.decision-chips').forEach((c) => c.remove());
  };
  const offerDecisionChips = (root, text) => {
    if (!root) return;
    const mode = getQuickReplyMode();
    root.querySelector('.decision-chips')?.remove();
    if (mode === 'off') {
      paintStickyDecision(null);
      return;
    }
    const opts = extractDecisionOptions(text || '');
    if (!opts) {
      if (lastDoneEl === root || !lastDoneEl?.querySelector('.decision-chips')) {
        paintStickyDecision(null);
      }
      return;
    }
    // Always paint inline under the bubble (sticky mode still keeps them for
    // after-dismiss; has-sticky-decision CSS hides them only while dock is up).
    root.insertAdjacentHTML('beforeend', decisionChipsHtml(opts));
    wireDecisionChips(root, opts);
    if (mode === 'sticky') paintStickyDecision(opts);
    else paintStickyDecision(null);
  };
  const wireDecisionChips = (root, opts) => {
    root.querySelectorAll('.decision-chips .dchip').forEach((btn) => {
      if (btn._wired) return; btn._wired = 1;
      btn.onclick = () => {
        if (btn.disabled) return;
        const o = opts[+btn.dataset.opt];
        if (!o) return;
        // Disable every chip surface (sticky dock + in-message) after first tap.
        el.querySelectorAll('.decision-chips .dchip').forEach((b) => { b.disabled = true; });
        el.querySelectorAll('.decision-chips').forEach((c) => c.classList.add('used'));
        input.value = o;
        doSend();
        // remove after send starts so the feed stays clean
        setTimeout(clearDecisionChips, 80);
      };
    });
  };
  // Typing / focusing composer = user is free-forming → clear sticky dock so
  // it stops blocking the input strip.
  const dismissStickyOnCompose = () => {
    if (!decisionSticky.hidden) paintStickyDecision(null);
  };
  input.addEventListener('focus', dismissStickyOnCompose);
  input.addEventListener('input', dismissStickyOnCompose);

  const wireChangeReview = (root) => {
    root.querySelectorAll('.cr-file').forEach((btn) => {
      if (btn._wired) return; btn._wired = 1;
      btn.onclick = async (e) => {
        e.stopPropagation();
        const file = btn.dataset.file;
        if (!file) return;
        const base = String(file).replace(/\\/g, '/').split('/').pop() || file;
        const s = sheet(`
          <h2>📄 ${esc(base)}</h2>
          <div class="sub muted small" style="margin-bottom:8px;word-break:break-all">${esc(file)}</div>
          <pre class="cr-peek" id="crPeek">loading…</pre>
          <div class="actions cr-actions">
            <button class="btn ghost" id="crClose">Close</button>
            <button class="btn ghost" id="crOpenFiles" title="Reveal in Files tab">📂 Files</button>
            <button class="btn ghost" id="crComposer" title="Paste steer into composer">↗ Composer</button>
            <button class="btn" id="crSteer">Steer →</button>
          </div>`);
        s.el.querySelector('#crClose').onclick = s.close;
        s.el.querySelector('#crOpenFiles').onclick = () => {
          const b64 = btoa(file).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          nav('files/' + b64);
          s.close();
        };
        let patch = '';
        try {
          const r = await req('repo.diff', { sessionKey: key, file }, 12000);
          patch = r.patch || '(empty)';
          s.el.querySelector('#crPeek').textContent = patch;
        } catch (err) {
          patch = err.message || 'failed';
          s.el.querySelector('#crPeek').textContent = patch;
        }
        wirePreBlocks(s.el);
        const steerPrompt = () => {
          const clip = String(patch || '').slice(0, 3500);
          return (
            `Steer on this change — review and improve it.\n\n`
            + `File: ${file}\n\n`
            + `\`\`\`diff\n${clip}\n\`\`\`\n\n`
            + `What would you change? Apply the fix if the improvement is clear; otherwise explain the risk and the better approach.`
          );
        };
        s.el.querySelector('#crComposer').onclick = () => {
          input.value = steerPrompt();
          input.dispatchEvent(new Event('input'));
          s.close();
          input.focus();
          toast('Steer draft in composer', 'ok');
        };
        s.el.querySelector('#crSteer').onclick = async () => {
          s.close();
          const text = steerPrompt();
          try {
            const r = await req('claude.send', {
              sessionKey: key, prompt: text,
            });
            if (r.queued) toast(`Steer queued (#${r.position})`, '');
            else toast('Steering…', 'ok');
          } catch (err) { toast(err.message, 'err'); }
        };
      };
    });
  };

  let opinionEl = null;
  const startOpinionBubble = (provider) => {
    // Remove prior streaming opinion shell if any
    if (opinionEl?.isConnected) {
      opinionEl.querySelector('.bubble')?.classList.remove('streaming');
    }
    scroll.insertAdjacentHTML('beforeend', opinionHtml({
      text: '', provider, ok: true,
    }));
    opinionEl = scroll.lastElementChild;
    const bubble = opinionEl.querySelector('.bubble');
    if (bubble) {
      bubble.classList.add('streaming');
      bubble.innerHTML = '<span class="muted">second brain thinking…</span>';
    }
    if (atBottom()) stick();
    return opinionEl;
  };
  const paintOpinionDone = (ev) => {
    if (!opinionEl?.isConnected) {
      scroll.insertAdjacentHTML('beforeend', opinionHtml(ev));
      opinionEl = scroll.lastElementChild;
    } else {
      const bubble = opinionEl.querySelector('.bubble');
      if (bubble) {
        bubble.classList.remove('streaming');
        if (ev.ok === false) bubble.innerHTML = `<p class="muted">${esc(ev.error || 'opinion failed')}</p>`;
        else bubble.innerHTML = md(ev.text || '');
      }
      const badge = opinionEl.querySelector('.opinion-badge');
      if (badge && ev.provider) {
        badge.textContent = `◎ Second brain · ${PROVIDER_SHORT[ev.provider] || ev.provider}`;
      }
      const head = opinionEl.querySelector('.opinion-head');
      if (head) {
        head.querySelector('.opinion-actions')?.remove();
        const say = ev.ok === false ? '' : plainText(ev.text || '');
        const actions = `<span class="opinion-actions">${opinionSpeakBtnsHtml(say)} ${copyBtnHtml(ev.text || ev.error || '')}</span>`;
        head.insertAdjacentHTML('beforeend', actions);
      }
    }
    wireSpeak(opinionEl);
    if (atBottom()) stick();
  };

  const paintChangeReview = (root, { files, diffStat, changedFiles }) => {
    root.querySelector('.change-review')?.remove();
    const merged = [...(files || []), ...(changedFiles || [])];
    const html = changeReviewHtml({ files: merged, diffStat });
    if (html) {
      root.insertAdjacentHTML('beforeend', html);
      wireChangeReview(root);
    }
  };

  const finalizeAI = (ev, m) => {
    let st = liveStream();
    if (st && m?.runId && st.runId && st.runId !== m.runId) {
      // Different run — ignore (late done from a superseded turn)
      return;
    }
    if (!st) {
      const orphanBubble = scroll.querySelector('.msg.ai .bubble.streaming');
      if (orphanBubble) {
        const root = orphanBubble.closest('.msg.ai');
        st = {
          key, root, bubble: orphanBubble,
          chips: root.querySelector('.toolchips'),
          text: orphanBubble.textContent || '',
          seq: turnSeq, runId: m?.runId || null, files: [],
        };
        stream = st;
      } else if ((sealedSeq > 0 && sealedSeq === turnSeq)
        || (m?.runId && sealedRunId && m.runId === sealedRunId)) {
        // Already sealed this turn (e.g. snapshot recovery) — ignore late done
        setBusy(false);
        return;
      } else {
        st = startAI(m?.runId);
      }
    }
    if (st.seq && sealedSeq === st.seq && !st.bubble.classList.contains('streaming')) {
      setBusy(false);
      return;
    }
    claimRun(st, m);

    // Soft failover / content-filter retry: no red — handoff/retry is the truth.
    if (ev.soft) {
      st.bubble.classList.remove('streaming');
      st.root.classList.remove('fail');
      if (!(st.text || '').trim() && !(ev.text || '').trim()) {
        st.bubble.innerHTML = md('_handing off to next brain…_');
      } else {
        st.text = ev.text || st.text;
        if (st.text) st.bubble.innerHTML = mediaMarkdown(st.text, ev.attachments);
        mountReplyMedia(st.root, ev.attachments);
      }
      const to = ev.failoverTo || 'next';
      st.root.querySelector('.meta-line').innerHTML =
        `<span class="chip amber statuschip working" data-state="working">↻ ${esc(to)}…</span>`;
      lastDoneEl = st.root;
      if (st.seq) sealedSeq = st.seq;
      if (st.runId) sealedRunId = st.runId;
      stream = null;
      clearDecisionChips(); // soft shell: no chips while the next helm primes
      setStatusChip('working', { phase: 'handing-off' });
      updateJump();
      if (atBottom()) stick();
      return;
    }

    st.text = ev.text || st.text;
    st.bubble.classList.remove('streaming');
    const hardFail = isHardFail(ev.ok, ev.soft, st.text, ev.error, ev.softPromote);
    st.root.classList.toggle('fail', hardFail);
    if (!hardFail) st.root.classList.remove('fail');
    st.bubble.innerHTML = hardFail
      ? failBubbleHtml(st.text, ev.error)
      : mediaMarkdown(st.text || (ev.ok || isSoftToolFalseFail(st.text, ev.error, ev.softPromote) ? '(no output)' : ''), ev.attachments, replySource(key, {...ev, runId:m.runId || ev.runId, text:st.text}));
        mountReplyMedia(st.root, ev.attachments);
    const bits = [];
    if (hardFail && ev.error) bits.push(`<span class="chip red">✗ ${esc(String(ev.error).slice(0, 120))}</span>`);
    else {
      const softChip = softWinChipHtml(ev.softPromote, st.text, ev.error);
      if (softChip) bits.push(softChip);
    }
    if (hardFail && isContentFilterErr(ev.error)) {
      bits.push('<span class="chip red">use smaller Edit chunks</span>');
    }
    bits.push(sessionStamp({ ...ev, ts: Date.now() }));
    if ((ev.tools || []).length) bits.push(`${ev.tools.length} tool calls`);
    // Per-turn timing (bridge 1.9.19): where the seconds went.
    if (ev.timing) {
      const tq = ev.timing;
      const sec = (ms) => `${Math.round(ms / 1000)}s`;
      if (tq.queued_ms != null && tq.queued_ms >= 1000) bits.push(`queued ${sec(tq.queued_ms)}`);
      if (tq.helm_ms != null) bits.push(`helm ${sec(tq.helm_ms)}${tq.steps != null ? ` (${tq.steps} steps)` : ''}`);
    }
    st.root.querySelector('.meta-line').innerHTML = `${bits.join(' · ')} ${speakBtnsHtml(st.text || '')} ${copyBtnHtml(st.text || '')}`;
    wireSpeak(st.root);
    if (ev.ok) aloudChat.onDone(st.root, st.text || '', { autoplay: true });
    setTimeout(() => foldRowsIn(st.root.closest('#chatScroll')), 0);   // after the details column adopts the line

    // Change review: tool-tracked files + git name-status paths + --stat
    paintChangeReview(st.root, {
      files: st.files,
      diffStat: ev.diffStat,
      changedFiles: ev.changedFiles,
    });

    lastDoneEl = st.root;
    if (st.seq) sealedSeq = st.seq;
    if (st.runId) sealedRunId = st.runId;
    else sealedSeq = turnSeq;
    stream = null;
    // Background Task/Bash may still be running after the headless -p result.
    // Bridge arms a follow-up; keep the chip amber so we never flash ✓ done.
    const bgStill = !!(ev.ok && (ev.sawBackground || (ev.tools || []).some((t) => {
      const n = String(t?.name || t || '');
      const inp = String(t?.input || '');
      return /Task|Agent/i.test(n) || /run_in_background|background\s*[:=]\s*true/i.test(inp);
    })));
    if (bgStill) {
      setBusy(true);
      setStatusChip('working', { phase: 'background' });
      clearDecisionChips();
    } else {
      setBusy(false);
      // Decision chips AFTER clear-busy so sticky dock paints (scroll/wake safe).
      // Soft tool false-fails (agy late Read) still count as a finished answer.
      if (turnSucceeded(ev.ok, ev.soft, st.text, ev.error, ev.softPromote) && !ev.soft) {
        offerDecisionChips(st.root, st.text);
      } else {
        clearDecisionChips();
      }
    }
    if (atBottom()) stick();
  };
  // ➤ always sends (queues while busy). ◼ is a separate stop button — never
  // fat-finger stop when typing, or send when you meant stop.
  // 🔄 unstick is always available in-chat (busy or dead-looking) so a poisoned
  // hang can be fixed without hunting the ⋯ menu.
  const syncSendBtn = () => {
    sendBtn.textContent = '➤';
    sendBtn.classList.remove('stop');
    const busy = S.busy.has(key);
    stopBtn.hidden = !busy;
    // 2026-10-27 (Lenny: the buttons take too much room): 🔄 shows while a run is going, the only
    // time a session can hang; idle, "Session stuck — unstick" stays in the ⋯ menu.
    if (unstuckBtn) unstuckBtn.hidden = !busy;
  };

  const paintWorkingChip = () => {
    scroll.querySelectorAll('.statuschip').forEach((c) => c.remove());
    const elapsed = workStartedAt ? fmtElapsed(Date.now() - workStartedAt) : '0:00';
    const label = phaseLabel(workPhase);
    const html = `<span class="chip amber statuschip working" data-state="working" data-phase="${esc(workPhase || '')}">● ${elapsed} ${label}…</span>`;
    const meta = liveStream()?.root?.querySelector('.meta-line');
    if (meta) {
      runStatus.hidden = true;
      meta.insertAdjacentHTML('beforeend', html);
    } else {
      runStatus.hidden = false;
      runStatus.innerHTML = html;
    }
  };

  // done/working: pin "still working" ONLY on the live streaming bubble (or the
  // composer strip if none yet). Never re-label a previous finished reply —
  // that was the Grok-era bug ("still working" above the message you just sent).
  // opts.phase: thinking | writing | buffering | handing-off | starting
  const setStatusChip = (state, opts = {}) => {
    if (state === 'working') {
      if (!workStartedAt) workStartedAt = Date.now();
      if (opts.phase) workPhase = opts.phase;
      paintWorkingChip();
      if (!elapsedTimer) elapsedTimer = setInterval(paintWorkingChip, 1000);
      updateJump();
      return;
    }
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
    workStartedAt = 0;
    workPhase = '';
    scroll.querySelectorAll('.statuschip').forEach((c) => c.remove());
    runStatus.hidden = true;
    const meta = lastDoneEl?.querySelector('.meta-line')
      || (() => {
        const ais = [...scroll.querySelectorAll('.msg.ai')];
        for (let i = ais.length - 1; i >= 0; i--) {
          if (!ais[i].querySelector('.bubble.streaming')) return ais[i].querySelector('.meta-line');
        }
        return null;
      })();
    if (!meta) { updateJump(); return; }
    // Don't clobber a soft-handoff amber chip that is mid-transition
    if (meta.querySelector('.statuschip[data-state="working"]')) { updateJump(); return; }
    meta.insertAdjacentHTML('beforeend',
      state === 'stopped' ? '<span class="chip statuschip" data-state="stopped">◼ stopped</span>'
      : '<span class="chip green statuschip" data-state="done">✓ done</span>');
    updateJump();
  };
  const setBusy = (b) => {
    if (b) {
      S.busy.add(key);
      touchPulse(key, { startedAt: livePulse.get(key)?.startedAt || Date.now(), phase: workPhase || 'starting' });
      // New run owns the turn — chips from prior open question go away.
      clearDecisionChips();
    } else {
      S.busy.delete(key);
      const q = livePulse.get(key)?.queue || 0;
      if (q > 0) touchPulse(key, { phase: 'starting', startedAt: Date.now() });
      else clearPulse(key);
    }
    syncSendBtn();
    setStatusChip(b ? 'working' : 'done');
    updateJump();
  };

  const queueManager = createQueueManager(queueTray, key, scroll);
  const drawQueueTray = () => queueManager.set(queueItems);
  // Seed tray from bridge if reconnecting mid-queue
  req('queue.list', { sessionKey: key }).then((r) => {
    queueItems = r.items || [];
    drawQueueTray();
  }).catch(() => {});

  // transcript — retry on transient WS blips; generation guard so a late
  // reply from a previous open can't blank a chat you already left and re-entered.
  const chatLoadGen = (renderChat._gen = (renderChat._gen || 0) + 1);
  const thisLoad = chatLoadGen;
  let showingAllTurns = false;
  let currentTx = null;
  const INITIAL_CHAT_TAIL = 50;

  const paintChatTranscript = (r, { showAll = showingAllTurns, preserveScroll = false } = {}) => {
    currentTx = r;
    showingAllTurns = showAll;
    const prevFromBottom = preserveScroll ? (scroll.scrollHeight - scroll.scrollTop) : 0;
    scroll.innerHTML = '';
    stream = null;
    let lastAI = null;
    let lastUserText = '';
    let lastUserAt = 0;
    const allTurns = withCarlSends(r);
    const hiddenCount = !showAll && allTurns.length > INITIAL_CHAT_TAIL ? allTurns.length - INITIAL_CHAT_TAIL : 0;
    const turns = hiddenCount > 0 ? allTurns.slice(-INITIAL_CHAT_TAIL) : allTurns;
    if (hiddenCount > 0) {
      scroll.insertAdjacentHTML('beforeend', `<div class="load-older-bar" style="text-align:center;padding:8px 0 4px"><button type="button" class="btn ghost small" data-load-older>↑ Show ${hiddenCount} earlier message${hiddenCount === 1 ? '' : 's'}</button></div>`);
      scroll.querySelector('[data-load-older]')?.addEventListener('click', () => {
        if (currentTx) paintChatTranscript(currentTx, { showAll: true, preserveScroll: true });
      });
    }
    for (const t of turns) {
      if (t.role === 'carl-sent' || (t.role === 'user' && t.source === 'carl')) scroll.insertAdjacentHTML('beforeend', carlSentHtml(t.text, t.ts, t.truncated));
      else if (t.role === 'user') { setDeliveryReceipt(addUser(t.text), {queueId:t.queueId,queued:!!t.queueId && queueItems.some(q=>q.id===t.queueId)}); lastUserText = t.text || lastUserText; lastUserAt = new Date(t.ts).getTime(); }
      else if (t.role === 'rollover') scroll.insertAdjacentHTML('beforeend', rolloverHtml(t.part));
      else if (t.role === 'handoff') scroll.insertAdjacentHTML('beforeend', handoffHtml(t));
      else if (t.role === 'system') scroll.insertAdjacentHTML('beforeend', systemHtml(t));
      else if (t.role === 'opinion') {
        scroll.insertAdjacentHTML('beforeend', opinionHtml(t));
        opinionEl = scroll.lastElementChild;
      } else if (t.role === 'recap') {
        applySpeakPack(lastAI, { glance: t.text });
      } else if (t.role === 'walk') {
        applySpeakPack(lastAI, { walk: t.text });
      } else {
        const filesFromTools = (t.tools || []).flatMap((x) => extractPathsFromToolInput(x.input || x));
        const hardFail = isHardFail(t.ok, t.soft, t.text, t.error, t.softPromote);
        const bubble = hardFail ? failBubbleHtml(t.text, t.error) : mediaMarkdown(t.text || t.error || '', t.attachments, replySource(key, t));
        const softChip = !hardFail ? softWinChipHtml(t.softPromote, t.text, t.error) : '';
        const errChip = hardFail && t.error
          ? `<span class="chip red">✗ ${esc(String(t.error).slice(0, 100))}</span> · `
          : (softChip ? `${softChip} · ` : '');
        scroll.insertAdjacentHTML('beforeend', `
          <div class="msg ai${hardFail ? ' fail' : ''}">
            ${(t.tools || []).length ? `<div class="toolchips">${t.tools.map((x) => `<span class="chip blue">🛠 ${esc(x.name || x)}</span>`).join('')}</div>` : ''}
            <div class="bubble">${bubble}</div>
      ${mediaHtml(t.attachments)}
            <div class="meta-line">${errChip}${sessionStamp(t)} ${speakBtnsHtml(t.text || '')} ${copyBtnHtml(t.text || t.error || '')}</div>
            ${changeReviewHtml({ files: [...filesFromTools, ...(t.changedFiles || [])], diffStat: t.diffStat })}
          </div>`);
        lastAI = scroll.lastElementChild;
        wireChangeReview(lastAI);
      }
    }
    wireSpeak(scroll);
    if (!scroll.children.length) scroll.innerHTML = `<div class="empty"><div class="big">🤖</div>Fresh session — say the word.</div>`;
    lastDoneEl = lastAI;
    // If the last AI turn still looks like an open question (and no user reply
    // after it — lastAI is last in feed), offer decision chips (sticky + in-msg).
    if (lastAI && !r.busy) {
      const kids = [...scroll.children];
      if (kids[kids.length - 1] === lastAI) {
        const lastText = lastAI.querySelector('.bubble')?.textContent || '';
        offerDecisionChips(lastAI, lastText);
      }
    }
    // In-flight: open a placeholder bubble so the working chip + deltas attach
    // to the NEW turn, not the previous finished reply (and not under a later user).
    if (r.busy) startAI();
    setBusy(!!r.busy);
    // Ghost draft: leaving mid-reply used to re-save the already-sent prompt.
    // If composer draft matches the last user turn, clear it.
    if (lastUserText) scrubGhostDraft(key, lastUserText, input, lastUserAt);
    markRead(key);
    aloudChat.processAll(scroll);
    setTimeout(() => foldRowsIn(scroll), 0);
    if (preserveScroll) scroll.scrollTop = Math.max(0, scroll.scrollHeight - prevFromBottom);
    else stick();
    syncSendBtn();
  };

  const cachedChatTx = loadTxCache(key);
  let paintedChatSig = '';
  if (cachedChatTx && scroll.isConnected) {
    paintChatTranscript(cachedChatTx);
    paintedChatSig = txSig(cachedChatTx);
  }

  reqWithRetry('session.transcript', { key }, 40000, 8).then((r) => {
    if (thisLoad !== renderChat._gen || !scroll.isConnected) return;
    saveTxCache(key, r);
    if (paintedChatSig && paintedChatSig === txSig(r) && !stream) {
      currentTx = r;
      setBusy(!!r.busy);
      markRead(key);
      syncSendBtn();
      return;
    }
    paintChatTranscript(r, { showAll: showingAllTurns });
  }).catch((e) => {
    if (thisLoad !== renderChat._gen || !scroll.isConnected || paintedChatSig) return;
    scroll.innerHTML = `<div class="empty">${esc(e.message)}
      <div style="margin-top:10px"><button type="button" class="btn small" id="txRetry">Retry load</button></div></div>`;
    scroll.querySelector('#txRetry')?.addEventListener('click', () => {
      scroll.innerHTML = '<div class="skeleton"></div>';
      // re-enter same chat cleanly
      nav(`sessions/${encodeURIComponent(key)}`);
    });
  });

  // Playback transport: one delegated listener on the scroll container (rows
  // are re-rendered constantly as messages stream, so per-button binding would
  // be lost), plus a subscription so every row reflects the shared player.
  wireTransport(scroll);
  unsubs.push(onSpeakState(paintTransport));
  paintTransport();

  // live events
  unsubs.push(on('claude.event', (m) => {
    if (m.key !== key) return;
    const ev = m.ev || {};
    if (ev.kind === 'user') {
      if (scroll.querySelector('.empty')) scroll.innerHTML = '';
      if (ev.source === 'carl') scroll.insertAdjacentHTML('beforeend', carlSentHtml(ev.text, ev.ts));
      else {
        const row = settlePending(pendingSends, ev.text) || addUser(ev.text);
        setDeliveryReceipt(row, ev);
      }
      // Bridge accepted this prompt — never leave it in the composer as "unsent".
      scrubGhostDraft(key, ev.text, input, new Date(ev.ts).getTime());
      if (!ev.queued) { startAI(m.runId); setBusy(true); }
    } else if (ev.kind === 'queue') {
      queueItems = ev.items || [];
      touchPulse(key, { queue: queueItems.length });
      drawQueueTray();
    } else if (ev.kind === 'init') {
      // failover / queued drain start a run with no fresh user event — open the
      // bubble now so "still working" and first deltas don't attach to the prior reply
      // New runId → new bubble (don't reuse a soft-sealed shell from prior helm)
      const live = liveStream();
      if (live && m.runId && live.runId && live.runId !== m.runId) {
        live.bubble.classList.remove('streaming');
        stream = null;
      }
      if (!liveStream()) startAI(m.runId);
      else claimRun(liveStream(), m);
      touchPulse(key, { startedAt: Date.now(), phase: 'starting' });
      setBusy(true);
      setStatusChip('working', { phase: 'starting' });
    } else if (ev.kind === 'activity') {
      // Keep chip alive for thinking + background-agent polls after the main
      // -p process already exited (slot hold still marks busy on the bridge).
      if (ev.phase === 'background') {
        S.busy.add(key);
        touchPulse(key, { phase: 'background', startedAt: livePulse.get(key)?.startedAt || Date.now() });
        setBusy(true);
        setStatusChip('working', { phase: 'background' });
        syncSendBtn();
        return;
      }
      const st = liveStream() || startAI(m.runId);
      if (!eventOwnsStream(m, st)) return;
      claimRun(st, m);
      touchPulse(key, { phase: ev.phase || 'thinking' });
      setStatusChip('working', { phase: ev.phase || 'thinking' });
    } else if (ev.kind === 'thinking' || ev.kind === 'thought' || ev.kind === 'reasoning') {
      const st = liveStream() || startAI(m.runId);
      if (!eventOwnsStream(m, st)) return;
      claimRun(st, m);
      touchPulse(key, { phase: 'thinking' });
      setStatusChip('working', { phase: 'thinking' });
    } else if (ev.kind === 'delta') {
      const st = liveStream() || startAI(m.runId);
      if (!eventOwnsStream(m, st)) return;
      claimRun(st, m);
      st.text += ev.text;
      st.bubble.textContent = st.text;
      touchPulse(key, { phase: 'writing' });
      setStatusChip('working', { phase: 'writing' });
      if (atBottom()) stick();
      else updateJump();
    } else if (ev.kind === 'tool') {
      const st = liveStream() || startAI(m.runId);
      if (!eventOwnsStream(m, st)) return;
      claimRun(st, m);
      touchPulse(key, { phase: 'thinking' });
      setStatusChip('working', { phase: 'thinking' });
      st.chips.insertAdjacentHTML('beforeend', `<span class="chip blue">🛠 ${esc(ev.name)}</span>`);
      if (atBottom()) stick();
      else updateJump();
    } else if (ev.kind === 'tool_input') {
      const st = liveStream();
      if (!st || !eventOwnsStream(m, st)) return;
      claimRun(st, m);
      if (/write|edit|multi.?edit|create|delete|move|rename|notebook/i.test(ev.name || '')) {
        for (const p of extractPathsFromToolInput(ev.input)) {
          if (!st.files.includes(p)) st.files.push(p);
        }
      }
    } else if (ev.kind === 'done') {
      finalizeAI(ev, m);
      markRead(key);
      const s = sess();
      if (ev.ctx) s.ctx = ev.ctx;
      if (ev.part) s.part = ev.part;
      // 'Fresh · part N' holds until the new part has answered once with its own reading; a wrap that is still
      // running keeps 'Wrapping up' until rollover.done says how it ended.
      if (s.wrapPhase === 'fresh' && (s.freshTurns = (s.freshTurns || 0) + 1) > 1) s.wrapPhase = null;
      if (s.wrapPhase === 'failed') s.wrapPhase = null;
      drawCtx();
    } else if (ev.kind === 'rollover.start') {
      sess().wrapPhase = 'wrapping';
      drawCtx();
      scroll.insertAdjacentHTML('beforeend', wrappingHtml());
      stick();
    } else if (ev.kind === 'rollover.done') {
      const s = sess();
      if (ev.ok === false) {
        // The wrap failed or timed out: same part, same context — nothing rolled.
        s.wrapPhase = 'failed';
        drawCtx();
        scroll.insertAdjacentHTML('beforeend', systemHtml({ text: `rollover wrap failed — still on part ${(+ev.part || 1)}${ev.error ? ` · ${ev.error}` : ''}` }));
        stick();
        return;
      }
      s.part = ev.part;
      s.wrapPhase = 'fresh'; s.freshTurns = 0;
      s.ctx = { used: 0, limit: s.ctx?.limit || 160000, pct: 0, line: s.ctx?.line || null };
      scroll.insertAdjacentHTML('beforeend', rolloverHtml(ev.part));
      drawCtx();
      stick();
    } else if (ev.kind === 'handoff') {
      const s = sess();
      s.provider = ev.to;
      s.ctx = null;
      drawCtx();
      scroll.insertAdjacentHTML('beforeend', handoffHtml(ev));
      stick();
    } else if (ev.kind === 'prime') {
      scroll.insertAdjacentHTML('beforeend', systemHtml({ text: ev.label, prime: ev.mode }));
      stick();
    } else if (ev.kind === 'recap') {
      applySpeakPack(lastDoneEl, { glance: ev.text });
    } else if (ev.kind === 'walk') {
      applySpeakPack(lastDoneEl, { walk: ev.text });
    } else if (ev.kind === 'hang') {
      // Quiet too long — surface on live bubble, don't red-fail the run.
      // Offer one-tap Unstick on the run strip (operator path for poisoned hangs).
      const idle = ev.idleSec || Math.round((ev.idleMs || 0) / 1000);
      const html = `<span class="chip amber statuschip working" data-state="working" data-phase="idle">⏳ quiet ${idle}s…</span>`
        + `<button type="button" class="chip amber hang-unstuck" data-unstuck>🔄 Unstick</button>`;
      scroll.querySelectorAll('.statuschip, .hang-unstuck').forEach((c) => c.remove());
      const meta = liveStream()?.root?.querySelector('.meta-line');
      if (meta) {
        runStatus.hidden = true;
        meta.insertAdjacentHTML('beforeend', html);
        meta.querySelector('[data-unstuck]')?.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          requestUnstuck(key, { name: sess().name });
        });
      } else {
        runStatus.hidden = false;
        runStatus.innerHTML = html;
        runStatus.querySelector('[data-unstuck]')?.addEventListener('click', (e) => {
          e.preventDefault();
          requestUnstuck(key, { name: sess().name });
        });
      }
      pushFeed({ kind: 'hang', label: `quiet ${idle}s`, ts: Date.now(), idleSec: idle });
      toast(`Agent quiet ${idle}s — tap 🔄 Unstick if frozen`, '');
    } else if (ev.kind === 'activity.feed') {
      pushFeed(ev.item);
    } else if (ev.kind === 'opinion.start') {
      startOpinionBubble(ev.provider);
      pushFeed({ kind: 'opinion.start', label: `second brain · ${PROVIDER_SHORT[ev.provider] || ev.provider}`, ts: Date.now(), provider: ev.provider });
    } else if (ev.kind === 'opinion.delta') {
      if (!opinionEl?.isConnected) startOpinionBubble(ev.provider);
      const bubble = opinionEl?.querySelector('.bubble');
      if (bubble) {
        if (!bubble.dataset.acc) bubble.dataset.acc = '';
        bubble.dataset.acc += ev.text || '';
        bubble.classList.add('streaming');
        bubble.textContent = bubble.dataset.acc;
        if (atBottom()) stick();
      }
    } else if (ev.kind === 'opinion') {
      paintOpinionDone(ev);
      pushFeed({
        kind: 'opinion',
        label: ev.ok === false ? 'opinion failed' : `opinion · ${PROVIDER_SHORT[ev.provider] || ev.provider}`,
        ts: Date.now(),
        provider: ev.provider,
        ok: ev.ok,
      });
    } else if (ev.kind === 'stopped') {
      const st = liveStream();
      if (st) { st.bubble.classList.remove('streaming'); stream = null; }
      queueItems = [];
      drawQueueTray();
      setBusy(false);
      setStatusChip('stopped');
      scroll.insertAdjacentHTML('beforeend', `<div class="small muted" style="text-align:center">— stopped —</div>`);
      pushFeed({ kind: 'stop', label: 'stopped', ts: Date.now() });
    }
  }));

  // Phone wake / WS resync: S.busy is replaced wholesale on snapshot — re-pin the
  // chip so we never leave a stale "still working" after the run already finished.
  // When NOT busy but an orphan streaming bubble remains, re-fetch transcript and
  // paint the real last turn — never seal partial text as ok:true (wake lie).
  unsubs.push(on('snapshot', async () => {
    req('queue.list', { sessionKey: key }).then(r => { queueItems = r.items || []; drawQueueTray(); }).catch(() => {});
    const b = S.busy.has(key);
    syncSendBtn();
    if (b) {
      if (!liveStream()) startAI();
      setStatusChip('working');
      return;
    }
    const st = liveStream();
    if (!st) {
      setStatusChip('done');
      return;
    }
    try {
      const r = await req('session.transcript', { key });
      // Race: a new run may have started between snapshot and this fetch.
      if (r.busy) {
        S.busy.add(key);
        if (!liveStream()) startAI();
        setBusy(true);
        return;
      }
      const turns = r.transcript || [];
      let lastAsst = null;
      let lastRecap = null;
      let lastWalk = null;
      for (const t of turns) {
        if (t.role === 'assistant') { lastAsst = t; lastRecap = null; lastWalk = null; }
        else if (t.role === 'recap') lastRecap = t;
        else if (t.role === 'walk') lastWalk = t;
        else if (t.role === 'user') { lastAsst = null; lastRecap = null; lastWalk = null; }
      }
      // Drop orphan stream node — rebuild from disk truth.
      try { st.root.remove(); } catch {}
      stream = null;
      if (!lastAsst) {
        setBusy(false);
        setStatusChip('done');
        return;
      }
      const filesFromTools = (lastAsst.tools || []).flatMap((x) => extractPathsFromToolInput(x.input || x));
      {
        const hardFail = isHardFail(lastAsst.ok, lastAsst.soft, lastAsst.text, lastAsst.error, lastAsst.softPromote);
        const bubble = hardFail ? failBubbleHtml(lastAsst.text, lastAsst.error) : mediaMarkdown(lastAsst.text || lastAsst.error || '', lastAsst.attachments, replySource(key, lastAsst));
        const softChip = !hardFail ? softWinChipHtml(lastAsst.softPromote, lastAsst.text, lastAsst.error) : '';
        const statusChip = hardFail && lastAsst.error
          ? `<span class="chip red">✗ ${esc(String(lastAsst.error).slice(0, 100))}</span> · `
          : (softChip ? `${softChip} · ` : '');
        scroll.insertAdjacentHTML('beforeend', `
        <div class="msg ai${hardFail ? ' fail' : ''}">
          ${(lastAsst.tools || []).length ? `<div class="toolchips">${lastAsst.tools.map((x) => `<span class="chip blue">🛠 ${esc(x.name || x)}</span>`).join('')}</div>` : ''}
          <div class="bubble">${bubble}</div>
          ${mediaHtml(lastAsst.attachments)}
          <div class="meta-line">${statusChip}${lastAsst.cost != null ? `$${Number(lastAsst.cost).toFixed(4)} · ` : ''}${fmtAgo(lastAsst.ts)} ${speakBtnsHtml(lastAsst.text || '')} ${copyBtnHtml(lastAsst.text || lastAsst.error || '')}</div>
          ${changeReviewHtml({ files: [...filesFromTools, ...(lastAsst.changedFiles || [])], diffStat: lastAsst.diffStat })}
        </div>`);
      }
      lastDoneEl = scroll.lastElementChild;
      wireChangeReview(lastDoneEl);
      wireSpeak(lastDoneEl);
      applySpeakPack(lastDoneEl, {
        glance: lastRecap?.text,
        walk: lastWalk?.text,
      });
      sealedSeq = turnSeq;
      setBusy(false);
      // Decision chips only when last assistant is truly last (no user after).
      // Sticky dock so they survive scroll + wake without hunting the bubble.
      // Soft tool false-fails (agy late Read after a full recap) still get chips.
      if (turnSucceeded(lastAsst.ok, lastAsst.soft, lastAsst.text, lastAsst.error, lastAsst.softPromote) && !lastAsst.soft) {
        offerDecisionChips(lastDoneEl, lastAsst.text || '');
      } else {
        clearDecisionChips();
      }
      setStatusChip('done');
      aloudChat.processAll(scroll);
      setTimeout(() => foldRowsIn(scroll), 0);
      if (atBottom()) stick();
    } catch {
      // Network fail — clear streaming flag but do NOT claim ok:true on partial.
      if (st) {
        st.bubble.classList.remove('streaming');
        stream = null;
      }
      setBusy(false);
      setStatusChip('done');
    }
  }));

  const draft = bindComposerDraft(input, { machine: S.machine, thread: key });
  composerDrafts.set(input, draft);
  unsubs.push(() => draft.destroy());
  const sendNote = sendNoteFor(input);
  // The box grows with what he types; past two lines the buttons stack in a column on its right
  // (.composer.tall), so the words keep the width instead of a 190px strip (2026-10-27).
  const composerEl = input.closest('.composer');
  const fitInput = () => {
    input.style.height = 'auto';
    const h = input.scrollHeight;
    input.style.height = Math.min(h, 130) + 'px';
    composerEl?.classList.toggle('tall', h > 70);
  };
  input.oninput = () => {
    fitInput();
    syncSendBtn();
    if (input.value.startsWith('/')) openPalette(input);
    else closePalette();
  };
  input.addEventListener('draftchange', () => { fitInput(); syncSendBtn(); });
  if (input.value) { fitInput(); syncSendBtn(); }
  // Enter sends · Shift+Enter is a newline. Ctrl/Cmd+Enter still sends too, so
  // existing muscle memory keeps working. This now matches the Pro/Swipe panel
  // composer, which already behaved this way — the full chat was the odd one
  // out, requiring Ctrl+Enter.
  // isComposing guard: while an IME (or a dictation tool typing into the box)
  // is mid-composition, Enter commits the candidate text and must NOT send.
  input.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.shiftKey) return;               // newline
    e.preventDefault();
    doSend();
  };
  sendBtn.onclick = () => { doSend(); };
  stopBtn.onclick = () => { doStop(); };
  const nlBtn = el.querySelector('#chatNewline');
  if (nlBtn) {
    const insertNewline = (e) => {
      if (e) e.preventDefault();
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      const val = input.value;
      input.value = val.slice(0, start) + '\n' + val.slice(end);
      input.selectionStart = input.selectionEnd = start + 1;
      input.dispatchEvent(new Event('input'));
      input.focus();
    };
    nlBtn.addEventListener('pointerdown', (e) => e.preventDefault());
    nlBtn.addEventListener('mousedown', (e) => e.preventDefault());
    nlBtn.onclick = (e) => { insertNewline(e); };
  }
  if (unstuckBtn) {
    unstuckBtn.onclick = () => requestUnstuck(key, { name: sess().name });
    unstuckBtn.hidden = !S.busy.has(key);
  }

  // (no in-app dictation — WhisperFlow types straight into the box)

  // attachments — ＋ picks files, each streams to the machine in base64 chunks;
  // the sent prompt then references the saved paths so Claude can read them
  // 2026-10-24: the draft keeps each upload, so the chips come back after leaving the page or a reload.
  const attachments = draft.savedAttachments(); // {id, name, path, size, done, failed, lost?, waiting?}
  const attachRow = el.querySelector('#attachRow');
  const fileInput = el.querySelector('#chatFiles');
  el.querySelector('#chatAttach').onclick = () => fileInput.click();

  const drawAttachments = () => {
    draft.files(attachments);
    attachRow.hidden = attachments.length === 0;
    attachRow.innerHTML = attachments.map((a, i) => `
      <span class="chip ${a.failed || a.lost ? 'red' : a.done ? 'blue' : 'amber'}" data-att="${i}"${a.lost ? ' data-lost' : ''} title="${a.lost ? 'Not attached any more: tap to pick it again' : 'Tap to remove'}">
        📎 ${esc(a.name)}${attState(a, a.size ? ` · ${fmtBytes(a.size)}` : '')} ✕
      </span>`).join('');
    attachRow.querySelectorAll('[data-att]').forEach((c) => c.onclick = () => {
      attachments.splice(+c.dataset.att, 1);
      drawAttachments();
      if (c.hasAttribute('data-lost')) fileInput.click();
    });
  };
  unsubs.push(draft.onFiles((files) => { if (upgradeWaiting(attachments, files)) drawAttachments(); }));
  if (attachments.length) drawAttachments();

  async function uploadFile(file, att) {
    const end = await uploadToMachine(file, (pct) => { att.pct = pct; drawAttachments(); });
    att.path = end.path; att.size = end.size; att.done = true;
  }

  const addFiles = async (files) => {
    for (const f of files) {
      const att = { name: f.name, pct: 0, done: false, failed: false };
      attachments.push(att);
      drawAttachments();
      try { await uploadFile(f, att); }
      catch (e) { att.failed = true; toast(`Upload failed: ${e.message}`, 'err'); }
      drawAttachments();
    }
  };
  fileInput.onchange = async () => { const files = [...fileInput.files]; fileInput.value = ''; await addFiles(files); };
  // Pasting a screenshot or a file into the box attaches it (every chat, 2026-11-03).
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files.map((f) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${Date.now().toString(36)}.${(String(f.type || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png'}`, { type: f.type || 'image/png' }))));
  });
  const offMic = wireMic(el.querySelector('#chatMic'), input);
  unsubs.push(offMic);

  async function doSend() {
    const typed = input.value.trim();
    const ready = attachments.filter((a) => a.done);
    if (attachments.some((a) => a.lost)) return toast(`${attachments.find((a) => a.lost).name} is not attached any more: tap its chip to pick it again, or remove it`, 'err');
    if (attachments.some((a) => !a.done && !a.failed)) return toast('Still uploading…', '');
    if (!typed && !ready.length) return;
    let text = typed || 'Take a look at the attached file(s).';
    if (ready.length) {
      text = `[Attached files — uploaded to this machine, read them from these paths:\n${ready.map((a) => `- ${a.path}`).join('\n')}]\n\n${text}`;
    }
    closePalette();
    if (sendBtn.disabled) return;
    // The box and the chips clear the moment he sends (2026-10-22); his line is on the page at once,
    // quieter until the bridge echoes it. Only a real failure puts the words back.
    sendNote(S.busy.has(key) ? 'Adding to the queue…' : '');
    const ticket = draft.begin(text);
    const sentAt = Date.now();
    for (const att of ready) { const i = attachments.indexOf(att); if (i >= 0) attachments.splice(i, 1); }
    drawAttachments();
    fitInput(); syncSendBtn();
    const pend = addUser(text, true);
    pendingSends.push({ el: pend, text });
    sendBtn.disabled = true;
    const fresh = freshKeys.has(key);
    try {
      const r = await sendToSession(key, text, fresh);
      if (!r.accepted) throw new Error(r.reason || r.error || 'Send not confirmed.');
      draft.accepted(ticket);
      if (r.failed) sendNote(`It couldn’t start: ${r.error || 'unknown error'}. Send it again when you’re ready.`);
      else if (r.retained) sendNote(`Received, but no AI has room right now (${r.error || r.state}). It retries by itself; nothing behind it is blocked.`);
      else if (r.queued) { sendNote('Queued — your message will be answered when this session is ready.'); toast(r.position ? `Queued (#${r.position})` : 'Queued', ''); }
      else sendNote('');
      freshKeys.delete(key);
    } catch (e) {
      if (/timeout|timed out/i.test(String(e.message || e))) {
        if (await acceptedAfterTimeout(key, text, sentAt)) {
          draft.accepted(ticket);
          settlePending(pendingSends, text);
          sendNote('Received by the bridge. Check the message status above.');
          freshKeys.delete(key);
          return;
        }
        const i = pendingSends.findIndex((x) => x.el === pend); if (i >= 0) pendingSends.splice(i, 1);
        pend.remove();
        draft.restore(ticket);
        attachments.push(...ready); drawAttachments();
        input.dispatchEvent(new Event('input'));
        sendNote('Couldn’t confirm delivery. Check the conversation before sending again.');
        return;
      }
      const i = pendingSends.findIndex((x) => x.el === pend); if (i >= 0) pendingSends.splice(i, 1);
      pend.remove();
      draft.restore(ticket);
      attachments.push(...ready); drawAttachments();
      input.dispatchEvent(new Event('input'));
      sendNote(`Didn’t send — it’s back in the box. Tap to retry. (${e.message})`, doSend);
      toast(e.message, 'err');
    }
    finally { sendBtn.disabled = false; syncSendBtn(); }
  }

  async function doStop() {
    setBusy(false);
    setStatusChip('stopped');
    const st = liveStream();
    if (st) { st.bubble.classList.remove('streaming'); stream = null; }
    try { await req('claude.stop', { sessionKey: key }); } catch (e) { toast(e.message, 'err'); }
  }

  // Clear liveness timer + restore chrome when leaving the chat.
  // Persist only what's actually in the box — never re-write a cleared draft.
  unsubs.push(() => {
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }

    document.getElementById('app')?.classList.remove('chat-immersive');
    const tb = document.getElementById('tabbar');
    if (tb) tb.hidden = false;
  });
}

/* palette */
const DEFAULT_SNIPPETS = [
  { label: 'Where are we at?', text: 'where are we at? read the vault project page and give me: phase, last session, open items, top 3 next steps.' },
  // 'Wrap it up' removed 2026-07-24: redundant with the real /wrap-it-up skill, which now
  // surfaces in the palette on its own (skillSnips) and was causing a double-entry on "/wrap".
  { label: 'Ship to dev', text: 'commit and push this to dev, confirm the dev site deployed, give me the URL.' },
  { label: 'Run checks', text: 'run the syntax checks / tests for what we changed and report honestly.' },
  { label: 'What broke?', text: 'read the latest logs and tell me what broke, root cause first, no code yet.' },
];
let skillSnips = [];      // real skills from the machine, fetched once per view
let skillSnipsAt = 0;
function refreshSkills() {
  if (Date.now() - skillSnipsAt < 300000) return; // 5-min cache
  skillSnipsAt = Date.now();
  req('skills.list').then((r) => {
    skillSnips = (r.skills || []).map((s) => ({ label: `/${s.name}`, text: `/${s.name}`, desc: s.description }));
  }).catch(() => {});
}
function getSnippets() {
  try { return [...JSON.parse(localStorage.getItem('ms_snippets') || '[]'), ...skillSnips, ...DEFAULT_SNIPPETS]; }
  catch { return [...skillSnips, ...DEFAULT_SNIPPETS]; }
}
function openPalette(input) {
  closePalette();
  const q = input.value.slice(1).toLowerCase();
  const items = getSnippets().filter((s) => !q || s.label.toLowerCase().includes(q) || s.text.toLowerCase().includes(q));
  if (!items.length) return;
  const p = document.createElement('div');
  p.className = 'palette'; p.id = 'cmdPalette';
  p.innerHTML = items.slice(0, 8).map((s, i) => `<div class="item" data-i="${i}"><strong>${esc(s.label)}</strong><div class="sub">${esc((s.desc || s.text).slice(0, 90))}</div></div>`).join('');
  document.body.appendChild(p);
  p.querySelectorAll('.item').forEach((it) => it.onclick = () => {
    input.value = items[+it.dataset.i].text;
    input.dispatchEvent(new Event('input'));
    closePalette(); input.focus();
  });
}
function closePalette() { document.getElementById('cmdPalette')?.remove(); }

/** In-chat session rail — jump between desks without back→list.
 *  Stay in the same lane: work ↔ work, harness ↔ harness. */
function openSessionSwitcher(currentKey) {
  const admin = isAppSession(currentKey);
  const lane = admin ? appSessions() : workSessions();
  const own = admin ? null : (getViewGroup() || findGroupFor(currentKey));
  const paint = (scopeAll) => {
    const group = (!admin && !scopeAll) ? own : null;
    const items = (group
      ? lane.filter((s) => group.keys.includes(s.key))
      : lane
    ).filter((s) => !s.archived);
    if (!items.length) return toast(admin ? 'No admin sessions' : 'No sessions', '');
    const title = admin
      ? 'Switch admin session'
      : (group ? group.name : 'Switch session');
    const s = sheet(`
      <div class="sr-head">
        <h2>${esc(title)}</h2>
        ${admin ? '' : `<div class="sr-views" role="group" aria-label="Other ways to switch">
          <button type="button" class="btn ghost sr-view" data-mode="pro" title="Pro view: every session side by side">⊞ Pro</button>
          <button type="button" class="btn ghost sr-view" data-mode="swipe" title="Swipe view: one session per screen">⇆ Swipe</button>
        </div>`}
      </div>
      ${group ? `<p class="muted small" style="margin:0 0 10px">Sessions in this group. Pro and Swipe stay inside the box.</p>` : ''}
      <div class="sess-rail" id="sessRail">
        ${items.map((x) => {
          const busy = S.busy.has(x.key);
          const on = x.key === currentKey;
          const pulse = pulseChipHtml(x.key);
          return `
          <button type="button" class="sess-rail-item ${on ? 'on' : ''}" data-key="${esc(x.key)}" ${on ? 'disabled' : ''}>
            <span class="sri-name">${esc(x.name || x.key)}</span>
            <span class="sri-meta">${esc(x.repo || 'home')}${x.provider && x.provider !== 'anthropic' ? ` · ${esc(x.provider)}` : ''}</span>
            <span class="sri-state">${on ? '<span class="chip mini">here</span>' : (pulse || (busy ? '<span class="chip mini amber">●</span>' : ''))}</span>
          </button>`;
        }).join('')}
      </div>
      <div class="actions">
        ${!admin && own && !scopeAll ? '<button class="btn ghost" id="srAll">All sessions</button>' : ''}
        <button class="btn ghost" id="srClose">Close</button>
      </div>`);
    s.el.querySelector('#srClose').onclick = s.close;
    // Pro / Swipe used to be header buttons (moved here 2026-10-15).
    s.el.querySelectorAll('.sr-view').forEach((b) => {
      b.onclick = () => {
        s.close();
        const g = findGroupFor(currentKey);
        setViewGroup(g ? g.id : '');
        setViewMode(b.dataset.mode);
        nav(sessionListRoute(currentKey));
      };
    });
    s.el.querySelector('#srAll')?.addEventListener('click', () => {
      s.close();
      paint(true);
    });
    s.el.querySelectorAll('.sess-rail-item').forEach((btn) => {
      if (btn.disabled) return;
      btn.onclick = () => {
        s.close();
        if (group) setViewGroup(group.id);
        else if (!admin) setViewGroup('');
        nav(`sessions/${encodeURIComponent(btn.dataset.key)}`);
      };
    });
  };
  paint(false);
}

/** Phone-side "Session stuck" — confirms then calls bridge session.unstuck. */
async function requestUnstuck(key, { name } = {}) {
  const label = name || S.sessions.find((x) => x.key === key)?.name || key;
  const ok = await confirmSheet({
    title: `Unstick ${label}?`,
    body: 'Stops the runner, kills orphan CLI processes for this chat, drops a poisoned native resume id, and re-primes a recovery turn from the Mothership transcript. Use when the agent is silent/frozen — not for a normal mid-turn pause.',
    confirmText: 'Unstick',
    danger: false,
  });
  if (!ok) return null;
  toast('Unsticking…', '');
  try {
    const r = await req('session.unstuck', { sessionKey: key }, 45000);
    const bits = [];
    if (r.droppedSid) bits.push('cleared resume');
    if ((r.killed || []).length) bits.push(`killed ${r.killed.length} orphan${r.killed.length === 1 ? '' : 's'}`);
    if (r.recovery) bits.push(r.recovery === 'replay' ? 'replaying turn' : 'status recovery');
    toast(bits.length ? `Unstuck — ${bits.join(' · ')}` : 'Unstuck', 'ok');
    return r;
  } catch (e) {
    const raw = e?.message || String(e || '');
    // Live Workstation process older than package tip (session.unstuck landed in bridge 1.8.12).
    if (/unknown type\s+session\.unstuck/i.test(raw)) {
      toast('Unstick needs Workstation bridge recycle (live process pre-1.8.12). Desk: node bridge/tools/unstuck-session.mjs <key>', 'err');
    } else {
      toast(raw || 'Unstick failed', 'err');
    }
    return null;
  }
}

async function sessionMenu(key) {
  const fresh = freshKeys.has(key);
  const cur = S.sessions.find((x) => x.key === key) || {};
  // Open the sheet NOW. Awaiting providers.list used to stall ⋯ More for ~15s
  // whenever Workstation was slow. Seed from cache; refresh in the background.
  const provs = providersCache || mergeProviders([]);
  loadProviders({ force: !!S.online }).catch(() => {});
  // Auto-fallback = free chain only (money-guard). Always list full free set.
  const freeOpts = [
    { id: '', label: 'Off' },
    ...failoverOrder().map((id) => {
      const live = provs.find((p) => p.id === id);
      const name = PROVIDER_SHORT[id] || id;
      // Only tag offline when we actually heard from the bridge (cache set).
      const off = providersCache && live && !live.available ? ' · offline' : '';
      return { id, label: `${name}${off}` };
    }),
  ];
  const fb = cur.fallback || '';
  const fbHtml = freeOpts.map((o) =>
    `<option value="${esc(o.id)}" ${o.id === fb ? 'selected' : ''}>${esc(o.label)}</option>`
  ).join('');

  const s = sheet(`
    <h2>Session Options</h2>
    <div class="sm-chat-settings" role="group" aria-label="Chat settings">
      <div class="sm-cs-label">Chat settings</div>
      <div class="sm-cs-grid">
        <button type="button" class="btn ghost" id="smTheme">🎨 Theme</button>
        <button type="button" class="btn ghost" id="smSpeak">🎙 Speak voices</button>
        <button type="button" class="btn ghost" id="smQuick">⚡ Quick replies</button>
        <button type="button" class="btn ghost" id="smBrain">🧠 Second brain</button>
        <button type="button" class="btn ghost" id="smModes">✦ Modes</button>
        <button type="button" class="btn ghost" id="smDetails">🗓 Message details</button>
        <button type="button" class="btn ghost" id="smSummaries" role="switch" aria-checked="false">📝 Always expand</button>
        <button type="button" class="btn ghost" id="smBell">🔔 Notifications</button>
        <button type="button" class="btn ghost" id="smInbox">📥 Carl's inbox</button>
      </div>
    </div>

    <div class="field"><label>Rename</label><input id="smName" value="${esc(cur.name || '')}"></div>
    <div class="field"><label>Auto-fallback if helm runs out</label>
      <select id="smFallback">${fbHtml}</select>
      <div class="sub muted small" style="margin-top:6px">Free chain only: GPT → XAI → Anti-Gravity → OpenCode. Claude is manual helm only (never silent).</div>
    </div>
    <button class="btn ghost" id="smWrap" style="width:100%;margin-bottom:10px" ${cur.wrapState === 'wrapping' ? 'disabled' : ''}>${cur.wrapState === 'wrapping' ? 'Wrapping…' : 'Wrap it up'}</button>
    <button class="btn ghost" id="smFresh" style="width:100%;margin-bottom:10px">${fresh ? '✓ Fresh context on next message — tap to cancel' : '🧠 New chat (fresh context on next message)'}</button>
    <div class="actions">
      <button class="btn ghost" id="smSave">Save</button>
      <button class="btn ghost" id="smArchive">🗂 Archive</button>
      <button class="btn danger" id="smDelete">🗑 Delete</button>
    </div>
    <div class="sub muted small" style="margin-top:10px">
      <strong>Wrap it up</strong> writes this chat into the vault and checks the pages really landed — it puts nothing away.<br>
      <strong>Archive</strong> hides the card and stops it; it comes back from 🗂 Archived.<br>
      <strong>Delete</strong> removes the hub history for good. Either way the Claude Code conversation on the machine is untouched.
    </div>`);

  // Chat settings — the same controls as the message-box buttons.
  const live = () => (activeChatEl && activeChatEl.key === key ? activeChatEl : null);
  const chatRootEl = () => document.querySelector('#chatRoot');
  s.el.querySelector('#smTheme').onclick = () => {
    s.close();
    if (live()?.openTheme) live().openTheme();
    else openChatThemePicker(key, { scopeEl: chatRootEl(), sessionName: cur.name || key });
  };
  s.el.querySelector('#smSpeak').onclick = () => { s.close(); openSpeakVoicePicker(() => {}); };
  s.el.querySelector('#smQuick').onclick = () => {
    s.close();
    if (live()?.openQuick) live().openQuick();
    else openQuickReplyPicker(() => {});
  };
  s.el.querySelector('#smBrain').onclick = () => {
    s.close();
    if (live()?.openBrain) live().openBrain();
    else openSecondBrainPicker(key, { onChange: () => live()?.paintSbBtn?.() });
  };
  const modesBtn = s.el.querySelector('#smModes');
  if (!live()?.toggleModes) modesBtn.hidden = true;
  modesBtn.onclick = () => { s.close(); live()?.toggleModes?.(); };
  // Inside a chat the bell and Carl's inbox left the app bar (chat-look.js); they live here.
  const detailsBtn = s.el.querySelector('#smDetails');
  if (!live()?.toggleReveal) detailsBtn.hidden = true;
  detailsBtn.onclick = () => { s.close(); live()?.toggleReveal?.(); };
  // Summaries only (every chat on this device): a switch that stays in the sheet so he sees it land.
  const sumBtn = s.el.querySelector('#smSummaries');
  const paintSum = () => { sumBtn.setAttribute('aria-checked', String(!summariesOn())); sumBtn.textContent = `📝 Always expand · ${summariesOn() ? 'off' : 'on'}`; };
  paintSum();
  sumBtn.onclick = () => { setSummaries(!summariesOn()); paintSum(); };
  s.el.querySelector('#smBell').onclick = () => { s.close(); document.getElementById('bellBtn')?.click(); };
  s.el.querySelector('#smInbox').onclick = () => { s.close(); document.getElementById('scInboxBtn')?.click(); };

  let curFallback = fb;
  s.el.querySelector('#smFallback').onchange = async (e) => {
    const p = e.target.value;
    try {
      await req('session.setfallback', { key, fallback: p || null });
      curFallback = p;
      toast(p ? `Fallback → ${PROVIDER_SHORT[p] || p}` : 'Fallback off', 'ok');
    } catch (err) {
      toast(err.message, 'err');
      e.target.value = curFallback;
    }
  };
  s.el.querySelector('#smWrap').onclick = async () => {
    s.close();
    toast('Wrapping session…', 'ok');
    const live = S.sessions.find((x) => x.key === key);
    if (live) {
      live.wrapState = 'wrapping';
      live.wrapError = null;
    }
    try {
      await req('session.wrap', { key });
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  s.el.querySelector('#smFresh').onclick = () => {
    if (freshKeys.has(key)) {
      freshKeys.delete(key);
      toast('Fresh context cancelled — next message resumes', '');
    } else {
      freshKeys.add(key);
      toast('Next message starts a fresh context', 'ok');
      document.getElementById('chatScroll')?.insertAdjacentHTML('beforeend',
        `<div class="small muted" style="text-align:center">— next message starts a fresh context —</div>`);
    }
    s.close();
  };
  s.el.querySelector('#smSave').onclick = async () => {
    try {
      await req('session.rename', { key, name: s.el.querySelector('#smName').value });
      const live = S.sessions.find((x) => x.key === key);
      if (live) live.name = s.el.querySelector('#smName').value;
      const nameEl = document.getElementById('chatName');
      if (nameEl) nameEl.textContent = s.el.querySelector('#smName').value;
      toast('Saved', 'ok');
      s.close();
    } catch (e) { toast(e.message, 'err'); }
  };
  s.el.querySelector('#smArchive').onclick = () => {
    s.close();
    leaveSession(key);
    toast('Archived — restorable from 🗂 Archived', 'ok');
    req('session.archive', { key }).catch((e) => {
      rememberSession(key);
      toast(e.message, 'err');
    });
  };
  s.el.querySelector('#smDelete').onclick = async () => {
    s.close();
    const ok = await confirmSheet({ title: 'Delete session?', body: DELETE_BODY, confirmText: 'Delete' });
    if (!ok) return;
    // Leave NOW. Waiting on session.delete used to stall on claude.stop —
    // the empty "Fresh session" page sat there until you walked out yourself.
    leaveSession(key);
    toast('Deleted', 'ok');
    req('session.delete', { key }).catch((e) => {
      const msg = e?.message || 'delete failed';
      if (/unknown session/i.test(msg)) return;
      rememberSession(key);
      toast(msg, 'err');
    });
  };
}
