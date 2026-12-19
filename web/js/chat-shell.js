// chat-shell.js — THE chat shell (Agent Core slice 41, check LK1). One module, mounted by every agent desk (Coach,
// Keeper, Ops Ops, Inventory, Harry, ContentAgent, Chief, the Ingestor, Writer, Fieldagent, CARL), by every build session and by
// the All agents cards. Lenny's look decisions (2026-11-02 19:50Z): agents stay on the bottom bar as today; each
// agent gets Fieldagent's layout (a sidebar, the chat as its first tab, its own tabs below); the memory bar and the wrap
// state as Fieldagent has them, on every agent and session.
//
// What it owns (so no desk can drift from it):
//   - the layout: a sidebar that docks / folds to a rail on a desk and slides over the page on a phone, the chat as
//     the first page, the agent's own pages below, and Schedule, Browser, Connections and Library on every agent (agent-panels.js);
//     the split view (chat and a page side by side);
//   - the shell header: the sidebar head with the agent's name, then the HELM CHIP (vendor · model · effort, names
//     from the registry) and FIELDAGENT'S MEMORY BAR (fill of the real Agent Core line, colour steps at 80 and 95
//     percent, and 'Wrapping up' / 'Fresh · part N' instead of a dead full bar; the numbers are shell-memory.js).
//     The chat header itself stays the sidebar button and the agent's face only (CLAUDE.md, Lenny 2026-10-24);
//   - the controls: Stuck? (shown while the agent works) and the Yes-do-it row (the agent's own ask-first cards
//     from the gateway, the same Yes / No the notice strip sends, gateway-cards.js);
//   - the reading: swipe-left stamps, replies collapsed to the plain-English block with chevron, copy and speaker
//     (chat-look.js), the skin and theme row (chat-skin.js).
// What stays in the per-agent file: the agent's own pages, its about text and anything truly its own (Fieldagent's
// work-guard notes, Coach's gym bits, CARL's operator controls).
//
//   const shell = mountChatShell(el, { agent, name, badge, accent, still, pages, about, placeholder, ... });
//   shell.chrome.setMemory({ tokens, line, part, phase }); shell.chrome.setHelm({ provider, model, effort });
//
// Pages that already draw their own layout (Fieldagent, CARL's #/talk, the build-session chat) mount the same header
// pieces into their own sidebar or helm chip with mountShellChrome(...).
import { esc, req, toast, fmtBytes, sheet } from './app.js';
import { mountModesBar } from './chat-modes.js?v=1';
import { openQuickReplyPicker } from './chat-quick.js?v=1';
import { openRecallSheet } from './chat-recall.js?v=1';
import { injectChatSkin, applyScheme, schemePickerHtml, wireSchemePicker } from './chat-skin.js?v=8';
import { injectChatLook, enterChat, noticesHtml, wireNotices, micHtml } from './chat-look.js?v=8';
import { panelPages, rosterFor, PANEL_IDS } from './agent-panels.js?v=4';
import { gatewayCardsFor, answerGatewayCard } from './gateway-cards.js?v=3';
import { memoryState, helmText, coreLine, wrapPhaseFromRows, WRAPPING_WORDS, vendorOf } from './shell-memory.js?v=1';

export { memoryState, helmText, coreLine, wrapPhaseFromRows, WRAPPING_WORDS, vendorOf as vendorOfShell };
export const SHELL_VERSION = 2;

const DESK_MQ = '(min-width: 1100px)';
const svg = (d, s = 18) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const IC = {
  side: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>'),
  chat: svg('<path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l.9-4.2A8 8 0 1 1 20 12z"/>'),
  tag: svg('<path d="M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>', 16),
  speak: svg('<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>', 17),
  stop: '<svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2.5" fill="currentColor"/></svg>',
  create: svg('<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-5-5L5 21"/>', 16),
  modes: svg('<path d="M12 3l2.2 5.6L20 9.5l-4.4 3.9L17 19l-5-3-5 3 1.4-5.6L4 9.5l5.8-.9z"/>', 15),
  quick: svg('<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>', 15),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>', 15),
  up: svg('<path d="M12 19V5M6 11l6-6 6 6"/>', 17),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>', 15),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 15),
  split: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 4v16"/>', 17),
  eye: svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', 17),
};

/** A page that shows one of his own sites inside the agent's tab, with Open ↗ as the way out
 *  (a frame that can't sign in shows blank). Shared by Coach, Keeper, ContentAgent, Ops Ops, Writer and new agents. */
export const framePage = (id, label, icon, url, note, openUrl) => ({ id, label, icon, url, render(host) {
  host.style.cssText = 'display:flex;flex-direction:column;overflow:hidden';
  const extLink = openUrl && openUrl !== url ? ` · <a href="${esc(openUrl)}" target="_blank" rel="noopener">WorkspaceOS ↗</a>` : '';
  host.innerHTML = `<div class="ad-fnote"><span>${esc(note)}</span><span><a href="${esc(url)}" target="_blank" rel="noopener">Open ↗</a>${extLink}</span></div>
    <iframe title="${esc(label)}" src="${esc(url)}" loading="lazy" class="ad-frame"
      allow="clipboard-read; clipboard-write; fullscreen; camera; microphone"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"></iframe>`;
} });
/** A tab from an agent definition's desk.tabs ({id, label, url, note}): framed like framePage, with a plain icon. */
export const tabPage = (t) => framePage(t.id, t.label, svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>'), t.url, t.note || t.url);

export const SPARK = `<svg class="ad-spark" viewBox="0 0 24 24" aria-hidden="true">${Array.from({ length: 8 }, (_, i) => `<rect x="11" y="1.5" width="2" height="8" rx="1" transform="rotate(${i * 45} 12 12)"/>`).join('')}</svg>`;

/** chat first, the agent's own pages below, then Schedule, Browser, Connections and Library on every agent. */
export function shellPages(agent, name, own = []) {
  const mine = (own || []).filter((p) => p && p.id && !['chat', ...PANEL_IDS].includes(p.id));
  const panels = panelPages(agent);
  return { pages: [{ id: 'chat', label: `Chat with ${name}`, icon: IC.chat }, ...mine, ...panels], own: [...mine, ...panels] };
}

// ── the header pieces (helm chip, memory bar, Yes-do-it row) ─────────────────────────────────────────────────
const CHROME_CSS = `
.csh-helm { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 26px; padding: 2px 9px; box-sizing: border-box; border: 1px solid var(--cl-line2, rgba(128,128,128,.4)); border-radius: 99px; font: 500 12px/1.2 var(--cl-sans, system-ui); color: var(--cl-text, inherit); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.csh-helm::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--cl-accent, #7c8cff); }
.csh-helm[data-vendor=anthropic]::before { background: #d97757; } .csh-helm[data-vendor=codex]::before { background: #10a37f; }
.csh-helm[data-vendor=grok]::before { background: #9aa4b2; } .csh-helm[data-vendor=antigravity]::before { background: #4f8df7; }
.csh-helm[data-vendor=muse]::before { background: #b06bf3; } .csh-helm[data-vendor=opencode]::before { background: #e0b84f; }
.csh-mem { flex: none; display: inline-flex; align-items: center; gap: 6px; font: 12px/1 var(--cl-sans, system-ui); color: var(--cl-muted, inherit); white-space: nowrap; }
.csh-mem i { position: relative; display: block; width: 46px; height: 4px; border-radius: 2px; background: var(--cl-line2, rgba(128,128,128,.35)); overflow: hidden; }
.csh-mem i b { position: absolute; inset: 0 auto 0 0; display: block; border-radius: 2px; background: var(--cl-ok, #3ddc84); transition: width .3s ease; }
.csh-mem[data-step=warm] i b { background: #f5b842; } .csh-mem[data-step=hot] i b { background: #ff6b5e; }
.csh-mem[data-step=failed] i b { background: #ff6b5e; } .csh-mem[data-step=failed] { color: #ff8b8b; }
.csh-mem[data-step=unknown] i b { width: 0 !important; }
.csh-mem[data-step=wrapping] { color: var(--cl-text, inherit); }
.csh-mem[data-step=wrapping] i b { width: 100% !important; background: repeating-linear-gradient(90deg, #f5b842 0 8px, transparent 8px 12px); animation: cshWrap 1.1s linear infinite; }
.csh-mem[data-step=fresh] i b { background: var(--cl-accent, #7c8cff); }
.csh-mem[data-step=fresh] { color: var(--cl-text, inherit); }
@keyframes cshWrap { from { background-position: 0 0; } to { background-position: 24px 0; } }
@media (prefers-reduced-motion: reduce) { .csh-mem[data-step=wrapping] i b { animation: none; } }
.csh-yes { display: flex; flex-direction: column; gap: 6px; }
.csh-yes[hidden] { display: none; }
.csh-ask { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 10px; border-radius: 10px; background: var(--cl-raise2, rgba(128,128,128,.12)); border: 1px solid var(--cl-line2, rgba(128,128,128,.35)); font: 13px/1.35 var(--cl-sans, system-ui); color: var(--cl-body, inherit); }
.csh-ask .w { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; }
.csh-ask .w b { color: var(--cl-text, inherit); font-weight: 600; }
.csh-ask button { min-height: 36px; padding: 0 12px; border-radius: 18px; font: 600 13px/1 var(--cl-sans, system-ui); cursor: pointer; }
.csh-ask .csh-y { border: 0; background: #3d7eff; color: #fff; }
.csh-ask .csh-n { border: 1px solid var(--cl-line2, rgba(128,128,128,.5)); background: none; color: var(--cl-body, inherit); }
.csh-ask button:disabled { opacity: .6; cursor: default; }
.csh-ask .said { flex: 1 1 100%; } .csh-ask .said.ok { color: #2fb66a; } .csh-ask .said.bad { color: #ff8b8b; }
`;
const ATTACH_CSS = `
/* The one attach button (2026-11-03): every chat, left of the words, the same 36px round as CARL's and a build session's. */
.ad-attach { flex: none; width: 36px; height: 36px; margin-right: 6px; border: 1px solid var(--cl-line2); border-radius: 50%; background: transparent; color: var(--cl-muted); display: grid; place-items: center; cursor: pointer; }
.ad-attach:hover { background: var(--cl-hover); color: var(--cl-text); }
.ad-attach[disabled] { opacity: .5; cursor: default; }
.ad-attach-row { width: min(100%, 47rem); margin: 0 auto 6px; display: flex; flex-wrap: wrap; gap: 6px; }
/* The tools row every chat shares (2026-11-03): Create, Modes, Quick, Search above the box; the crow keeps mic, stop, send. */
.ad-tools { width: min(100%, 47rem); margin: 0 auto 6px; display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; }
.ad-tools::-webkit-scrollbar { display: none; }
.ad-tool { flex: none; display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 10px; border: 1px solid var(--cl-line2); border-radius: 99px; background: transparent; color: var(--cl-muted); font: 600 12px/1 var(--cl-sans); cursor: pointer; }
.ad-tool:hover { color: var(--cl-text); background: var(--cl-hover); }
.ad-tool.on { color: var(--cl-text); border-color: var(--cl-accent, #7c8cff); }
.ad-tool svg { width: 15px; height: 15px; }
[data-modes-bar] { width: min(100%, 47rem); margin: 0 auto; }
.ad-attach-row[hidden] { display: none; }
.ad-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 5px 10px; border-radius: 99px; border: 1px solid var(--cl-line2); background: var(--cl-raise); color: var(--cl-text); font: 13px/1.3 var(--cl-sans); cursor: pointer; }
.ad-chip[data-k=up] { color: var(--cl-muted); }
.ad-chip[data-k=bad] { color: var(--cl-bad, #e5484d); border-color: currentColor; }
.ad-chip .n { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ad-chip .x { opacity: .6; }
/* A sent message's files, in the bubble: the same chip, not a path dump. */
.ad-sentfiles { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 6px; }
.ad-sentfiles .ad-chip { cursor: default; background: transparent; border-color: color-mix(in srgb, currentColor 30%, transparent); }
.ad-comp, .fieldagent-comp { padding-left: 6px; }
`;
export function injectShellChromeCss() {
  if (document.getElementById('csh-css')) return;
  const s = document.createElement('style'); s.id = 'csh-css'; s.textContent = CHROME_CSS + ATTACH_CSS; document.head.appendChild(s);
}
export const helmHtml = () => '<span class="csh-helm" data-csh-helm title="The helm answering now">Helm not read</span>';
/** The memory bar. `data-meter` is kept for the desk harnesses that predate the shell. */
export const memoryHtml = (id = '') => `<span class="csh-mem" data-csh-mem data-meter data-step="unknown" role="meter" aria-valuemin="0" aria-valuemax="100"${id ? ` id="${esc(id)}"` : ''}><i><b style="width:0"></b></i><span>not read</span></span>`;
export const yesHtml = () => '<div class="csh-yes" data-csh-yes hidden aria-live="polite"></div>';

/** Paint the memory bar from a memoryState(). */
export function paintMemory(el, st) {
  if (!el || !st) return;
  el.dataset.step = st.step;
  el.dataset.part = String(st.part || 1);
  const b = el.querySelector('i b'); if (b) b.style.width = `${st.fill}%`;
  const t = el.querySelector('span'); if (t) t.textContent = st.label;
  el.title = st.title;
  el.setAttribute('aria-label', `Memory: ${st.label}. ${st.title}`);
  if (st.pct === null) el.removeAttribute('aria-valuenow'); else el.setAttribute('aria-valuenow', String(Math.min(100, st.pct)));
}
export function paintHelm(el, h) {
  if (!el) return;
  const t = helmText(h || {});
  el.textContent = t.text;
  el.dataset.vendor = t.vendor;
  el.title = `The helm answering now: ${t.text}`;
}

/** Does a gateway card's agent belong to this desk (desk id, roster slug or desk agent)? */
export function agentMatcher(agent) {
  const r = rosterFor(agent);
  const ids = new Set([agent, r && r.slug, r && r.desk_agent, r && r.overview_id].filter(Boolean));
  return (a) => ids.has(a);
}

/**
 * Mount the shell's header pieces into a page.
 *   root     the page's outer element (gets data-chat-shell="<agent>")
 *   agent    the agent id (desk id, roster slug, 'session:<key>' for a build session)
 *   kind     'desk' | 'fieldagent' | 'carl' | 'session' | 'card'
 *   status   a host the helm chip, the memory bar and the Yes-do-it row are appended to (when given)
 *   memory / helm / yes   existing elements to use instead (a build session's helm chip already exists)
 * Returns { setMemory(input), setHelm(h), memoryEl, helmEl, yesEl, destroy() }.
 */
export function mountShellChrome({ root, agent, kind = 'desk', status = null, memory = null, helm = null, yes = null, yesAgent = agent } = {}) {
  injectShellChromeCss();
  if (root) { root.dataset.chatShell = agent; root.dataset.chatShellKind = kind; root.dataset.chatShellV = String(SHELL_VERSION); }
  const add = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); const n = t.content.firstElementChild; status.appendChild(n); return n; };
  const helmEl = helm || (status ? add(helmHtml()) : null);
  const memoryEl = memory || (status ? add(memoryHtml()) : null);
  const yesEl = yes || (status && yesAgent ? add(yesHtml()) : null);
  if (memoryEl) { memoryEl.classList.add('csh-mem'); memoryEl.dataset.cshMem = ''; if (!memoryEl.dataset.step) memoryEl.dataset.step = 'unknown'; }
  let last = null;
  const setMemory = (input) => { last = memoryState(input || {}); paintMemory(memoryEl, last); return last; };
  const setHelm = (h) => paintHelm(helmEl, h);
  // The Yes-do-it row: this agent's own ask-first cards, answered with the same call the notice strip makes.
  const match = yesAgent ? agentMatcher(yesAgent) : null;
  const paintYes = () => {
    if (!yesEl || !match) return;
    const rows = gatewayCardsFor(match).slice(0, 3);
    yesEl.hidden = !rows.length;
    yesEl.innerHTML = rows.map(({ card: c, said }) => (said
      ? `<div class="csh-ask" data-csh-card="${esc(c.id)}"><span class="said ${said.ok ? 'ok' : 'bad'}" role="status">${esc(said.text)}</span></div>`
      : `<div class="csh-ask" data-csh-card="${esc(c.id)}"><span class="w"><b>Waiting on you</b> · ${esc(c.proposedAction || c.title || 'an ask-first step')}</span><button type="button" class="csh-y" data-csh-yesbtn="${esc(c.id)}">Yes, do it</button><button type="button" class="csh-n" data-csh-nobtn="${esc(c.id)}">No</button></div>`)).join('');
  };
  const onClick = (e) => {
    const y = e.target.closest('[data-csh-yesbtn],[data-csh-nobtn]');
    if (!y || !yesEl.contains(y)) return;
    const row = y.closest('.csh-ask');
    answerGatewayCard(y.dataset.cshYesbtn || y.dataset.cshNobtn, y.dataset.cshYesbtn ? 'yes' : 'no', row);
  };
  if (yesEl) { yesEl.addEventListener('click', onClick); document.addEventListener('gw-cards', paintYes); paintYes(); }
  return {
    memoryEl, helmEl, yesEl, setMemory, setHelm, state: () => last, paintYes,
    destroy() { if (yesEl) { yesEl.removeEventListener('click', onClick); document.removeEventListener('gw-cards', paintYes); } },
  };
}

// ── the full layout (every agent-chat and Hub desk) ──────────────────────────────────────────────────────────
const CSS = `
#view:has(.ad-shell) { padding: 0; overflow: hidden; display: flex; flex-direction: column; }
.ad-shell { position: relative; flex: 1; min-height: 0; display: flex; background: var(--cl-bg); color: var(--cl-body); font-family: var(--cl-sans); }
.ad-shell button { font-family: inherit; }
.ad-ib { flex: none; display: inline-grid; place-items: center; width: 34px; height: 34px; border: 0; border-radius: 8px; background: transparent; color: var(--cl-muted); cursor: pointer; }
.ad-ib:hover { background: var(--cl-hover); color: var(--cl-text); }
.ad-ib:focus-visible, .ad-nav button:focus-visible, .ad-new:focus-visible { outline: 2px solid var(--cl-accent); outline-offset: 1px; }
.ad-side { flex: none; width: 264px; display: flex; flex-direction: column; background: var(--cl-side); border-right: 1px solid var(--cl-line); overflow: hidden; transition: width .22s ease, transform .24s ease; z-index: 3; }
.ad-sidehead { display: flex; align-items: center; gap: 10px; padding: 10px 10px 8px 12px; min-height: 54px; }
.ad-mark { flex: none; width: 32px; height: 32px; border-radius: 9px; overflow: hidden; background: var(--cl-raise2); border: 1px solid var(--cl-line2); }
.ad-mark img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ad-brand { flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px; font: 600 16px/1.2 var(--cl-serif); color: var(--cl-text); white-space: nowrap; }
.ad-badge { padding: 2px 5px; border-radius: 4px; background: var(--ad-accent); color: #160616; font: 800 10px/1.3 var(--cl-sans); letter-spacing: .05em; }
.ad-new { display: flex; align-items: center; gap: 10px; margin: 4px 8px 10px; padding: 7px 8px; min-height: 40px; border: 0; border-radius: 9px; background: transparent; color: var(--cl-text); font: 500 14px/1.2 var(--cl-sans); cursor: pointer; text-align: left; white-space: nowrap; }
.ad-new:hover { background: var(--cl-hover); }
.ad-new .pl { flex: none; width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; background: var(--cl-send); color: var(--cl-send-ink); }
.ad-navlbl { padding: 6px 18px 4px; font: 500 12px/1.2 var(--cl-sans); color: var(--cl-muted); white-space: nowrap; }
.ad-nav { display: flex; flex-direction: column; gap: 2px; padding: 0 8px; }
.ad-nav button { display: flex; align-items: center; gap: 11px; min-height: 40px; padding: 0 10px; border: 0; border-radius: 9px; background: transparent; color: var(--cl-body); font: 500 14px/1.2 var(--cl-sans); cursor: pointer; text-align: left; white-space: nowrap; }
.ad-nav button svg { flex: none; color: var(--cl-muted); }
.ad-nav button:hover { background: var(--cl-hover); }
.ad-nav button[aria-current=page] { background: var(--cl-sel); color: var(--cl-text); }
.ad-nav button[aria-current=page] svg { color: var(--cl-accent); }
.ad-sidefoot { margin-top: auto; padding: 10px 10px 12px; border-top: 1px solid var(--cl-line); display: flex; flex-direction: column; gap: 10px; }
.ad-fold summary { list-style: none; cursor: pointer; padding: 6px 4px; font: 500 12.5px/1.3 var(--cl-sans); color: var(--cl-muted); min-height: 32px; display: flex; align-items: center; border-radius: 7px; }
.ad-fold summary::-webkit-details-marker { display: none; }
.ad-fold summary::after { content: ""; margin-left: auto; width: 6px; height: 6px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(45deg) translateY(-2px); }
.ad-fold[open] summary::after { transform: rotate(-135deg) translateY(-2px); }
.ad-fold[open] summary, .ad-fold summary:hover { color: var(--cl-text); }
.ad-fold .body { padding: 2px 4px 4px; font: 12.5px/1.5 var(--cl-sans); color: var(--cl-muted); max-height: 40vh; overflow-y: auto; }
.ad-fold .body b { color: var(--cl-text); font-weight: 600; }
.ad-fold .body p { margin: 0 0 7px; }
.ad-scrim { display: none; }
.ad-shell[data-side=rail] .ad-side { width: 58px; }
.ad-shell[data-side=rail] .lbl, .ad-shell[data-side=rail] .ad-navlbl, .ad-shell[data-side=rail] .ad-sidefoot, .ad-shell[data-side=rail] .ad-brand { display: none; }
.ad-shell[data-side=rail] .ad-sidehead { flex-direction: column; padding: 10px 0 6px; gap: 8px; }
.ad-shell[data-side=rail] .ad-new, .ad-shell[data-side=rail] .ad-nav button { justify-content: center; padding: 0; margin-left: 8px; margin-right: 8px; }
.ad-shell[data-side=rail] .ad-nav { padding: 0; }
@media (max-width: 1099px) {
  .ad-side { position: absolute; inset: 0 auto 0 0; width: min(296px, 84vw); transform: translateX(-102%); box-shadow: 0 0 40px rgba(0,0,0,.5); z-index: 6; }
  .ad-shell[data-side=drawer] .ad-side { transform: none; }
  .ad-scrim { display: block; position: absolute; inset: 0; background: rgba(0,0,0,.45); opacity: 0; pointer-events: none; transition: opacity .2s; z-index: 5; }
  .ad-shell[data-side=drawer] .ad-scrim { opacity: 1; pointer-events: auto; }
  /* One scroll for the whole drawer (2026-11-19, Lenny's mobile ruling): the sidebar is a fixed column
     with overflow hidden, so on a phone the lower page rows and the footer were simply cut off and
     unreachable. The drawer now scrolls as one column (the footer's margin-top:auto still pins it to
     the bottom when everything fits), and the rows are a phone's 44px tall. */
  .ad-side { overflow-y: auto; overscroll-behavior: contain; }
  .ad-nav { flex: none; }
  .ad-nav button { min-height: 44px; }
  .ad-new { min-height: 44px; }
}
@media (min-width: 1100px) { .ad-tog { display: none; } }
@media (prefers-reduced-motion: reduce) { .ad-side, .ad-scrim { transition: none; } }
.ad-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.ad-pane { flex: 1; min-height: 0; min-width: 0; display: none; flex-direction: column; }
.ad-pane[data-on] { display: flex; }
.ad-head { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 12px; min-height: 54px; }
.ad-id { min-width: 0; flex: 1; }
.ad-name { font: 500 15px/1.2 var(--cl-sans); color: var(--cl-text); }
.ad-state { font: 12px/1.3 var(--cl-sans); color: var(--cl-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ad-state[data-k=working] { color: var(--cl-accent); }
.ad-state[data-k=bad] { color: #ff8b8b; }
/* the shell header in the sidebar: helm chip, state, memory bar and Stuck?, the agent's own asks */
.ad-sstat { margin: 0 8px 10px; padding: 0 10px; display: flex; flex-direction: column; gap: 8px; }
.ad-sstat .ad-state { white-space: normal; }
.ad-sacts { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ad-shell[data-side=rail] .ad-sstat { display: none; }
.ad-thread { flex: 1; min-height: 0; overflow-y: auto; padding: 26px 16px 28px; display: flex; flex-direction: column; gap: 16px; overscroll-behavior: contain; }
.ad-row { position: relative; width: min(100%, 46rem); align-self: center; display: flex; flex-direction: column; gap: 4px; }
.ad-row[data-who=lenny] { align-items: flex-end; }
.ad-ubub { position: static; max-width: 85%; padding: 12px 18px; border-radius: 22px; background: var(--cl-user); color: var(--cl-text); font: 17px/1.5 var(--cl-sans); overflow-wrap: anywhere; white-space: pre-wrap; }
.ad-when { display: none; }
.ad-bub { position: static; width: 85%; box-sizing: border-box; padding: 12px 18px; border-radius: 22px; background: var(--cl-them); font: 17px/1.5 var(--cl-serif); color: var(--cl-body); overflow-wrap: anywhere; }
@media (min-width: 1100px) { .ad-ubub, .ad-bub { font-size: 16px; } }
.ad-bub > :first-child { margin-top: 0; } .ad-bub > :last-child { margin-bottom: 0; }
.ad-bub p { margin: 0 0 .9em; } .ad-bub ul, .ad-bub ol { margin: 0 0 .9em; padding-left: 1.5em; } .ad-bub li { margin: .3em 0; }
.ad-bub strong { color: var(--cl-text); font-weight: 600; }
.ad-bub a { color: var(--cl-link); text-decoration: underline; text-underline-offset: 2px; }
.ad-bub code { font-family: var(--mono); font-size: .84em; padding: 1px 5px; border-radius: 5px; background: var(--cl-code); color: var(--cl-code-ink); }
.ad-bub h1, .ad-bub h2, .ad-bub h3, .ad-bub h4 { font-family: var(--cl-serif); font-weight: 600; color: var(--cl-text); line-height: 1.3; margin: 1.2em 0 .5em; font-size: 1.08em; }
.ad-bub pre { margin: 0 0 .9em; overflow-x: auto; background: var(--cl-pre); border: 1px solid var(--cl-line); padding: 12px 14px; border-radius: 10px; font: 13px/1.5 var(--mono); }
.ad-bub pre code { background: none; padding: 0; color: var(--cl-body); font-size: 1em; }
.ad-bub table { border-collapse: collapse; display: block; overflow-x: auto; margin: 0 0 .9em; font: 14px/1.4 var(--cl-sans); }
.ad-bub th, .ad-bub td { border: 1px solid var(--cl-line2); padding: 4px 8px; text-align: left; }
.ad-acts { display: none; align-items: center; gap: 2px; margin-left: -7px; min-height: 30px; }
.ad-row[data-mu-acts] .ad-acts { display: flex; }
@media (hover: hover) { .ad-row:hover .ad-acts { display: flex; } }
.ad-acts .ad-ib { width: 30px; height: 30px; border-radius: 7px; }
.ad-acts .t { font: 12px/1 var(--cl-sans); color: var(--cl-muted); padding: 0 6px; }
.ad-thread > .mu-act { width: min(100%, 46rem); align-self: center; box-sizing: border-box; padding: 0 4px; }
.ad-from { display: inline-flex; padding: 2px 7px; border-radius: 99px; font: 600 11px/1.3 var(--cl-sans); color: var(--cl-muted); background: var(--cl-hover); }
.ad-work { display: flex; align-items: center; gap: 9px; font: 13px/1 var(--cl-sans); color: var(--cl-muted); min-height: 28px; width: min(100%, 46rem); align-self: center; }
.ad-spark { width: 22px; height: 22px; fill: var(--cl-accent); animation: adSpark 2.4s ease-in-out infinite; transform-origin: 50% 50%; }
@keyframes adSpark { 0% { transform: rotate(0) scale(.86); } 50% { transform: rotate(90deg) scale(1.06); } 100% { transform: rotate(180deg) scale(.86); } }
@media (prefers-reduced-motion: reduce) { .ad-spark { animation: none; } }
.ad-empty { margin: auto; width: min(100%, 40rem); text-align: center; color: var(--cl-muted); font: 15px/1.55 var(--cl-sans); padding: 16px; }
.ad-empty .hi { display: flex; align-items: center; justify-content: center; gap: 12px; font: 400 clamp(28px, 6vw, 40px)/1.15 var(--cl-serif); color: var(--cl-body); margin-bottom: 12px; }
.ad-empty .hi .ad-spark { width: 34px; height: 34px; animation: none; }
.ad-compwrap { flex: none; padding: 0 12px 8px; }
.ad-comp { position: relative; width: min(100%, 47rem); margin: 0 auto; display: flex; flex-direction: row; align-items: center; gap: 4px; padding: 6px 6px 6px 18px; background: var(--cl-raise); border: 1px solid var(--cl-line2); border-radius: 28px; box-shadow: 0 2px 14px rgba(0,0,0,.08); }
.ad-comp textarea { flex: 1; min-width: 0; min-height: 26px; max-height: 32vh; resize: none; padding: 8px 6px 8px 0; background: transparent; color: var(--cl-text); border: 0; outline: 0; font: 16px/1.5 var(--cl-sans); }
.ad-comp textarea::placeholder { color: var(--cl-muted); }
.ad-crow { flex: none; display: flex; align-items: center; gap: 4px; }
.ad-crow .who { display: none; }
.ad-crow .go { flex: none; width: 36px; height: 36px; border: 0; border-radius: 50%; display: grid; place-items: center; cursor: pointer; background: var(--cl-send); color: var(--cl-send-ink); }
.ad-crow .go[disabled] { opacity: .35; cursor: default; }
.ad-crow .stop { flex: none; width: 36px; height: 36px; border: 0; border-radius: 50%; display: grid; place-items: center; cursor: pointer; background: var(--cl-text); color: var(--cl-bg); }
.ad-crow .stop + .go { margin-left: 2px; }
.ad-stuck2 { flex: none; height: 30px; padding: 0 10px; border: 1px solid var(--cl-line2); border-radius: 99px; background: transparent; color: var(--cl-muted); font: 600 12px/1 var(--cl-sans); cursor: pointer; }
.ad-stuck2:hover { color: var(--cl-text); background: var(--cl-hover); }
.ad-stuck2[data-armed] { color: var(--cl-bad, #e5484d); border-color: currentColor; }
.ad-comp:has(textarea:placeholder-shown) .go { opacity: .4; }
.ad-hint { display: none; }
.ad-pbar { flex: none; display: flex; align-items: center; gap: 8px; padding: 8px 12px; min-height: 54px; border-bottom: 1px solid var(--cl-line); }
.ad-pbar .t { font: 500 15px/1.2 var(--cl-sans); color: var(--cl-text); }
.ad-pagebody { flex: 1; min-height: 0; overflow-y: auto; }
.ad-fnote { display: flex; align-items: center; gap: 8px; padding: 6px 12px; font: 13px/1.3 var(--cl-sans); color: var(--cl-muted); }
.ad-fnote span { flex: 1; min-width: 0; }
.ad-fnote a { color: var(--cl-accent); white-space: nowrap; }
.ad-frame { flex: 1; min-height: 0; width: 100%; border: 0; background: #fff; }
/* split view (Lenny 2026-10-28): the chat and one page side by side on a desk, stacked on a phone */
.ad-pbar .sp { flex: 1; }
.ad-pbtn { flex: none; display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 0 12px; border: 1px solid var(--cl-line2); border-radius: 999px; background: none; color: var(--cl-body); font: 500 13px/1 var(--cl-sans); cursor: pointer; }
.ad-pbtn:hover { background: var(--cl-hover); color: var(--cl-text); }
.ad-pbtn[aria-pressed=true] { background: var(--cl-send); color: var(--cl-send-ink); border-color: transparent; }
.ad-pbtn[hidden] { display: none; }
.ad-shell[data-split] .ad-main { flex-direction: row; }
.ad-shell[data-split] .ad-pane[data-on] { flex: 1 1 0; }
.ad-shell[data-split] .ad-pane[data-on]:not([data-p=chat]) { order: 2; border-left: 1px solid var(--cl-line); }
@media (max-width: 1099px) {
  .ad-pbtn .lbl { display: none; }
  .ad-pbtn { padding: 0 10px; }
  .ad-shell[data-split] .ad-main { flex-direction: column; }
  .ad-shell[data-split] .ad-pane[data-on]:not([data-p=chat]) { order: 0; border-left: 0; border-bottom: 1px solid var(--cl-line); }
  .ad-shell[data-split] .ad-pane[data-p=chat] { order: 3; }
}
.ad-stuck { flex: none; display: none; min-height: 32px; padding: 0 12px; border: 1px solid var(--cl-line2); border-radius: 99px; background: transparent; color: var(--cl-text); font: 500 13px/1 var(--cl-sans); cursor: pointer; }
.ad-shell[data-busy] .ad-stuck { display: inline-flex; align-items: center; }
.ad-brain { display: grid; gap: 6px; font: 12.5px/1.4 var(--cl-sans); color: var(--cl-muted); }
.ad-brain select { min-height: 36px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--cl-line2); background: var(--cl-raise); color: var(--cl-text); font: 14px/1 var(--cl-sans); }
/* a desk whose chat lives on another site (Writer's Ops Hub chat) frames it as its first page */
.ad-pane[data-p=chat] .ad-chatframe { flex: 1; min-height: 0; display: flex; flex-direction: column; }
`;
function injectCss() {
  injectChatSkin();
  injectChatLook();
  injectShellChromeCss();
  if (document.getElementById('ad-css')) return;
  const s = document.createElement('style');
  s.id = 'ad-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const wide = () => { try { return window.matchMedia(DESK_MQ).matches; } catch { return false; } };

/* ── attachments: one door for every chat (2026-11-03) ──
   Lenny: "every agent by default gets it and can accept every type of file there is." The ＋ picks any files
   (no accept filter), each streams to Workstation in base64 chunks through the bridge's upload door, into the folder
   that agent is allowed to read (bridge/lib/upload-home.js), and the sent message carries the saved paths in
   the same block a build session and CARL use, so the reply renderer shows them as chips. Pasting or dropping
   a file into the box attaches it too. */
export const ATTACH_HEAD = '[Attached files — uploaded to this machine, read them from these paths:';
export const ATTACH_NO_TEXT = 'Take a look at the attached file(s).';
const ATTACH_RE = /^\[Attached files — uploaded to this machine, read them from these paths:\n([\s\S]*?)\]\n\n?([\s\S]*)$/;
/** The message a chat sends: the paths block, then his words (or the stock line when he sent only files). */
export const attachText = (paths, text) => {
  const t = String(text == null ? '' : text).trim() || ATTACH_NO_TEXT;
  return paths && paths.length ? `${ATTACH_HEAD}\n${paths.map((p) => `- ${p}`).join('\n')}]\n\n${t}` : t;
};
/** A sent message split back: { paths, text }. paths is empty when there was no block. */
export const splitAttached = (text) => {
  const m = ATTACH_RE.exec(String(text || ''));
  if (!m) return { paths: [], text: String(text || '') };
  return { paths: m[1].split('\n').map((l) => l.replace(/^- /, '').trim()).filter(Boolean), text: m[2] };
};
const baseName = (p) => String(p).split(/[\\/]/).pop();
/** The chips a sent message shows for its files (escaped). */
export const attachChips = (paths) => (paths && paths.length
  ? `<div class="ad-sentfiles">${paths.map((p) => `<span class="ad-chip" title="${esc(p)}">📎 <span class="n">${esc(baseName(p))}</span></span>`).join('')}</div>` : '');

const attachRetry = async (type, payload, timeoutMs, tries = 3) => {
  for (let n = 1; ; n++) {
    try { return await req(type, payload, timeoutMs); } catch (e) {
      if (n >= tries || /too large|bad name|not connected|disconnected/i.test(String(e?.message))) throw e;
      await new Promise((r) => setTimeout(r, Math.min(4000, 800 * n)));
    }
  }
};
/** Streams one file to Workstation (base64 chunks under the 1 MiB socket cap). -> { path, size, home }. */
export async function uploadToChronos(file, { agent, onPct } = {}) {
  const begin = await attachRetry('upload.begin', { name: file.name, size: file.size, ...(agent ? { agent } : {}) });
  if (!begin || begin.error) throw new Error(begin?.error || 'upload refused');
  try {
    const CHUNK = 192 * 1024;
    for (let off = 0; off < file.size; off += CHUNK) {
      const bytes = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const r = await attachRetry('upload.chunk', { uploadId: begin.uploadId, offset: off, data: btoa(bin) }, 30000);
      if (r && r.error) throw new Error(r.error);
      onPct?.(Math.min(99, Math.round(((off + CHUNK) / (file.size || 1)) * 100)));
    }
    const end = await attachRetry('upload.end', { uploadId: begin.uploadId });
    if (!end || end.error) throw new Error(end?.error || 'upload did not finish');
    return { path: end.path, size: end.size, home: begin.home || 'shared' };
  } catch (e) {
    req('upload.abort', { uploadId: begin.uploadId }).catch(() => {});
    throw e;
  }
}

/* ── the draft that survives leaving the page (every chat, 2026-11-03) ──
   What he typed is saved per chat as he types and put back when the chat mounts again; it clears the moment a
   message really goes. (Build sessions and CARL keep their richer composer-draft.js ticket flow.) */
export function wireDraft(input, key, storage = localStorage) {
  const K = `ms_draft_${key}`;
  const get = () => { try { return storage.getItem(K) || ''; } catch { return ''; } };
  const saved = get();
  if (saved && !input.value) { input.value = saved; input.dispatchEvent(new Event('input', { bubbles: true })); }
  let t = null;
  const save = () => { clearTimeout(t); t = setTimeout(() => { try { if (input.value.trim()) storage.setItem(K, input.value); else storage.removeItem(K); } catch { /* private window */ } }, 150); };
  input.addEventListener('input', save);
  return {
    clear() { clearTimeout(t); try { storage.removeItem(K); } catch { /* private window */ } },
    destroy() { clearTimeout(t); input.removeEventListener('input', save); },
  };
}

/** The Create sheet every chat shares: drafts "Create an image: …" into the box; sending stays his tap. */
export function createMediaDraft(input) {
  const panel = sheet(`<h2>Create in this chat</h2><p class="sub muted">Describe what you want. The agent makes it with its own tools and shows the finished picture, chart or clip right here.</p>
    <div class="stack"><button class="btn" data-create="an image">Image</button><button class="btn" data-create="a chart">Chart</button><button class="btn" data-create="a table">Table</button><button class="btn" data-create="a video">Video</button><button class="btn" data-create="an audio clip">Audio</button></div>`);
  panel.el.querySelectorAll('[data-create]').forEach((button) => { button.onclick = () => {
    const kind = button.dataset.create;
    input.value = `Create ${kind}: ${input.value || ''}`;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    panel.close(); input.focus();
  }; });
}

/**
 * Wires a composer's ＋, its hidden file input and its chip row. Any file type, up to the bridge's cap.
 * -> { list(), ready(), busy(), paths(), take(), clear(), add(file), destroy() }
 *   take(): the finished paths, and the chips cleared (call it when the message is sent);
 *   busy(): true while a file is still uploading (the caller refuses to send until then).
 */
export function wireAttach({ root, button, fileInput, row, input, agent }) {
  const items = []; // { name, size, pct, done, failed, path, home }
  const draw = () => {
    if (!row) return;
    row.hidden = items.length === 0;
    row.innerHTML = items.map((a, i) => {
      const k = a.failed ? 'bad' : a.done ? 'ok' : 'up';
      const state = a.failed ? ' · failed' : a.done ? (a.size ? ` · ${fmtBytes(a.size)}` : '') : ` · ${a.pct || 0}%`;
      return `<button type="button" class="ad-chip" data-k="${k}" data-att="${i}" title="${a.failed ? 'Failed: tap to remove' : 'Tap to remove'}">📎 <span class="n">${esc(a.name)}</span>${esc(state)} <span class="x">✕</span></button>`;
    }).join('');
    row.querySelectorAll('[data-att]').forEach((c) => { c.onclick = () => { items.splice(+c.dataset.att, 1); draw(); }; });
  };
  const add = async (file) => {
    if (!file) return;
    const att = { name: file.name || 'file', size: file.size || 0, pct: 0, done: false, failed: false, path: null, home: null };
    items.push(att); draw();
    try {
      const end = await uploadToChronos(file, { agent, onPct: (pct) => { att.pct = pct; draw(); } });
      Object.assign(att, { path: end.path, size: end.size, home: end.home, done: true });
    } catch (e) {
      att.failed = true;
      toast(`${att.name}: ${e.message || 'upload failed'}`, 'err');
    }
    draw();
  };
  const onPick = async () => { const files = [...(fileInput.files || [])]; fileInput.value = ''; for (const f of files) await add(f); };
  const onBtn = () => fileInput.click();
  const onPaste = async (e) => {
    const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    for (const f of files) {
      const ext = (String(f.type || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      const named = f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${Date.now().toString(36)}.${ext}`, { type: f.type || 'image/png' });
      await add(named);
    }
  };
  const onDrop = async (e) => { const files = [...(e.dataTransfer?.files || [])]; if (!files.length) return; e.preventDefault(); for (const f of files) await add(f); };
  const onDrag = (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); };
  fileInput.addEventListener('change', onPick);
  button.addEventListener('click', onBtn);
  input?.addEventListener('paste', onPaste);
  root?.addEventListener('dragover', onDrag);
  root?.addEventListener('drop', onDrop);
  return {
    list: () => items.slice(),
    ready: () => items.filter((a) => a.done),
    busy: () => items.some((a) => !a.done && !a.failed),
    paths: () => items.filter((a) => a.done).map((a) => a.path),
    take() { const paths = items.filter((a) => a.done).map((a) => a.path); items.length = 0; draw(); return paths; },
    clear() { items.length = 0; draw(); },
    add,
    destroy() {
      fileInput.removeEventListener('change', onPick); button.removeEventListener('click', onBtn);
      input?.removeEventListener('paste', onPaste); root?.removeEventListener('dragover', onDrag); root?.removeEventListener('drop', onDrop);
    },
  };
}

/**
 * The whole desk: sidebar, chat page, the agent's own pages, Connections and Library.
 * cfg: { agent, name, badge, accent, still, pages, about, placeholder, sameAs, hub, newChat (default !hub),
 *        composerExtra (html before the mic), afterComposer (html), chatFrame ({url, note}: the chat lives elsewhere),
 *        ladder (html for the vendor-ladder fold body; default an empty [data-ladder] host) }
 * Returns { el, shell, thread, input, form, go, stateEl, stuckEl, faceHost, chrome, show(id), pane(), closeDrawer(),
 *           destroy() }.
 */
export function mountChatShell(el, cfg) {
  injectCss();
  const PANE_KEY = `ms_${cfg.agent}_pane`;
  const SIDE_KEY = `ms_${cfg.agent}_side`;
  const SPLIT_KEY = `ms_${cfg.agent}_split`;
  const { pages, own } = shellPages(cfg.agent, cfg.name, cfg.pages);
  let pane = pages.some((p) => p.id === lsGet(PANE_KEY)) ? lsGet(PANE_KEY) : 'chat';
  let drawer = false;
  const pageStops = {};
  const tog = `<button type="button" class="ad-ib ad-tog mu-round" aria-label="Open the sidebar" title="Sidebar">${IC.side}</button>`;
  const newChat = cfg.newChat ?? !cfg.hub;
  const chatBody = cfg.chatFrame
    ? `<div class="ad-chatframe" data-chatframe></div>`
    : `<div class="ad-thread" data-thread aria-live="polite"></div>
        <div class="ad-compwrap">
          <div data-modes-bar hidden></div>
          <div class="ad-tools" role="toolbar" aria-label="Message tools">
            <button type="button" class="ad-tool" data-create title="Create a picture, chart, table, video or audio clip">${IC.create}<span>Create</span></button>
            <button type="button" class="ad-tool" data-modes aria-pressed="false" title="Modes: put a prompt at the top of your message">${IC.modes}<span>Modes</span></button>
            <button type="button" class="ad-tool" data-quick title="Quick replies: one-tap answer chips when he asks">${IC.quick}<span>Quick</span></button>
            <button type="button" class="ad-tool" data-recall title="Search this chat">${IC.search}<span>Search</span></button>
          </div>
          <div class="ad-attach-row" data-attach-row hidden></div>
          <form class="ad-comp" data-form>
            <input type="file" multiple hidden data-files>
            <button type="button" class="ad-attach" data-attach-btn aria-label="Attach files, pictures or documents" title="Attach files, pictures or documents">${IC.plus}</button>
            <textarea rows="1" data-input placeholder="${esc(cfg.placeholder || `Message ${cfg.name}`)}"></textarea>
            <div class="ad-crow">${cfg.composerExtra || ''}<span class="who">${esc(cfg.sameAs || 'Same chat as Telegram')}</span>${micHtml('', `Speak to ${cfg.name}`)}<button type="button" class="ad-stuck2" data-stuck2 hidden title="Stuck? Stop whatever is holding him and clear it">Stuck?</button><button type="button" class="stop" data-stop hidden aria-label="Stop the reply" title="Stop">${IC.stop}</button><button type="submit" class="go" data-go aria-label="Send">${IC.up}</button></div>
          </form>
          ${cfg.afterComposer || ''}
          <div class="ad-hint">${esc(cfg.name)} answers from Workstation. At the memory line he wraps up and starts fresh from the handover.</div>
        </div>`;

  el.innerHTML = `<div class="ad-shell cs-shell" style="--ad-accent:${esc(cfg.accent || '#7c8cff')}">
    <aside class="ad-side" aria-label="${esc(cfg.name)} pages">
      <div class="ad-sidehead">
        <div class="ad-mark" aria-hidden="true"><img alt="" src="${esc(cfg.still)}"></div>
        <div class="ad-brand"><span class="ad-brandname">${esc(cfg.name)}</span>${cfg.badge ? ` <span class="ad-badge">${esc(cfg.badge)}</span>` : ''}</div>
        <button type="button" class="ad-ib" data-sidebtn aria-label="Fold the sidebar" title="Sidebar">${IC.side}</button>
      </div>
      ${newChat ? `<button type="button" class="ad-new" data-new title="Start a fresh conversation (his notes and the desk stay)"><span class="pl">${IC.plus}</span><span class="lbl">New chat</span></button>` : ''}
      <div class="ad-sstat" data-csh-status>${helmHtml()}<div class="ad-state" data-state>${cfg.chatFrame ? esc(cfg.chatFrame.note || '') : 'Loading the conversation…'}</div>
        <div class="ad-sacts" data-csh-acts>${memoryHtml()}<button type="button" class="ad-stuck" data-stuck data-csh-stuck title="Stop whatever is holding him">Stuck?</button></div>${yesHtml()}</div>
      <div class="ad-navlbl">Pages</div>
      <nav class="ad-nav" data-csh-nav>${pages.map((p) => `<button type="button" data-pane="${p.id}" title="${esc(p.label)}">${p.icon}<span class="lbl">${esc(p.label)}</span></button>`).join('')}</nav>
      <div class="ad-sidefoot">
        <details class="ad-fold"><summary>LLM vendor ladder</summary><div class="ad-brain body" data-ladder>${cfg.ladder || ''}</div></details>
        ${schemePickerHtml()}
        ${noticesHtml()}
        ${cfg.about ? `<details class="ad-fold"><summary>What ${esc(cfg.name)} can and can't do</summary><div class="body">${cfg.about}</div></details>` : ''}
      </div>
    </aside>
    <div class="ad-scrim" aria-hidden="true"></div>
    <div class="ad-main">
      <section class="ad-pane" data-p="chat" aria-label="Chat with ${esc(cfg.name)}">
        <div class="ad-head mu-fadehead">${tog}<span data-face></span></div>
        ${chatBody}
      </section>
      ${own.map((p) => `<section class="ad-pane" data-p="${p.id}" aria-label="${esc(p.label)}"><div class="ad-pbar">${tog}<div class="t">${esc(p.label)}</div><span class="sp"></span><button type="button" class="ad-pbtn" data-show hidden title="Drop what this page shows into the message box">${IC.eye}<span class="lbl">Show in chat</span></button>${cfg.chatFrame ? '' : `<button type="button" class="ad-pbtn" data-split aria-pressed="false" title="Chat and this page side by side">${IC.split}<span class="lbl">Split with chat</span></button>`}</div><div class="ad-pagebody" data-body="${p.id}"></div></section>`).join('')}
    </div>
  </div>`;

  const shell = el.querySelector('.ad-shell');
  if (cfg.parity !== false) shell.dataset.parity = '1';
  if (cfg.hub) shell.dataset.hub = '1';
  applyScheme(shell);
  wireSchemePicker(shell);
  const status = el.querySelector('[data-csh-status]');
  const acts = el.querySelector('[data-csh-acts]');
  // The shell header: helm chip above the state, the memory bar beside Stuck?, the agent's own asks under them.
  const wired = mountShellChrome({ root: shell, agent: cfg.agent, kind: 'desk', helm: status.querySelector('[data-csh-helm]'), memory: acts.querySelector('[data-csh-mem]'), yes: status.querySelector('[data-csh-yes]') });

  if (cfg.chatFrame) framePage('chat-frame', `Chat with ${cfg.name}`, IC.chat, cfg.chatFrame.url, cfg.chatFrame.note || cfg.chatFrame.url).render(el.querySelector('[data-chatframe]'));
  const thread = el.querySelector('[data-thread]');
  const input = el.querySelector('[data-input]');
  // The attach button is the shell's: cfg.attach === 'own' keeps the button and lets the desk wire it (Coach's menu).
  const attachBtn = el.querySelector('[data-attach-btn]');
  const attach = attachBtn && cfg.attach !== 'own'
    ? wireAttach({ root: el.querySelector('[data-form]'), button: attachBtn, fileInput: el.querySelector('[data-files]'), row: el.querySelector('[data-attach-row]'), input, agent: cfg.agent })
    : null;
  const draft = input ? wireDraft(input, cfg.agent) : null;
  const createEl = el.querySelector('[data-create]');
  if (createEl && input) createEl.onclick = () => createMediaDraft(input);
  // Modes, Quick and Search: the same three on every chat. Search needs the desk's own reach (cfg.recall).
  const modes = input && el.querySelector('[data-modes-bar]') ? mountModesBar(el.querySelector('[data-modes-bar]'), input, el.querySelector('[data-modes]')) : null;
  const quickEl = el.querySelector('[data-quick]');
  let onQuickChange = () => {};
  if (quickEl) quickEl.onclick = () => openQuickReplyPicker(() => onQuickChange());
  const recallEl = el.querySelector('[data-recall]');
  if (recallEl) recallEl.onclick = () => { if (cfg.recall) openRecallSheet({ title: `Search ${cfg.name}'s chat`, scopeNote: cfg.recallNote || '', search: cfg.recall }); else toast('Search is not wired on this chat yet', 'err'); };
  const leaveChat = enterChat({ root: shell, dotHosts: [...el.querySelectorAll('.ad-tog')], machineHosts: [...el.querySelectorAll('.ad-tog'), el.querySelector('[data-sidebtn]')] });

  const paintSide = () => { shell.dataset.side = wide() ? (lsGet(SIDE_KEY) === 'rail' ? 'rail' : 'open') : (drawer ? 'drawer' : 'closed'); };
  const show = (id) => {
    pane = id; lsSet(PANE_KEY, id);
    const split = !cfg.chatFrame && id !== 'chat' && lsGet(SPLIT_KEY) === '1';
    shell.toggleAttribute('data-split', split);
    el.querySelectorAll('.ad-pane').forEach((s) => s.toggleAttribute('data-on', s.dataset.p === id || (split && s.dataset.p === 'chat')));
    el.querySelectorAll('[data-split]').forEach((b) => b.setAttribute('aria-pressed', String(split)));
    el.querySelectorAll('[data-show]').forEach((b) => { b.hidden = !split; });
    el.querySelectorAll('.ad-nav button').forEach((b) => b.setAttribute('aria-current', b.dataset.pane === id ? 'page' : 'false'));
    const p = own.find((x) => x.id === id);
    if (p && !pageStops[id]) pageStops[id] = p.render(el.querySelector(`[data-body="${id}"]`)) || null;
    drawer = false; paintSide();
    if (id === 'chat' && thread) requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  };
  el.querySelectorAll('.ad-nav button').forEach((b) => { b.onclick = () => show(b.dataset.pane); });
  el.querySelectorAll('button[data-split]').forEach((b) => { b.onclick = () => { lsSet(SPLIT_KEY, lsGet(SPLIT_KEY) === '1' ? '0' : '1'); show(pane); }; });
  // "Show him this": what the page has on screen goes into the box as his own words.
  el.querySelectorAll('button[data-show]').forEach((b) => { b.onclick = () => {
    const p = own.find((x) => x.id === pane); const body = el.querySelector(`[data-body="${pane}"]`);
    if (!p || !body || !input) return;
    let seen = '';
    if (!body.querySelector('iframe')) {
      const box = body.getBoundingClientRect(); const picked = [];
      body.querySelectorAll('h1,h2,h3,h4,p,li,tr,dt,dd,[data-row],.card').forEach((n) => {
        const r = n.getBoundingClientRect();
        if (r.bottom < box.top || r.top > box.bottom || !r.height || picked.some((q) => q.contains(n))) return;
        picked.push(n);
      });
      seen = picked.map((n) => n.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ').slice(0, 1500);
    }
    const line = `[Looking at ${p.label}${p.url ? ` (${p.url})` : ''}${seen ? `: ${seen}` : ''}]\n`;
    input.value = line + input.value; input.focus(); input.dispatchEvent(new Event('input', { bubbles: true }));
  }; });
  el.querySelector('[data-sidebtn]').onclick = () => {
    if (wide()) lsSet(SIDE_KEY, lsGet(SIDE_KEY) === 'rail' ? 'open' : 'rail'); else drawer = false;
    paintSide();
  };
  el.querySelectorAll('.ad-tog').forEach((b) => { b.onclick = () => { drawer = true; paintSide(); }; });
  el.querySelector('.ad-scrim').onclick = () => { drawer = false; paintSide(); };
  const closeDrawer = () => { if (!wide()) { drawer = false; paintSide(); } };
  const onKey = (e) => { if (e.key === 'Escape' && drawer) { drawer = false; paintSide(); } };
  const mq = window.matchMedia(DESK_MQ);
  const onMq = () => paintSide();
  document.addEventListener('keydown', onKey);
  mq.addEventListener('change', onMq);
  paintSide();

  let offNotices = () => {};
  return {
    el, shell, thread, input, pages, own,
    form: el.querySelector('[data-form]'), go: el.querySelector('[data-go]'), stateEl: el.querySelector('[data-state]'),
    stuckEl: el.querySelector('[data-stuck]'), faceHost: el.querySelector('[data-face]'), ladderHost: el.querySelector('[data-ladder]'),
    newEl: el.querySelector('[data-new]'), chrome: wired, show, pane: () => pane, closeDrawer,
    attach, attachBtn, attachInput: el.querySelector('[data-files]'), attachRow: el.querySelector('[data-attach-row]'),
    draft, stopEl: el.querySelector('[data-stop]'), stuck2El: el.querySelector('[data-stuck2]'), createEl, modes,
    /** The desk repaints its chips when the Quick setting changes. */
    onQuickChange(fn) { onQuickChange = fn; },
    /** Show Stop and the composer's Stuck? while a reply is running. */
    setBusy(on) { const s = el.querySelector('[data-stop]'); const k = el.querySelector('[data-stuck2]'); if (s) s.hidden = !on; if (k) { k.hidden = !on; if (!on) delete k.dataset.armed; } },
    /** chat-look's notices rows need the thread's reveal; the desk wires them once it has one. */
    wireNotices(reveal) { offNotices = wireNotices(shell, reveal, closeDrawer); },
    destroy() {
      document.removeEventListener('keydown', onKey);
      mq.removeEventListener('change', onMq);
      leaveChat(); offNotices(); wired.destroy(); attach?.destroy(); draft?.destroy(); modes?.destroy();
      Object.values(pageStops).forEach((s) => { try { if (typeof s === 'function') s(); } catch { /* a page that throws on cleanup must not block the next view */ } });
    },
  };
}
