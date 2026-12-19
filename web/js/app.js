// Mothership PWA — core: state, hub connection, router, shared UI.
import * as sessions from './views/sessions.js?v=332';
import { allThemes, THEME_IDS, themeById, bubblesOf, sessionThemeCss, applyAppTheme, followedThemeId } from './chat-themes.js?v=3';
import * as files from './views/files.js';
import * as fleet from './views/fleet.js';
import * as gateDashboard from './views/gate-dashboard.js?v=2';
import * as gateRegistry from './views/gate-registry.js?v=2';
import * as gateCredits from './views/gate-credits.js?v=1';
import * as gateModels from './views/gate-models.js?v=1';
import * as machine from './views/machine.js?v=5';
import * as operator from './views/operator.js?v=313';
import * as talk from './views/talk.js?v=331';
import * as fieldagent from './views/fieldagent.js?v=36';
import * as carlDesk from './carl-desk.js?v=321';
import * as history from './views/history.js';
import * as settings from './views/settings.js?v=126';
import * as harvest from './views/harvest.js?v=125';
import * as ingest from './views/ingest.js?v=8';
import * as us3Ingest from './views/work-ingest.js?v=1';
import * as library from './views/library.js';
import * as more from './views/more.js?v=19';
import * as agentStack from './views/agent-stack.js?v=7';
import * as allAgents from './views/all-agents.js?v=8';
import * as scheduleView from './views/schedule.js?v=1';
import * as agents from './views/agents.js?v=20';
import * as contentAgent from './views/contentAgent.js?v=13';
import * as chief from './views/chief.js?v=13';
import * as usage from './views/usage.js?v=4';
import * as costs from './views/costs.js?v=2';
import * as adminSessions from './views/admin-sessions.js?v=1';
import * as Inventory from './views/Inventory.js?v=17';
import * as keeper from './views/keeper.js?v=22';
import * as ops from './views/ops.js?v=20';
import * as dealAgent from './views/dealAgent.js?v=7';
import * as jc from './views/jc.js?v=7';
import * as podcast from './views/podcast.js';
import * as triage from './views/triage.js';
import * as templates from './views/templates.js';
import * as morning from './views/morning.js?v=109';
import * as brief from './views/brief.js?v=12';
import * as dotmap from './views/dotmap.js';
import * as carl from './views/carl.js?v=9';
import * as aloud from './views/aloud.js?v=10';
import * as missionControl from './views/mission-control.js?v=11';
import * as coach from './views/coach.js?v=19';
import * as ladderControl from './views/ladder-control.js?v=4';
import './aloud-mini.js?v=8';
import { mountSuperCarlInbox } from './supercarl-inbox.js?v=311';
import { RATES as VOICE_RATES, voiceRate, setVoiceRate } from './voice-rate.js?v=1';
import { connectSuperCarlInbox, deviceLabel, submitYes } from './supercarl-events.js?v=305';
import { isDecisionNotification, ordinaryNotifications } from './decision-notifications.js?v=1';
import { liftDecisions, placeDecisions, wireInlineDecisions, paintInlineDecisions } from './supercarl-inline.js?v=306';
import { mountGatewayCards } from './gateway-cards.js?v=3';
import { withGoogleTap } from './google-tap.js?v=1';

/* ─────────── state ─────────── */
export const S = {
  token: localStorage.getItem('ms_token') || '', // optional; hub runs open unless a token is set
  machine: localStorage.getItem('ms_machine') || '',
  machines: [],
  online: false,          // selected machine's bridge online
  wsReady: false,
  wsReconnecting: false,
  info: null,             // machine info from snapshot
  stats: null,
  sessions: [],
  busy: new Set(),
  notifications: [],
  unread: 0,
  get defaultModel() { return localStorage.getItem('ms_model') || ''; },
};

/* Sessions the user just deleted/archived. Incoming snapshots must not put
   the card back while Workstation is still killing the runner (that was the
   "I pressed Delete and stared at the empty page" bug). Drop the hold once
   the server list agrees it's gone, or after GONE_HOLD_MS if delete failed. */
const GONE_HOLD_MS = 45000;
const goneSessions = new Map(); // key -> { sess, at }

/* ─────────── chat bubble themes (Settings → Chat look + per-session) ─────────── */
// Purely cosmetic — bg/border/text/glow for .msg.user / .msg.ai bubbles.
// Global default in localStorage; optional per-session override (ms_chat_theme_by_session).
// Applied via CSS variables on :root (default) or a scoped element (.chat / .pro-panel).
const THEME_KEY = 'ms_chat_theme';
const THEME_CUSTOM_KEY = 'ms_chat_theme_custom';
const THEME_BY_SESSION_KEY = 'ms_chat_theme_by_session';
const CHROME_KEY = 'ms_chat_chrome';

const THEME_DEFAULTS = {
  userBg: 'rgba(91, 157, 255, 0.14)',
  userBorder: 'rgba(91, 157, 255, 0.35)',
  userText: '#e8edf5',
  userGlow: 'none',
  aiBg: '#131a26',
  aiBorder: 'rgba(255, 255, 255, 0.07)',
  aiText: '#e8edf5',
  aiGlow: 'none',
};

/** Hex → soft outer glow using the border color. */
function glowFrom(border, strength = 0.45) {
  if (!border || border === 'none' || border === 'transparent') return 'none';
  // hex #rgb / #rrggbb
  let hex = String(border).trim();
  if (hex.startsWith('#')) {
    let h = hex.slice(1);
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (h.length === 6) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      if ([r, g, b].every((n) => !Number.isNaN(n))) {
        return `0 0 14px rgba(${r},${g},${b},${strength}), 0 0 2px rgba(${r},${g},${b},0.35)`;
      }
    }
  }
  // rgba / named — wrap as-is with opacity via layered shadow
  return `0 0 14px ${border}, 0 0 2px ${border}`;
}

// 2026-10-22: the shared themes (chat-themes.js — Muse first, then the rest of
// the list every chat sidebar offers) come before the older bubble packs, which
// stay as they were. A shared theme dresses the whole chat (page vars via
// sessionThemeCss); a bubble pack colours only the bubbles on the dark page.
// (his own custom themes, chat-themes.js customThemes, ride the same list and
// re-enter it on every save / rename / delete — see the mu-themes-changed listener below)
const sharedChatThemes = () => allThemes().map((t) => {
  const b = bubblesOf(t);
  if (t.id === 'muse') b.desc = 'Light page · tan you · grey AI — like Muse';
  return b;
});
const SHARED_CHAT_THEMES = sharedChatThemes();
export const CHAT_THEMES = [
  ...SHARED_CHAT_THEMES,
  {
    id: 'classic',
    name: 'Classic',
    emoji: '🟦',
    desc: 'Current look — blue you, navy AI',
    ...THEME_DEFAULTS,
  },
  {
    id: 'forest-navy',
    name: 'Forest & Navy',
    emoji: '🌲',
    desc: 'You forest green + neon edge · AI navy',
    userBg: '#0c2418',
    userBorder: '#39ff88',
    userText: '#e8fff2',
    userGlow: glowFrom('#39ff88', 0.4),
    aiBg: '#0f1729',
    aiBorder: 'rgba(91, 157, 255, 0.4)',
    aiText: '#e8edf5',
    aiGlow: 'none',
  },
  {
    id: 'neon-forest',
    name: 'Neon Forest',
    emoji: '💚',
    desc: 'AI dark forest + neon glow · you navy',
    userBg: '#0f1729',
    userBorder: 'rgba(91, 157, 255, 0.45)',
    userText: '#e8edf5',
    userGlow: 'none',
    aiBg: '#0a1f14',
    aiBorder: '#3dffa0',
    aiText: '#e8fff4',
    aiGlow: glowFrom('#3dffa0', 0.5),
  },
  {
    id: 'cyber-pulse',
    name: 'Cyber Pulse',
    emoji: '⚡',
    desc: 'Magenta you · cyan AI with electric edge',
    userBg: '#1a0f24',
    userBorder: '#d46bff',
    userText: '#f8e8ff',
    userGlow: glowFrom('#d46bff', 0.4),
    aiBg: '#061820',
    aiBorder: '#00f0ff',
    aiText: '#e0fbff',
    aiGlow: glowFrom('#00f0ff', 0.45),
  },
  {
    id: 'ember-signal',
    name: 'Ember Signal',
    emoji: '🔥',
    desc: 'Amber you · deep crimson AI',
    userBg: '#24180a',
    userBorder: '#ffb454',
    userText: '#fff4e8',
    userGlow: glowFrom('#ffb454', 0.35),
    aiBg: '#1a0c12',
    aiBorder: '#ff5d7a',
    aiText: '#ffe8ec',
    aiGlow: glowFrom('#ff5d7a', 0.35),
  },
  {
    id: 'claude-desk',
    name: 'Claude desk',
    emoji: '💬',
    desc: 'Center column · little bubbles — like claude.ai',
    userBg: '#2b3548',
    userBorder: '#3d4a61',
    userText: '#f4f6fa',
    userGlow: 'none',
    aiBg: '#141a24',
    aiBorder: '#2a3344',
    aiText: '#e8edf5',
    aiGlow: 'none',
  },
  {
    id: 'ink-slate',
    name: 'Ink Slate',
    emoji: '🪨',
    desc: 'Same family both sides — no green/blue clash',
    userBg: '#1c2433',
    userBorder: '#4a5a73',
    userText: '#eef2f8',
    userGlow: 'none',
    aiBg: '#121820',
    aiBorder: '#2c3648',
    aiText: '#d7deea',
    aiGlow: 'none',
  },
  {
    // No bubble boxes — only type color. Feels larger because text isn't boxed.
    id: 'bare-ink',
    name: 'Bare Ink',
    emoji: '✏️',
    desc: 'No containers — just colored text (you blue · AI mint)',
    userBg: 'transparent',
    userBorder: 'transparent',
    userText: '#8ec5ff',
    userGlow: 'none',
    aiBg: 'transparent',
    aiBorder: 'transparent',
    aiText: '#b6f5d0',
    aiGlow: 'none',
  },
];

/* ── Chat text size (Aa −/+) — global, all sessions on this device ── */
const CHAT_FONT_KEY = 'ms_chat_font_scale';
export const CHAT_FONT_SCALES = [0.9, 1, 1.1, 1.25, 1.4, 1.6];
const CHAT_FONT_DEFAULT = 1;

export function getChatFontScale() {
  const n = Number(localStorage.getItem(CHAT_FONT_KEY));
  if (CHAT_FONT_SCALES.includes(n)) return n;
  // tolerate slight float noise from older saves
  if (Number.isFinite(n) && n >= 0.85 && n <= 1.75) {
    return CHAT_FONT_SCALES.reduce((best, s) =>
      Math.abs(s - n) < Math.abs(best - n) ? s : best, CHAT_FONT_DEFAULT);
  }
  return CHAT_FONT_DEFAULT;
}

export function setChatFontScale(scale) {
  const next = CHAT_FONT_SCALES.includes(scale)
    ? scale
    : CHAT_FONT_SCALES.reduce((best, s) =>
      Math.abs(s - scale) < Math.abs(best - scale) ? s : best, CHAT_FONT_DEFAULT);
  localStorage.setItem(CHAT_FONT_KEY, String(next));
  applyChatFontScale(next);
  return next;
}

/** Bump/step chat type size. dir = -1 smaller, +1 larger. Returns new scale. */
export function stepChatFontScale(dir) {
  const cur = getChatFontScale();
  const i = CHAT_FONT_SCALES.indexOf(cur);
  const idx = i < 0 ? CHAT_FONT_SCALES.indexOf(CHAT_FONT_DEFAULT) : i;
  const next = CHAT_FONT_SCALES[Math.max(0, Math.min(CHAT_FONT_SCALES.length - 1, idx + (dir < 0 ? -1 : 1)))];
  return setChatFontScale(next);
}

/** Paint --chat-font-scale onto a chat root (or :root fallback). */
export function applyChatFontScale(scale, target) {
  const s = scale ?? getChatFontScale();
  const el = target || document.documentElement;
  el.style.setProperty('--chat-font-scale', String(s));
  return s;
}

const CUSTOM_FALLBACK = {
  userBg: '#2b3548',
  userBorder: '#3d4a61',
  userText: '#f4f6fa',
  aiBg: '#141a24',
  aiBorder: '#2a3344',
  aiText: '#e8edf5',
};

export const CHAT_FONTS = [
  { id: 'inter', label: 'Inter', css: "'Inter', system-ui, sans-serif" },
  { id: 'outfit', label: 'Outfit', css: "'Outfit', sans-serif" },
  { id: 'georgia', label: 'Georgia', css: "Georgia, 'Times New Roman', serif" },
  { id: 'mono', label: 'Mono', css: "ui-monospace, 'Cascadia Code', Consolas, monospace" },
];
const CHROME_DEFAULTS = {
  userFont: 'inter',
  aiFont: 'inter',
  userText: '',
  aiText: '',
  borders: true,
  align: 'center',
  bubbles: true,
};
const isHexColor = (v) => /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(String(v || '').trim());
const fontCss = (id) => (CHAT_FONTS.find((f) => f.id === id) || CHAT_FONTS[0]).css;

export function getChatChrome() {
  try {
    const raw = localStorage.getItem(CHROME_KEY);
    if (!raw) return { ...CHROME_DEFAULTS };
    const o = JSON.parse(raw);
    const fontOk = (id) => CHAT_FONTS.some((f) => f.id === id);
    return {
      userFont: fontOk(o.userFont) ? o.userFont : CHROME_DEFAULTS.userFont,
      aiFont: fontOk(o.aiFont) ? o.aiFont : CHROME_DEFAULTS.aiFont,
      userText: isHexColor(o.userText) ? o.userText : '',
      aiText: isHexColor(o.aiText) ? o.aiText : '',
      borders: o.borders !== false,
      align: o.align === 'left' ? 'left' : 'center',
      bubbles: o.bubbles !== false,
    };
  } catch {
    return { ...CHROME_DEFAULTS };
  }
}

export function paintChatChrome(target) {
  const c = getChatChrome();
  const el = target || document.documentElement;
  el.dataset.chatAlign = c.align;
  el.dataset.chatBubbles = c.bubbles ? '1' : '0';
  el.dataset.chatBorders = c.borders ? '1' : '0';
  el.style.setProperty('--bubble-user-font', fontCss(c.userFont));
  el.style.setProperty('--bubble-ai-font', fontCss(c.aiFont));
  return c;
}

export function setChatChrome(partial) {
  const next = { ...getChatChrome(), ...partial };
  localStorage.setItem(CHROME_KEY, JSON.stringify(next));
  paintChatChrome(document.documentElement);
  return next;
}

export function chromeControlsHtml() {
  const c = getChatChrome();
  const theme = getChatThemeColors();
  const fontOpts = (key) => CHAT_FONTS.map((f) =>
    `<option value="${esc(f.id)}"${c[key] === f.id ? ' selected' : ''}>${esc(f.label)}</option>`).join('');
  const on = (cond) => cond ? ' on' : '';
  const userInk = c.userText || theme.userText || '#f4f6fa';
  const aiInk = c.aiText || theme.aiText || '#e8edf5';
  return `
    <div class="chat-chrome">
      <p class="theme-sheet-note">Font and color of <strong>your</strong> messages vs <strong>replies</strong>. Borders on or off. Left or a center column of little bubbles — like Claude.</p>
      <div class="chrome-pair">
        <div class="chrome-side">
          <label>Your font</label>
          <select class="voice-tier-sel" data-chrome="userFont">${fontOpts('userFont')}</select>
          <label class="chrome-ink-lbl">Your text</label>
          <input type="color" data-chrome="userText" value="${esc(userInk)}">
        </div>
        <div class="chrome-side">
          <label>Reply font</label>
          <select class="voice-tier-sel" data-chrome="aiFont">${fontOpts('aiFont')}</select>
          <label class="chrome-ink-lbl">Reply text</label>
          <input type="color" data-chrome="aiText" value="${esc(aiInk)}">
        </div>
      </div>
      <div class="chrome-segs">
        <div class="chrome-seg" role="group" aria-label="Alignment">
          <button type="button" class="chrome-seg-btn${on(c.align === 'left')}" data-chrome-k="align" data-chrome-v="left">Left</button>
          <button type="button" class="chrome-seg-btn${on(c.align === 'center')}" data-chrome-k="align" data-chrome-v="center">Center</button>
        </div>
        <div class="chrome-seg" role="group" aria-label="Borders">
          <button type="button" class="chrome-seg-btn${on(c.borders)}" data-chrome-k="borders" data-chrome-v="1">Borders</button>
          <button type="button" class="chrome-seg-btn${on(!c.borders)}" data-chrome-k="borders" data-chrome-v="0">No border</button>
        </div>
        <div class="chrome-seg" role="group" aria-label="Shape">
          <button type="button" class="chrome-seg-btn${on(c.bubbles)}" data-chrome-k="bubbles" data-chrome-v="1">Bubbles</button>
          <button type="button" class="chrome-seg-btn${on(!c.bubbles)}" data-chrome-k="bubbles" data-chrome-v="0">Boxes</button>
        </div>
      </div>
    </div>`;
}

export function bindChromeControls(root, { onChange } = {}) {
  if (!root) return;
  root.querySelectorAll('[data-chrome]').forEach((sel) => {
    sel.onchange = () => {
      setChatChrome({ [sel.dataset.chrome]: sel.value });
      applyChatTheme();
      onChange?.();
    };
    if (sel.type === 'color') {
      sel.oninput = sel.onchange;
    }
  });
  root.querySelectorAll('[data-chrome-k]').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.chromeK;
      let v = btn.dataset.chromeV;
      if (k === 'borders' || k === 'bubbles') v = v === '1';
      const next = setChatChrome({ [k]: v });
      root.querySelectorAll(`[data-chrome-k="${k}"]`).forEach((b) => {
        const on = (k === 'align')
          ? b.dataset.chromeV === next.align
          : b.dataset.chromeV === (next[k] ? '1' : '0');
        b.classList.toggle('on', on);
      });
      onChange?.();
    };
  });
}

function readCustomTheme() {
  try {
    const raw = localStorage.getItem(THEME_CUSTOM_KEY);
    if (!raw) return { ...CUSTOM_FALLBACK };
    const o = JSON.parse(raw);
    return {
      userBg: o.userBg || CUSTOM_FALLBACK.userBg,
      userBorder: o.userBorder || CUSTOM_FALLBACK.userBorder,
      userText: o.userText || CUSTOM_FALLBACK.userText,
      aiBg: o.aiBg || CUSTOM_FALLBACK.aiBg,
      aiBorder: o.aiBorder || CUSTOM_FALLBACK.aiBorder,
      aiText: o.aiText || CUSTOM_FALLBACK.aiText,
    };
  } catch {
    return { ...CUSTOM_FALLBACK };
  }
}

// Default for new installs: Claude desk (center column, no green/blue clash).
// Anyone who already saved a pick keeps it.
const THEME_DEFAULT_ID = 'muse';
// 2026-10-22: Muse is the look of every chat. A device still on the old default
// (claude-desk / classic) moves once; a theme picked on purpose since stays.
try {
  if (!localStorage.getItem('ms_chat_theme_muse_v1')) {
    const cur = localStorage.getItem(THEME_KEY);
    if (!cur || cur === 'claude-desk' || cur === 'classic') localStorage.setItem(THEME_KEY, 'muse');
    localStorage.setItem('ms_chat_theme_muse_v1', '1');
  }
} catch { /* private window */ }

export function getChatThemeId() {
  const f = followedThemeId();   // chats follow the app theme (Settings → App theme) unless he turned that off
  if (f && CHAT_THEMES.some((t) => t.id === f)) return f;
  const id = localStorage.getItem(THEME_KEY) || THEME_DEFAULT_ID;
  if (id === 'custom') return 'custom';
  if (CHAT_THEMES.some((t) => t.id === id)) return id;
  return THEME_DEFAULT_ID;
}

export function getChatThemeColors(id = getChatThemeId()) {
  if (id === 'custom') {
    const c = readCustomTheme();
    return {
      id: 'custom',
      name: 'Custom',
      emoji: '🎨',
      desc: 'Your picks',
      userBg: c.userBg,
      userBorder: c.userBorder,
      userText: c.userText,
      userGlow: glowFrom(c.userBorder, 0.4),
      aiBg: c.aiBg,
      aiBorder: c.aiBorder,
      aiText: c.aiText,
      aiGlow: glowFrom(c.aiBorder, 0.45),
    };
  }
  return CHAT_THEMES.find((t) => t.id === id) || CHAT_THEMES[0];
}

/** Resolve theme colors object (with glows). */
function resolveThemeColors(id, colorsOverride) {
  if (colorsOverride) {
    return {
      ...colorsOverride,
      userGlow: colorsOverride.userGlow ?? glowFrom(colorsOverride.userBorder, 0.4),
      aiGlow: colorsOverride.aiGlow ?? glowFrom(colorsOverride.aiBorder, 0.45),
    };
  }
  return getChatThemeColors(id);
}

/** Paint bubble CSS vars onto an element (or :root). */
export function paintThemeVars(target, id, colorsOverride) {
  const themeId = id || getChatThemeId();
  const t = resolveThemeColors(themeId, colorsOverride);
  const el = target || document.documentElement;
  el.style.setProperty('--bubble-user-bg', t.userBg);
  el.style.setProperty('--bubble-user-border', t.userBorder);
  const chrome = getChatChrome();
  el.style.setProperty('--bubble-user-text', chrome.userText || t.userText);
  el.style.setProperty('--bubble-user-glow', t.userGlow || 'none');
  el.style.setProperty('--bubble-ai-bg', t.aiBg);
  el.style.setProperty('--bubble-ai-border', t.aiBorder);
  el.style.setProperty('--bubble-ai-text', chrome.aiText || t.aiText);
  el.style.setProperty('--bubble-ai-glow', t.aiGlow || 'none');
  el.dataset.chatTheme = themeId;
  // A shared theme dresses the whole chat (app.css reads .chat[data-mu-page]); a light one inks small type darker.
  if (THEME_IDS.has(themeId)) { el.dataset.muPage = ''; if (themeById(themeId).light) el.dataset.muLight = ''; else delete el.dataset.muLight; }
  else { delete el.dataset.muPage; delete el.dataset.muLight; }
  if (el === document.documentElement || el === document.body) paintChatChrome(el);
  return t;
}

/** The shared themes' page vars for session chats, once per page (before the first chat paints). */
function injectSessionThemeCss() {
  if (document.getElementById('mu-session-themes')) return;
  const st = document.createElement('style');
  st.id = 'mu-session-themes';
  st.textContent = sessionThemeCss();
  document.head.appendChild(st);
}
/** Fresh page vars after the theme list changed (a custom theme saved or deleted). */
export function refreshSessionThemeCss() {
  const st = document.getElementById('mu-session-themes');
  if (st) st.textContent = sessionThemeCss();
  else injectSessionThemeCss();
}

/** Apply CSS variables globally. Optional `colors` override for live custom preview. */
export function applyChatTheme(id, colorsOverride) {
  return paintThemeVars(document.documentElement, id || getChatThemeId(), colorsOverride);
}

export function setChatTheme(id) {
  const next = id === 'custom' || CHAT_THEMES.some((t) => t.id === id) ? id : THEME_DEFAULT_ID;
  localStorage.setItem(THEME_KEY, next);
  return applyChatTheme(next);
}

export function setCustomChatColors(partial) {
  const cur = readCustomTheme();
  const next = { ...cur, ...partial };
  localStorage.setItem(THEME_CUSTOM_KEY, JSON.stringify(next));
  localStorage.setItem(THEME_KEY, 'custom');
  return applyChatTheme('custom');
}

export function getCustomChatColors() {
  return readCustomTheme();
}

/* ── per-session theme (overrides global default for that chat only) ── */
function readSessionThemeMap() {
  try {
    const raw = localStorage.getItem(THEME_BY_SESSION_KEY);
    if (!raw) return {};
    const o = JSON.parse(raw);
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

function writeSessionThemeMap(map) {
  localStorage.setItem(THEME_BY_SESSION_KEY, JSON.stringify(map));
}

function isValidThemeId(id) {
  return id === 'custom' || CHAT_THEMES.some((t) => t.id === id);
}

/** Theme id for a session — per-chat pick, else global default. */
export function getSessionThemeId(sessionKey) {
  if (!sessionKey) return getChatThemeId();
  const map = readSessionThemeMap();
  const id = map[sessionKey];
  if (id && isValidThemeId(id)) return id;
  return getChatThemeId();
}

/** True when this session has an explicit theme override (not just inheriting default). */
export function hasSessionThemeOverride(sessionKey) {
  if (!sessionKey) return false;
  const map = readSessionThemeMap();
  return !!(map[sessionKey] && isValidThemeId(map[sessionKey]));
}

/**
 * Set theme for one session. Pass null/'' to clear override (back to global default).
 * Optionally paints a scoped element (.chat / .pro-panel) so multi-panel desks stay independent.
 */
export function setSessionTheme(sessionKey, id, scopeEl) {
  if (!sessionKey) return applyChatTheme();
  const map = readSessionThemeMap();
  if (!id) {
    delete map[sessionKey];
    writeSessionThemeMap(map);
    const fallback = getChatThemeId();
    if (scopeEl) paintThemeVars(scopeEl, fallback);
    else applyChatTheme(fallback);
    return getChatThemeColors(fallback);
  }
  const next = isValidThemeId(id) ? id : THEME_DEFAULT_ID;
  map[sessionKey] = next;
  writeSessionThemeMap(map);
  if (scopeEl) return paintThemeVars(scopeEl, next);
  return applyChatTheme(next);
}

/** Apply this session's theme onto a scoped container (preferred for chat + pro panels). */
export function applySessionTheme(sessionKey, scopeEl) {
  const id = getSessionThemeId(sessionKey);
  if (scopeEl) return paintThemeVars(scopeEl, id);
  return applyChatTheme(id);
}

/** Mini 2×2 swatch button HTML for title/pro banner.
 *  Optional `label` adds a text under/beside the swatches (chat toolbar). */
export function themeChipHtml(themeId, { mini = false, id = '', title = 'Chat colors', label = '' } = {}) {
  const t = getChatThemeColors(themeId || getChatThemeId());
  const cls = [
    'theme-chip',
    mini ? 'mini' : '',
    label ? 'has-label chat-tool' : '',
  ].filter(Boolean).join(' ');
  const idAttr = id ? ` id="${esc(id)}"` : '';
  const lbl = label
    ? `<span class="chat-tool-lbl">${esc(label)}</span>`
    : '';
  return `<button type="button" class="${cls}"${idAttr} title="${esc(title)}" aria-label="${esc(title)}">
    <span class="theme-chip-swatches" aria-hidden="true">
      <i style="background:${esc(t.userBg)};border:1px solid ${esc(t.userBorder)}"></i>
      <i style="background:${esc(t.aiBorder)}"></i>
      <i style="background:${esc(t.userBorder)}"></i>
      <i style="background:${esc(t.aiBg)};border:1px solid ${esc(t.aiBorder)}"></i>
    </span>
    ${lbl}
  </button>`;
}

/**
 * Open bottom sheet to pick a theme for one session.
 * onPick(themeId) fires after save (themeId may be null if reset to default).
 */
export function openChatThemePicker(sessionKey, { scopeEl, onPick, sessionName } = {}) {
  const active = getSessionThemeId(sessionKey);
  const hasOverride = hasSessionThemeOverride(sessionKey);
  const cards = [
    { id: 'custom', name: 'Custom', emoji: '🎨', desc: 'Your fonts, colors, borders, layout', ...getChatThemeColors('custom') },
    ...CHAT_THEMES.map((t) => ({ ...t })),
  ];
  const s = sheet(`
    <div class="chat-theme-sheet">
      <h2>Chat look${sessionName ? ` · ${esc(sessionName)}` : ''}</h2>
      ${chromeControlsHtml()}
      <p class="theme-sheet-note">Color pack for <strong>this chat only</strong>. Fonts / borders / alignment apply to every session. Default pack lives in Settings → Chat look.</p>
      <div class="theme-grid" id="chatThemeGrid">
        ${cards.map((t) => `
          <button type="button" class="theme-card${active === t.id ? ' on' : ''}" data-theme="${esc(t.id)}" aria-pressed="${active === t.id}">
            <div class="theme-name"><span>${t.emoji || ''} ${esc(t.name)}</span>${active === t.id ? '<span class="chip mini green">on</span>' : ''}</div>
            <div class="theme-desc">${esc(t.desc || '')}</div>
            <div class="theme-preview${t.id === 'bare-ink' ? ' bare' : ''}" aria-hidden="true">
              <div class="tp-user" style="background:${esc(t.userBg)};border-color:${esc(t.userBorder)};color:${esc(t.userText)};box-shadow:${esc(t.userGlow || 'none')}">You</div>
              <div class="tp-ai" style="background:${esc(t.aiBg)};border-color:${esc(t.aiBorder)};color:${esc(t.aiText)};box-shadow:${esc(t.aiGlow || 'none')}">AI reply</div>
            </div>
          </button>`).join('')}
      </div>
      <div class="actions" style="margin-top:14px">
        <button class="btn ghost" id="ctCustom">🎨 Custom colours…</button>
        ${hasOverride ? '<button class="btn ghost" id="ctReset">Use default</button>' : ''}
        <button class="btn ghost" id="ctClose">Close</button>
      </div>
    </div>`);
  s.el.querySelector('#ctClose').onclick = s.close;
  // His own colours (theme-editor.js): a save puts the new theme on this chat; it is in every theme list from then on.
  s.el.querySelector('#ctCustom').onclick = () => {
    const cur = getSessionThemeId(sessionKey);
    import('./theme-editor.js?v=2').then((m) => m.openThemeEditor({
      themeId: /^cu-/.test(cur) ? cur : null,
      onApply: (id) => { setSessionTheme(sessionKey, id, scopeEl); toast(`${themeById(id)?.label || 'Custom'} on this chat`, 'ok'); onPick?.(id); },
      onDeleted: () => { if (scopeEl) paintThemeVars(scopeEl, getSessionThemeId(sessionKey)); },
    })).catch(() => toast('The colour editor could not load', 'err'));
  };
  bindChromeControls(s.el, {
    onChange: () => {
      if (scopeEl) paintThemeVars(scopeEl, getSessionThemeId(sessionKey));
    },
  });
  s.el.querySelector('#ctReset')?.addEventListener('click', () => {
    setSessionTheme(sessionKey, null, scopeEl);
    s.close();
    toast('Using default theme', 'ok');
    onPick?.(null);
  });
  s.el.querySelectorAll('.theme-card').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.theme;
      setSessionTheme(sessionKey, id, scopeEl);
      s.close();
      const name = id === 'custom' ? 'Custom' : (CHAT_THEMES.find((x) => x.id === id)?.name || id);
      toast(`${name} on this chat`, 'ok');
      onPick?.(id);
    };
  });
  return s;
}

// Paint the app theme (chat-themes.js) and the saved chat theme before the first paint of any view
try { applyAppTheme(); } catch { /* early */ }
try { injectSessionThemeCss(); applyChatTheme(); paintChatChrome(); } catch { /* SSR / early */ }
document.addEventListener('mu-app-theme', () => { try { applyChatTheme(); } catch { /* early */ } });
// A custom theme saved, renamed or deleted (chat-themes.js): the list, the page vars, and any chat left on a deleted one.
document.addEventListener('mu-themes-changed', (e) => {
  const legacy = CHAT_THEMES.filter((t) => !t.shared);
  CHAT_THEMES.splice(0, CHAT_THEMES.length, ...sharedChatThemes(), ...legacy);
  refreshSessionThemeCss();
  if (e.detail?.kind !== 'delete') return;
  const id = e.detail.id;
  try { if (localStorage.getItem(THEME_KEY) === id) localStorage.setItem(THEME_KEY, THEME_DEFAULT_ID); } catch { /* private window */ }
  const map = readSessionThemeMap();
  let changed = false;
  Object.keys(map).forEach((k) => { if (map[k] === id) { delete map[k]; changed = true; } });
  if (changed) writeSessionThemeMap(map);
  document.querySelectorAll(`.chat[data-chat-theme="${id}"]`).forEach((el) => paintThemeVars(el, getChatThemeId()));
  applyChatTheme();
});

export const fmtBytes = (n) => {
  if (!n && n !== 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
};
export const fmtAgo = (ts) => {
  if (!ts) return '—';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return `${s | 0}s ago`;
  if (s < 3600) return `${(s / 60) | 0}m ago`;
  if (s < 86400) return `${(s / 3600) | 0}h ago`;
  return new Date(ts).toLocaleDateString();
};
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BLOCKED_TAGS = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'LINK', 'META', 'BASE']);

/** Split trailing punctuation that often sticks to autolinked URLs. */
function splitUrlTrail(raw) {
  let url = String(raw || '');
  let trail = '';
  // Keep balanced trailing ) if the URL opened with (
  while (url.length > 1) {
    const last = url.slice(-1);
    if (!/[.,;:!?]+$/.test(last) && last !== ')') break;
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes <= opens) break;
    }
    trail = last + trail;
    url = url.slice(0, -1);
  }
  return { url, trail };
}

function isHttpUrl(href) {
  return /^https?:\/\//i.test(href || '') || /^\/\//.test(href || '');
}

/** Stamp http(s) anchors for mobile: color class + open in new window. */
function polishAnchor(a) {
  if (!a || a.tagName !== 'A') return;
  const href = a.getAttribute('href') || '';
  if (!href || /^\s*javascript:/i.test(href)) {
    a.removeAttribute('href');
    return;
  }
  // In-app hash / mail / tel keep default SPA or system behavior
  if (href.startsWith('#') || href.startsWith('/#') || href.startsWith('mailto:') || href.startsWith('tel:') || a.hasAttribute('download')) {
    return;
  }
  if (!isHttpUrl(href)) return;
  a.classList.add('chat-link');
  a.setAttribute('target', '_blank');
  a.setAttribute('rel', 'noopener noreferrer');
}

/** Promote pure-URL inline code to a real link (agents often wrap URLs in backticks). */
function promoteUrlCode(root) {
  for (const code of [...root.querySelectorAll('code')]) {
    if (code.closest('pre') || code.closest('a')) continue;
    const raw = (code.textContent || '').trim();
    if (!/^https?:\/\/\S+$/i.test(raw) && !/^www\.\S+$/i.test(raw)) continue;
    let href = raw;
    if (/^www\./i.test(href)) href = 'https://' + href;
    const { url, trail } = splitUrlTrail(href);
    if (!isHttpUrl(url) && !/^https?:\/\//i.test(url)) continue;
    const a = document.createElement('a');
    a.href = url;
    a.textContent = url;
    a.className = 'chat-link';
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    const parent = code.parentNode;
    if (!parent) continue;
    parent.replaceChild(a, code);
    if (trail) parent.insertBefore(document.createTextNode(trail), a.nextSibling);
  }
}

/** Autolink bare http(s) URLs still sitting in text nodes (outside a/code/pre). */
function autolinkTextNodes(root) {
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !/https?:\/\//i.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest('a, code, pre, script, style')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const { url, trail } = splitUrlTrail(m[0]);
      if (!/^https?:\/\//i.test(url)) {
        frag.appendChild(document.createTextNode(m[0]));
      } else {
        const a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        a.className = 'chat-link';
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        frag.appendChild(a);
        if (trail) frag.appendChild(document.createTextNode(trail));
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
}

function polishChatHtml(root) {
  promoteUrlCode(root);
  autolinkTextNodes(root);
  for (const a of root.querySelectorAll('a[href]')) polishAnchor(a);
}

function sanitizeHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walk = (node) => {
    for (const el of [...node.querySelectorAll('*')]) {
      if (BLOCKED_TAGS.has(el.tagName)) { el.remove(); continue; }
      for (const attr of [...el.attributes]) {
        const n = attr.name.toLowerCase();
        if (n.startsWith('on') || ((n === 'href' || n === 'src') && /^\s*javascript:/i.test(attr.value))) el.removeAttribute(attr.name);
      }
    }
  };
  walk(tpl.content);
  polishChatHtml(tpl.content);
  return tpl.innerHTML;
}

/** Escape plain text and turn bare http(s) URLs into colored new-window links. */
export const linkifyEsc = (text) => {
  const s = String(text ?? '');
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(last, m.index));
    const { url, trail } = splitUrlTrail(m[0]);
    if (/^https?:\/\//i.test(url)) {
      out += `<a class="chat-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>${esc(trail)}`;
    } else {
      out += esc(m[0]);
    }
    last = m.index + m[0].length;
  }
  out += esc(s.slice(last));
  return out;
};

// A reply's ```supercarl-decision block is drawn as a button card, not code.
export const md = (text, source = null) => {
  const { text: t, cards } = liftDecisions(text, source);
  let html;
  try { html = sanitizeHtml(window.marked.parse(String(t ?? ''), { breaks: true, mangle: false, headerIds: false })); }
  catch { html = `<p>${linkifyEsc(t)}</p>`; }
  return cards.length ? placeDecisions(html, cards) : html;
};

/* ─────────── REST api ─────────── */
export async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (S.token) headers.Authorization = `Bearer ${S.token}`;
  const res = await fetch(path, { ...opts, headers });
  if (res.status === 401) throw new Error('unauthorized');
  return res.json();
}

// Trade the Bearer token for an HttpOnly session cookie so <img>/<video>/WebSocket
// (which can't send an Authorization header) authenticate without a token in the URL.
// No-op-safe in open mode; must complete before connectWs() / the files view.
export async function ensureSession() {
  try {
    await fetch('/api/auth/session', {
      method: 'POST',
      headers: S.token ? { Authorization: `Bearer ${S.token}` } : {},
    });
  } catch { /* offline; WS/media retry once connectivity returns */ }
}

export function isBriefApp() {
  try { return new URLSearchParams(location.search).get('app') === 'brief'; } catch { return false; }
}

/** Today's Morning Brief from the hub (any device). Null if none published yet. */
export async function hubDigest() {
  try {
    const d = await api('/api/brief/today');
    if (d?.projects?.length) return d;
  } catch { /* unauthorized / offline */ }
  return null;
}

/* ─────────── hub websocket ─────────── */
let ws = null;
let wsBackoff = 1000;
let reqId = 0;
const pending = new Map();   // id -> {resolve, reject, timer}
// Liveness (ms-v166, fresh-eyes #3): a zombie socket after phone sleep kept
// wsReady true and every RPC dead-waited 40 s × 8 = 345 s of blank screen.
// The phone now pings the hub every HB_EVERY ms; HB_DEAD ms without ANY frame
// means the socket is dead → close, reject every pending RPC, reconnect.
const HB_EVERY = 10000;
const HB_DEAD = 30000;
let lastFrameAt = 0;
let hbTimer = null;
let reconnectTimer = null;

function rejectPending(reason) {
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    try { p.reject(new Error(reason)); } catch {}
  }
  pending.clear();
}
function stopHeartbeat() { if (hbTimer) { clearInterval(hbTimer); hbTimer = null; } }
function startHeartbeat() {
  stopHeartbeat();
  lastFrameAt = Date.now();
  hbTimer = setInterval(() => {
    if (!ws || ws.readyState !== 1) return;
    const quiet = Date.now() - lastFrameAt;
    if (quiet > HB_DEAD) {
      console.warn(`[ws] no frame for ${Math.round(quiet / 1000)}s — reconnecting`);
      forceReconnect('liveness');
      return;
    }
    try { ws.send(JSON.stringify({ type: 'client.ping', t: Date.now(), ...presenceOf() })); } catch {}
  }, HB_EVERY);
}
// SuperCARL (2026-10-15): the hub skips a phone push while an app window is on
// screen and focused (its in-app card is the notice), so it is told at once.
function appOnScreen() { return document.visibilityState === 'visible' && document.hasFocus(); }
// 2026-10-16: also which chat is on screen (even unfocused, e.g. the desktop
// beside the phone), so a notice from the chat he is looking at is never pushed.
function presenceOf() {
  return { visible: appOnScreen(), shown: document.visibilityState === 'visible', view: `/${location.hash || ''}`.slice(0, 300) };
}
function sendPresence() {
  if (!ws || ws.readyState !== 1) return;
  try { ws.send(JSON.stringify({ type: 'client.presence', ...presenceOf() })); } catch {}
}
for (const ev of ['visibilitychange', 'focus', 'blur', 'pagehide', 'hashchange']) window.addEventListener(ev, () => setTimeout(sendPresence, 0));
function dropSocket(reason) {
  const old = ws;
  ws = null;
  stopHeartbeat();
  if (old) { try { old.onclose = null; old.onmessage = null; old.onopen = null; old.close(); } catch {} }
  rejectPending(reason);
}
function forceReconnect(why) {
  clearTimeout(reconnectTimer); reconnectTimer = null;
  S.wsReady = false; S.wsReconnecting = true; updateConnDot();
  dropSocket(`disconnected (${why})`);
  connectWs();
}
// type -> Set<fn>. Hoisted function, NOT a const: views circularly import app.js
// and evaluate first, so a top-level on() in a view hits a const's temporal dead
// zone and blanks the whole app (ms-v82 shipped exactly that).
function handlerMap() { return (handlerMap._m ||= new Map()); }

export function on(type, fn) {
  const handlers = handlerMap();
  if (!handlers.has(type)) handlers.set(type, new Set());
  handlers.get(type).add(fn);
  return () => handlers.get(type).delete(fn);
}
function emit(type, msg) {
  (handlerMap().get(type) || []).forEach((fn) => { try { fn(msg); } catch (e) { console.error(e); } });
}

export function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

export function req(type, payload = {}, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error('not connected'));
    const id = `r${++reqId}`;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    // type/id spread LAST — a payload field literally named `type` or `id`
    // (queue.cancel/sched.delete both did this with `id`) would otherwise
    // silently overwrite the correlation id, and the reply can never match
    // its pending promise: not an error, just a hang until timeoutMs expires.
    ws.send(JSON.stringify({ ...payload, type, id }));
  });
}

export function connectWs() {
  if (!S.machine) return;
  clearTimeout(reconnectTimer); reconnectTimer = null;
  // Replacing a socket rejects its pending RPCs — a reply can never arrive on
  // the old one, and a silent 25–40 s timeout is what the blank reopen was.
  if (ws) dropSocket('disconnected (replaced)');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // No token in the URL — the WS handshake carries the HttpOnly ms_sess cookie.
  const sock = new WebSocket(`${proto}://${location.host}/api/machine/${S.machine}/ws`);
  ws = sock;

  sock.onopen = () => {
    if (sock !== ws) return;
    wsBackoff = 1000;
    S.wsReady = true;
    S.wsReconnecting = false;
    startHeartbeat();
    // knownVersion: skip re-sending the (already small) session list on a
    // trivial reconnect when nothing changed server-side. info/stats/busy
    // still arrive fresh every time.
    send({ type: 'client.hello', knownVersion: S.sessionsVersion ?? null });
    updateConnDot();
  };

  sock.onmessage = (e) => {
    if (sock !== ws) return;
    lastFrameAt = Date.now();
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'pong') return;
    if (msg.type === 'res' && msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg);
      return;
    }
    switch (msg.type) {
      case 'hub.hello': S.online = msg.online; updateConnDot(); break;
      case 'machine.online': S.online = true; updateConnDot(); toast(`${S.machine} online`, 'ok'); send({ type: 'client.hello', knownVersion: S.sessionsVersion ?? null }); break;
      case 'machine.offline': S.online = false; updateConnDot(); break;
      case 'snapshot':
        S.info = msg.info; S.stats = msg.stats;
        // unchanged: server confirmed nothing changed since our knownVersion —
        // keep the session list we already have instead of re-applying it.
        if (!msg.unchanged) applySessionList(msg.sessions);
        if (msg.v != null) S.sessionsVersion = msg.v;
        S.busy = new Set((msg.busy || []).filter((k) => !goneSessions.has(k)));
        S.online = true; updateConnDot(); updateSessionsBadge();
        break;
      case 'sessions':
        applySessionList(msg.sessions);
        if (msg.v != null) S.sessionsVersion = msg.v;
        if (msg.busy) S.busy = new Set((msg.busy || []).filter((k) => !goneSessions.has(k)));
        updateSessionsBadge();
        break;
      case 'stats': S.stats = msg.stats; break;
      case 'notification':
        // The Session inbox owns decision requests and clears them from every
        // device when the bridge marks them answered, expired or dismissed.
        // Counting them in this separate bell leaves a stale red dot.
        if (isDecisionNotification(msg)) break;
        S.notifications.unshift(msg); S.unread++; updateBell();
        // A plain "finished" notice the bridge demoted (push:false) and a
        // decision (the Session inbox pops it up) do not also get a toast.
        if (msg.push !== false && !(msg.sc && msg.sc.kind === 'decision')) toast(`${msg.title}`, 'ok');
        break;
    }
    emit(msg.type, msg);
  };

  sock.onclose = () => {
    if (sock !== ws) return;
    S.wsReady = false; S.wsReconnecting = true;
    stopHeartbeat();
    rejectPending('disconnected (closed)');
    updateConnDot();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connectWs(); }, wsBackoff);
    wsBackoff = Math.min(wsBackoff * 2, 15000);
  };
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  // Phone wake-up: reset backoff and force a resync so the UI never shows stale
  // running/idle state after the tab was frozen mid-reconnect or missed events.
  wsBackoff = 1000;
  // The onclose backoff timer must not race this handler into a second socket.
  clearTimeout(reconnectTimer); reconnectTimer = null;
  if (!ws || ws.readyState > 1) connectWs();
  else if (ws.readyState === 1 && Date.now() - lastFrameAt > HB_DEAD) forceReconnect('wake');
  else if (ws.readyState === 1) send({ type: 'client.hello', knownVersion: S.sessionsVersion ?? null });
  // readyState 0 (connecting): let it finish.
});

/* ─────────── text-to-speech ───────────
   Two engines (pick in chat or Settings → Speak voices):
   1) phone  — browser SpeechSynthesis (Google / Siri), free, works offline.
   2) kokoro — AgentHub Workstation plant on the machine (127.0.0.1:8787 via bridge).
               The cast of five — Marcus, Lily, June, Charles, Scott. Read-only client — never
               starts/stops/modifies AgentHub. Needs bridge online + plant up.

   Per-tier phone voiceURI prefs in localStorage; kokoro uses ms_kokoro_voice.
   Android Chrome gotchas (phone engine):
   1. cancel() then speak() same tick → voice assignment ignored.
   2. Network voices in getVoices() often map to the same local engine.
   3. Must set utterance.lang to match the chosen voice.lang.
   4. Re-resolve voice from fresh getVoices() right before speak.
   5. Match by voiceURI OR name+lang (URI strings can drift after reload). */
let activeSpeakBtn = null;
let activeAudio = null; // HTMLAudioElement for kokoro mp3
let speakToken = 0; // invalidate delayed speak after cancel/stop
const SPEAK_ICONS = {
  glance: '🔈', walk: '🔊', full: '📖', opinion: '🎧', opinionGlance: '🔉', default: '🔊',
};
/** Five spoken outcomes — each can pick its own engine + voice. */
export const SPEAK_TIERS = [
  {
    id: 'glance',
    label: 'Summary',
    sub: '🔈 Short recap under the helm reply',
    icon: '🔈',
    sample: 'Done. Three files updated, tests green. Next: ship to dev when you are ready.',
  },
  {
    id: 'walk',
    label: 'Long summary',
    sub: '🔊 Walk brief under the helm reply',
    icon: '🔊',
    sample: 'Here is the decision brief. The helm finished the refactor on the auth path. You still need to recycle the bridge when idle, then hard-refresh the phone to hear model packs. Open items: install retest, and length feedback on this walk voice.',
  },
  {
    id: 'full',
    label: 'Full reply',
    sub: '📖 Word-for-word helm reply — the whole message aloud',
    icon: '📖',
    sample: 'Here is the full reply, word for word. The helm finished the auth refactor, recycled the bridge when idle, and left the five Workstation boxes exclusive. Dog Care came back as a loose chip. Next is a hard refresh so every session shows the new full-read button.',
  },
  {
    id: 'opinionGlance',
    label: '2nd opinion summary',
    sub: '🔉 Short recap of the second-brain note',
    icon: '🔉',
    sample: 'Second brain in short: solid ship. Verify live bridge version before trusting the dual pack.',
  },
  {
    id: 'opinion',
    label: '2nd opinion full',
    sub: '🎧 Full second-brain opinion text',
    icon: '🎧',
    sample: 'Second brain. Solid ship, but verify the live bridge version before you trust the dual pack. Do not force a recycle mid-run. Check the free fallback chain stays on GPT, XAI, Anti-Gravity, OpenCode.',
  },
];
/** AgentHub product voices (Workstation Kokoro) — ids match serve_tts.py VOICE_MAP.
 *  Fallback catalog when the plant is offline; live list comes from tts.voices. */
export const KOKORO_VOICES = [
  { id: 'marcus', label: 'Marcus', desc: 'Steady American male · the default', sample: 'Marcus here. Summary voices run on Workstation Kokoro — free on the box.' },
  { id: 'lily', label: 'Lily', desc: 'Soft British female', sample: 'Lily speaking. This is the walk brief voice from the Workstation plant.' },
  { id: 'june', label: 'June', desc: 'American female · warm and unhurried', sample: 'June here. Warm and unhurried — the one that reads like a friend.' },
  { id: 'charles', label: 'Charles', desc: 'British male · measured, for a long read', sample: 'Charles speaking. Measured British, built for a long read.' },
  { id: 'scott', label: 'Scott', desc: 'American male · bright, news pace', sample: 'Scott here. Bright American, news pace — good for a quick brief.' },
];
const KOKORO_ID_RE = /^[a-z][a-z0-9_]{0,39}$/i;
const KOKORO_DESC = {
  marcus: 'Steady American male · the default',
  lily: 'Soft British female',
  june: 'American female · warm and unhurried',
  charles: 'British male · measured, for a long read',
  scott: 'American male · bright, news pace',
};
/** Sample line for a product voice id. */
export function kokoroSample(id) {
  const known = KOKORO_VOICES.find((x) => x.id === id);
  if (known) return known.sample;
  const label = String(id || 'voice').replace(/_/g, ' ');
  return `${label} speaking. Workstation Kokoro plant, same as AgentHub — free on the box.`;
}
/**
 * Merge hardcoded product voices with a live plant catalog (tts.voices / health).
 * Never invents Gemini/Leo samples — plant is Kokoro-only, read-only.
 */
export function mergeKokoroCatalog(plant) {
  const byId = new Map(KOKORO_VOICES.map((v) => [v.id, { ...v }]));
  const push = (raw, tier) => {
    if (!raw) return;
    const id = String(raw.id || raw || '').trim().toLowerCase();
    if (!KOKORO_ID_RE.test(id)) return;
    // Skip raw kokoro ids when product alias exists (am_michael → marcus etc.)
    if (/^(am_|bf_|af_|bm_)/.test(id) && [...byId.keys()].some((k) => !/^(am_|bf_|af_|bm_)/.test(k))) {
      // still allow if no product entry maps to it later — keep raw only if alone
    }
    const label = String(raw.label || id).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const prev = byId.get(id);
    byId.set(id, {
      id,
      label: prev?.label || label,
      desc: prev?.desc || KOKORO_DESC[id] || (tier === 'lean' ? 'Lean · on Workstation' : tier === 'optional' ? 'Optional · on Workstation' : 'On Workstation plant'),
      sample: prev?.sample || kokoroSample(id),
      tier: tier || prev?.tier || 'product',
    });
  };
  const lean = plant?.voices?.lean || plant?.lean || [];
  const optional = plant?.voices?.optional || plant?.optional || [];
  const healthVoices = plant?.health?.voices || plant?.voices_list || [];
  (Array.isArray(lean) ? lean : []).forEach((x) => push(x, 'lean'));
  (Array.isArray(optional) ? optional : []).forEach((x) => push(x, 'optional'));
  // health.voices is often a flat string[] of product + raw ids
  (Array.isArray(healthVoices) ? healthVoices : []).forEach((x) => {
    const id = String(x?.id || x || '').toLowerCase();
    if (/^(am_|bf_|af_|bm_)/.test(id)) return; // product aliases preferred
    push(x, byId.has(id) ? byId.get(id).tier : 'plant');
  });
  // Prefer product order: the cast of five, then anything else
  const order = ['marcus', 'lily', 'june', 'charles', 'scott'];
  const rest = [...byId.keys()].filter((k) => !order.includes(k)).sort();
  return [...order.filter((k) => byId.has(k)), ...rest].map((k) => byId.get(k));
}
// Prefer distinct English voices when the OS exposes several (Google TTS / Siri).
// Bias Auto toward localService — remote catalog entries often sound identical on Android.
const VOICE_PROFILES = {
  glance: {
    prefer: [/google uk english female/i, /samantha/i, /zira/i, /female/i, /natural|neural/i, /google (us|uk)/i],
    avoid: [/male/i],
    rate: 1.08, pitch: 1.05,
  },
  walk: {
    prefer: [/google uk english male/i, /google us english/i, /david/i, /mark/i, /daniel/i, /male/i, /natural|neural/i],
    avoid: [/female/i],
    rate: 0.98, pitch: 0.95,
  },
  full: {
    prefer: [/google us english/i, /david/i, /mark/i, /daniel/i, /alex/i, /natural|neural/i, /google (us|uk)/i],
    avoid: [],
    rate: 0.96, pitch: 1.0,
  },
  opinionGlance: {
    prefer: [/google australia/i, /karen/i, /moira/i, /tessa/i, /fiona/i, /natural|neural/i, /google (us|uk)/i],
    avoid: [],
    rate: 1.06, pitch: 1.06,
  },
  opinion: {
    prefer: [/google australia/i, /karen/i, /moira/i, /tessa/i, /fiona/i, /natural|neural/i, /google (us|uk)/i],
    avoid: [],
    rate: 1.02, pitch: 1.08,
  },
  default: {
    prefer: [/natural|neural/i, /google (us|uk)/i],
    avoid: [],
    rate: 1.0, pitch: 1.0,
  },
};
const voicePrefKey = (tier) => `ms_voice:${tier}`;
const kokoroPrefKey = (tier) => `ms_kokoro_voice:${tier}`;
const enginePrefKey = (tier) => `ms_speak_engine:${tier}`;
/** Saved phone voiceURI for a tier, or '' for auto. */
export function getVoicePref(tier) {
  try { return localStorage.getItem(voicePrefKey(tier)) || ''; } catch { return ''; }
}
/** Persist phone voiceURI for a tier. Empty / 'auto' clears → heuristic fallback. */
export function setVoicePref(tier, voiceURI) {
  try {
    if (!voiceURI || voiceURI === 'auto') localStorage.removeItem(voicePrefKey(tier));
    else localStorage.setItem(voicePrefKey(tier), voiceURI);
  } catch {}
}
/**
 * KOKORO ONLY (Lenny, 2026-08-18): phone / OS speechSynthesis voices are gone
 * as an option everywhere — he never used them and didn't want to see them.
 * These four are kept as exported no-op-ish shims rather than deleted, because
 * a dozen call sites across sessions.js / settings.js import them; ripping the
 * symbols out would be a much larger, riskier edit than making them constant.
 * Any stored 'phone' preference from before is ignored, not migrated.
 */
export function getSpeakEngine() { return 'kokoro'; }
export function setSpeakEngine() { /* kokoro-only; nothing to set */ }
export function getSpeakEngineFor() { return 'kokoro'; }
export function setSpeakEngineFor() { /* kokoro-only; nothing to set */ }
/** Default Kokoro product voice id (marcus|lily|june|charles|scott|plant id). */
export function getKokoroVoice() {
  try {
    const v = (localStorage.getItem('ms_kokoro_voice') || 'marcus').trim().toLowerCase();
    return KOKORO_ID_RE.test(v) ? v : 'marcus';
  } catch { return 'marcus'; }
}
export function setKokoroVoice(id) {
  try {
    const v = String(id || '').trim().toLowerCase();
    if (KOKORO_ID_RE.test(v)) localStorage.setItem('ms_kokoro_voice', v);
  } catch {}
}
/** Kokoro voice for one tier — falls back to global default. */
export function getKokoroVoiceFor(tier) {
  try {
    if (tier) {
      const v = (localStorage.getItem(kokoroPrefKey(tier)) || '').trim().toLowerCase();
      if (KOKORO_ID_RE.test(v)) return v;
    }
  } catch {}
  return getKokoroVoice();
}
export function setKokoroVoiceFor(tier, id) {
  try {
    if (!tier) return;
    const v = String(id || '').trim().toLowerCase();
    if (!v || v === 'default' || v === 'auto') localStorage.removeItem(kokoroPrefKey(tier));
    else if (KOKORO_ID_RE.test(v)) localStorage.setItem(kokoroPrefKey(tier), v);
  } catch {}
}
/**
 * Give every speak button its own engine + Kokoro voice key.
 * Unset slots copy the Settings default once, then stay independent —
 * changing Summary must never rewrite Long / Full / 2nd short / 2nd full via
 * the shared ms_speak_engine / ms_kokoro_voice fallbacks.
 */
export function ensureSpeakTierPrefs() {
  try {
    const defEng = getSpeakEngine();
    const defK = getKokoroVoice();
    for (const t of SPEAK_TIERS) {
      const e = localStorage.getItem(enginePrefKey(t.id));
      if (e !== 'kokoro' && e !== 'phone') {
        localStorage.setItem(enginePrefKey(t.id), defEng);
      }
      const kv = (localStorage.getItem(kokoroPrefKey(t.id)) || '').trim().toLowerCase();
      if (!KOKORO_ID_RE.test(kv)) {
        localStorage.setItem(kokoroPrefKey(t.id), defK);
      }
    }
  } catch {}
}
/**
 * Quick-reply chips: 'off' | 'inline' | 'sticky'.
 * Default OFF — sticky dock used to eat the composer; even inline chips only help
 * on true decision turns and some people find them in the way. Opt-in via Settings
 * or the in-chat 🎙 sheet.
 *
 * One-shot: anyone still on sticky from the old default is moved to off (ms_qr_v2).
 */
export function getQuickReplyMode() {
  try {
    if (!localStorage.getItem('ms_qr_v2')) {
      localStorage.setItem('ms_qr_v2', '1');
      const prev = localStorage.getItem('ms_quick_reply');
      if (prev === 'sticky' || prev == null || prev === '') {
        localStorage.setItem('ms_quick_reply', 'off');
      }
    }
    const m = localStorage.getItem('ms_quick_reply');
    if (m == null || m === '') return 'off';
    return (m === 'off' || m === 'sticky' || m === 'inline') ? m : 'off';
  } catch { return 'off'; }
}
export function setQuickReplyMode(mode) {
  try {
    if (mode === 'off' || mode === 'sticky' || mode === 'inline') localStorage.setItem('ms_quick_reply', mode);
  } catch {}
}
/** Strip any painted decision chips from the open chat (mode change / never-show). */
export function clearQuickReplySurfaces(root = document) {
  try {
    root.querySelectorAll?.('.decision-chips')?.forEach((c) => c.remove());
    const sticky = root.querySelector?.('#decisionSticky') || document.getElementById('decisionSticky');
    if (sticky) {
      sticky.hidden = true;
      sticky.innerHTML = '';
      sticky._opts = null;
    }
    document.querySelectorAll('.has-sticky-decision').forEach((n) => n.classList.remove('has-sticky-decision'));
  } catch {}
}
export function speakEngineLabel(tier) {
  const eng = tier ? getSpeakEngineFor(tier) : getSpeakEngine();
  if (eng === 'kokoro') {
    const id = tier ? getKokoroVoiceFor(tier) : getKokoroVoice();
    const k = KOKORO_VOICES.find((x) => x.id === id);
    const label = k?.label || id.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return `🎙 ${label}`;
  }
  return '📱 Phone';
}
/** One-line label of what a tier will use right now (for pickers). */
export function speakTierSummary(tier, phoneVoices) {
  const eng = getSpeakEngineFor(tier);
  if (eng === 'kokoro') {
    const id = getKokoroVoiceFor(tier);
    const k = KOKORO_VOICES.find((x) => x.id === id);
    return `Kokoro · ${k?.label || id}`;
  }
  const pref = getVoicePref(tier);
  const resolved = resolveVoice(tier, phoneVoices);
  if (pref && resolved) return `Phone · ${resolved.name}`;
  if (resolved) return `Phone · Auto (${resolved.name})`;
  return 'Phone · Auto';
}
/** All voices the phone/browser exposes (async-safe via voiceschanged). */
export function listSpeechVoices() {
  try { return window.speechSynthesis?.getVoices?.() || []; } catch { return []; }
}
/** Find a voice by URI, then name+lang, then name (Android URI drift). */
export function findVoice(uriOrName, vs) {
  const voices = vs || listSpeechVoices();
  if (!uriOrName || !voices.length) return null;
  const key = String(uriOrName);
  return voices.find((v) => v.voiceURI === key)
    || voices.find((v) => v.name === key)
    || voices.find((v) => `${v.name} · ${v.lang}` === key)
    || voices.find((v) => v.voiceURI?.endsWith(key) || key.endsWith(v.voiceURI))
    || null;
}
const pickVoiceHeuristic = (vs, profile) => {
  const all = vs || [];
  // Prefer real on-device voices — Chrome lists ~100 network locales that ignore .voice
  const local = all.filter((v) => v.localService);
  const base = local.length ? local : all;
  const en = base.filter((v) => /^en/i.test(v.lang));
  const pool = en.length ? en : base;
  if (!pool.length) return null;
  const avoided = profile.avoid?.length
    ? pool.filter((v) => !profile.avoid.some((re) => re.test(v.name)))
    : pool;
  const candidates = avoided.length ? avoided : pool;
  for (const re of profile.prefer || []) {
    const hit = candidates.find((v) => re.test(v.name));
    if (hit) return hit;
  }
  return candidates.find((v) => v.lang === 'en-US' || v.lang === 'en_US') || candidates[0] || null;
};
/**
 * Resolve the SpeechSynthesisVoice for a tier (manual pick → heuristic).
 * @param {string} tier
 * @param {SpeechSynthesisVoice[]} [vs]
 * @param {{ forceAuto?: boolean }} [opts] forceAuto skips saved pref (for Auto label).
 */
export function resolveVoice(tier, vs, opts = {}) {
  const voices = vs || listSpeechVoices();
  if (!opts.forceAuto) {
    const uri = getVoicePref(tier);
    if (uri) {
      const hit = findVoice(uri, voices);
      if (hit) return hit;
    }
  }
  const profile = VOICE_PROFILES[tier] || VOICE_PROFILES.default;
  return pickVoiceHeuristic(voices, profile);
}
const resetSpeakBtn = () => {
  if (activeSpeakBtn) {
    activeSpeakBtn.classList.remove('speaking');
    const voice = activeSpeakBtn.dataset.voice || 'default';
    activeSpeakBtn.textContent = activeSpeakBtn.dataset.icon || SPEAK_ICONS[voice] || SPEAK_ICONS.default;
    activeSpeakBtn = null;
  }
};
// One reused <audio> so iOS/Android keep the user-gesture unlock after the
// tts.speak round-trip. A new Audio() per chunk silently fails play() on
// phones because the tap is long gone by then.
let sharedAudio = null;
let sharedAudioUrl = null;
const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
function getSpeakAudio() {
  if (!sharedAudio) {
    sharedAudio = new Audio();
    sharedAudio.preload = 'auto';
    sharedAudio.playsInline = true;
    try { sharedAudio.setAttribute('playsinline', ''); } catch {}
  }
  return sharedAudio;
}
/** Set rate + keep voice pitch natural (don't let 2× turn CARL into a chipmunk). */
function applySpeakRate(audio, rate) {
  try {
    audio.playbackRate = rate;
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
  } catch {}
}
/** Call from a tap handler BEFORE awaiting TTS — unlocks later chunk play(). */
export function unlockSpeakAudio() {
  const a = getSpeakAudio();
  if (a._msUnlocked) return a;
  try {
    a.src = SILENT_WAV;
    const p = a.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        try { a.pause(); a.currentTime = 0; } catch {}
        a._msUnlocked = true;
      }).catch(() => { a._msUnlocked = true; });
    } else {
      a._msUnlocked = true;
    }
  } catch { a._msUnlocked = true; }
  return a;
}
const stopActiveAudio = () => {
  if (!activeAudio) return;
  try { activeAudio.pause(); } catch {}
  if (sharedAudioUrl) {
    try { URL.revokeObjectURL(sharedAudioUrl); } catch {}
    sharedAudioUrl = null;
  }
  // Do not wipe src — iOS drops the gesture unlock if the element goes empty.
  activeAudio = null;
};
/* ── playback transport (play/pause · back 15s · speed) ──
   Kokoro playback is a SEQUENCE of mp3 chunks, not one file, so transport has
   to act on "whatever chunk is playing right now" and the rate has to be
   re-applied to each new chunk or speed would silently reset at every chunk
   boundary. Rate persists per-device; a rewind that runs off the front of the
   current chunk clamps to its start rather than trying to resurrect a chunk
   whose object URL has already been revoked. */
// 2026-10-23: ONE device-wide speed (voice-rate.js), shared with the orb, Read
// it to me, the notice strip's player and the Aloud engine — the same key as
// before (ms_speak_rate), now written to the Aloud prefs as well.
export const SPEAK_RATES = VOICE_RATES;
export function getSpeakRate() { return voiceRate(); }
export function setSpeakRate(r) {
  const rate = setVoiceRate(r);
  if (activeAudio) applySpeakRate(activeAudio, rate);
  emitSpeakState();
  return rate;
}
export function cycleSpeakRate() {
  const i = SPEAK_RATES.indexOf(getSpeakRate());
  return setSpeakRate(SPEAK_RATES[(i + 1) % SPEAK_RATES.length]);
}
/** Compact phone-tappable speed picker — jump straight to a rate instead of cycling. */
let speedPopover = null;
function closeSpeedPopover() {
  if (!speedPopover) return;
  speedPopover.remove(); speedPopover = null;
  document.removeEventListener('click', onDocClickCloseSpeed, true);
}
function onDocClickCloseSpeed(e) {
  if (speedPopover && !speedPopover.contains(e.target) && !e.target.closest('.tr-rate')) closeSpeedPopover();
}
export function openSpeedPicker(btn) {
  if (speedPopover) return closeSpeedPopover();
  const cur = getSpeakRate();
  const pop = document.createElement('div');
  pop.className = 'speed-popover';
  pop.innerHTML = SPEAK_RATES.map((r) => `<button type="button" data-rate="${r}" class="${r === cur ? 'active' : ''}">${r}×</button>`).join('');
  document.body.appendChild(pop);
  const rect = btn.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8));
  const top = Math.min(rect.bottom + 6, window.innerHeight - pop.offsetHeight - 8);
  pop.style.left = `${left}px`; pop.style.top = `${top}px`;
  pop.querySelectorAll('button').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); const r = setSpeakRate(parseFloat(b.dataset.rate)); toast(`Speed ${r}×`, ''); closeSpeedPopover(); };
  });
  speedPopover = pop;
  setTimeout(() => document.addEventListener('click', onDocClickCloseSpeed, true), 0);
}
/** true = something is loaded (playing OR paused). */
export function isSpeakLoaded() { return !!activeAudio; }
export function isSpeakPaused() { return !!activeAudio && activeAudio.paused; }
export function toggleSpeakPause() {
  if (!activeAudio) return false;
  try {
    if (activeAudio.paused) activeAudio.play().catch(() => {});
    else activeAudio.pause();
  } catch {}
  emitSpeakState();
  return !!activeAudio && !activeAudio.paused;
}
export function seekSpeak(deltaSec) {
  if (!activeAudio) return;
  try {
    const next = (activeAudio.currentTime || 0) + Number(deltaSec || 0);
    activeAudio.currentTime = Math.max(0, Math.min(next, activeAudio.duration || next));
  } catch {}
  emitSpeakState();
}
const speakStateSubs = new Set();
/** Subscribe to transport changes; returns an unsubscribe fn. */
export function onSpeakState(fn) {
  speakStateSubs.add(fn);
  return () => speakStateSubs.delete(fn);
}
export function emitSpeakState() {
  const st = { loaded: isSpeakLoaded(), paused: isSpeakPaused(), rate: getSpeakRate() };
  speakStateSubs.forEach((fn) => { try { fn(st); } catch {} });
}
function b64ToBlob(b64, mime) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || 'audio/mpeg' });
}
/**
 * Speak via Workstation Kokoro plant (bridge → 127.0.0.1:8787). Read-only.
 */
async function speakKokoro(text, btn, opts = {}) {
  const raw = String(text || '').trim();
  if (!raw) return;
  const tier = opts.voice || btn?.dataset?.voice || '';
  const voice = opts.kokoroVoice || (tier ? getKokoroVoiceFor(tier) : getKokoroVoice());
  if (btn) {
    activeSpeakBtn = btn;
    if (!btn.dataset.icon) btn.dataset.icon = btn.textContent || SPEAK_ICONS[opts.voice || 'default'] || SPEAK_ICONS.default;
    btn.classList.add('speaking');
    btn.textContent = '⏹';
  }
  const myToken = speakToken;
  // Full helm / full 2nd-brain can exceed the bridge's 2200-char tts.speak cap.
  // Short tiers stay on a single call (same as before). Long tiers chunk.
  const longForm = tier === 'full' || tier === 'opinion' || raw.length > 2200;
  const pieces = longForm ? splitSpeakChunks(raw, 1800) : [raw.slice(0, 2200)];
  const playOne = (b64, mime) => new Promise((resolve, reject) => {
    const blob = b64ToBlob(b64, mime || 'audio/mpeg');
    const url = URL.createObjectURL(blob);
    const audio = getSpeakAudio();
    try { audio.pause(); } catch {}
    if (sharedAudioUrl) {
      try { URL.revokeObjectURL(sharedAudioUrl); } catch {}
      sharedAudioUrl = null;
    }
    sharedAudioUrl = url;
    audio.src = url;
    activeAudio = audio;
    // Re-apply the saved speed to EVERY chunk — otherwise playback silently
    // snaps back to 1x at each chunk boundary mid-read.
    applySpeakRate(audio, getSpeakRate());
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (sharedAudioUrl === url) {
        try { URL.revokeObjectURL(url); } catch {}
        sharedAudioUrl = null;
      }
      if (activeAudio === audio) activeAudio = null;
      emitSpeakState();
      if (err) reject(err);
      else resolve();
    };
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error('Audio play failed'));
    audio.onplay = () => emitSpeakState();
    audio.onpause = () => emitSpeakState();
    const tick = () => {
      if (myToken !== speakToken) {
        try { audio.pause(); } catch {}
        finish();
        return;
      }
      // A PAUSED chunk is not a finished chunk — keep the poll alive so the
      // user can resume instead of the sequence quietly abandoning it.
      if (!audio.ended) setTimeout(tick, 160);
    };
    audio.play().then(() => { emitSpeakState(); tick(); }).catch((e) => finish(e));
  });
  try {
    for (const piece of pieces) {
      if (myToken !== speakToken) return;
      const r = await req('tts.speak', { text: piece, voice }, 60_000);
      if (myToken !== speakToken) return;
      if (!r?.audioBase64) throw new Error(r?.error || 'no audio');
      await playOne(r.audioBase64, r.mime);
    }
    if (myToken === speakToken) resetSpeakBtn();
  } catch (e) {
    if (myToken !== speakToken) return;
    resetSpeakBtn();
    const msg = String(e.message || e);
    if (/not connected|timeout/i.test(msg)) toast('Bridge offline — can\'t reach Workstation TTS', 'err');
    else if (/not reachable|ECONN|fetch failed|available.:false/i.test(msg)) toast('Kokoro plant down on Workstation (port 8787)', 'err');
    else if (/NotAllowedError|not allowed|play\(\)/i.test(msg)) toast('Tap ▶ again — phone blocked autoplay', 'err');
    else toast(msg.slice(0, 80), 'err');
  }
}
/**
 * Split long TTS into short chunks. Android Chrome routinely cuts off a single
 * SpeechSynthesisUtterance after ~1–2 sentences / ~200 chars; queueing short
 * sentence packs is the reliable fix (also helps walk briefs + second brain).
 */
function splitSpeakChunks(text, maxLen = 160) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  if (t.length <= maxLen) return [t];
  const sentences = t.match(/[^.!?…]+[.!?…]+(?:\s+|$)|[^.!?…]+$/g) || [t];
  const parts = [];
  let buf = '';
  const flush = () => { if (buf) { parts.push(buf); buf = ''; } };
  const hardSplit = (s) => {
    let rest = s;
    while (rest.length > maxLen) {
      let cut = rest.lastIndexOf(' ', maxLen);
      if (cut < Math.floor(maxLen * 0.4)) cut = maxLen;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    return rest;
  };
  for (const raw of sentences) {
    const piece = String(raw || '').trim();
    if (!piece) continue;
    if (piece.length > maxLen) {
      flush();
      const tail = hardSplit(piece);
      if (tail) buf = tail;
      continue;
    }
    if (buf && (buf.length + 1 + piece.length) > maxLen) {
      flush();
      buf = piece;
    } else {
      buf = buf ? `${buf} ${piece}` : piece;
    }
  }
  flush();
  return parts.length ? parts : [t.slice(0, maxLen)];
}

/**
 * @param {string} text
 * @param {HTMLElement|null} btn
 * @param {{ voice?: string, voiceURI?: string, rate?: number, pitch?: number, engine?: 'phone'|'kokoro', kokoroVoice?: string }} [opts]
 *   voice = tier key (glance|walk|full|opinion); voiceURI forces a specific OS voice (preview).
 *   engine overrides saved engine; force phone when voiceURI is set (catalog preview).
 */
export function speak(text, btn, opts = {}) {
  unlockSpeakAudio();
  const synth = window.speechSynthesis;
  const wasPhone = activeSpeakBtn === btn && synth && (synth.speaking || synth.pending);
  const wasKokoro = activeSpeakBtn === btn && activeAudio && !activeAudio.paused;
  // Always cancel first — but Android ignores the NEXT voice unless we wait a tick
  try { synth?.cancel(); } catch {}
  stopActiveAudio();
  resetSpeakBtn();
  speakToken += 1;
  const myToken = speakToken;
  if (wasPhone || wasKokoro) return; // second tap on the same button = stop
  const raw = String(text || '').trim();
  if (!raw) return;

  const voiceKey = opts.voice || btn?.dataset?.voice || 'default';
  // KOKORO ONLY (Lenny, 2026-08-18). The whole phone/speechSynthesis branch
  // that used to live here is deleted — every read goes to the Workstation plant.
  // synth is still cancelled above so any utterance queued by an older cached
  // build stops cleanly on the first tap after an upgrade.
  speakKokoro(raw, btn, { ...opts, voice: voiceKey });
}

/* ─────────── shared UI ─────────── */
export function toast(text, kind = '') {
  const host = document.getElementById('toastHost');
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  host.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(() => t.remove(), 350); }, 2600);
}

export function sheet(html) {
  const host = document.getElementById('sheetHost');
  host.innerHTML = `<div class="sheet-back"></div><div class="sheet"><div class="grab"></div>${html}</div>`;
  const close = () => { host.innerHTML = ''; };
  host.querySelector('.sheet-back').onclick = close;
  return { el: host.querySelector('.sheet'), close };
}

/**
 * Ask before something irreversible.
 *
 * Pass `typeToConfirm` and the button stays dead until that phrase is typed
 * exactly. Lenny's rule, 2026-08-24: an action that ends several live things at
 * once should cost a sentence, not a thumb — a tap is too easy to make by
 * accident on a phone, and "are you sure?" is a question nobody reads twice.
 */
export function confirmSheet({ title, body, confirmText = 'Confirm', danger = true, typeToConfirm = null }) {
  return new Promise((resolve) => {
    const gate = typeToConfirm
      ? `<label class="small muted" style="display:block;margin:10px 0 4px">Type <strong>${esc(typeToConfirm)}</strong> to continue</label>
         <input id="cfPhrase" class="input" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="${esc(typeToConfirm)}">`
      : '';
    const s = sheet(`
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(body)}</p>
      ${gate}
      <div class="actions">
        <button class="btn ghost" data-x="no">Cancel</button>
        <button class="btn ${danger ? 'danger' : ''}" data-x="yes"${typeToConfirm ? ' disabled' : ''}>${esc(confirmText)}</button>
      </div>`);
    const yes = s.el.querySelector('[data-x=yes]');
    if (typeToConfirm) {
      const inp = s.el.querySelector('#cfPhrase');
      const check = () => {
        yes.disabled = inp.value.trim().toUpperCase() !== typeToConfirm.toUpperCase();
      };
      inp.addEventListener('input', check);
      // Enter submits, but only once the phrase is right — otherwise the
      // keyboard's blue key becomes the accidental tap this exists to prevent.
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !yes.disabled) yes.click();
      });
      setTimeout(() => inp.focus(), 50);
    }
    s.el.querySelector('[data-x=no]').onclick = () => { s.close(); resolve(false); };
    yes.onclick = () => { s.close(); resolve(true); };
  });
}

function updateConnDot() {
  const dot = document.getElementById('connDot');
  if (!dot) return;
  dot.className = 'dot ' + (S.online && S.wsReady ? 'on' : S.wsReady ? 'mid' : '');
  const reconnecting = !S.wsReady && S.wsReconnecting;
  document.getElementById('machineName').textContent = (S.machine || '—') + (reconnecting ? ' · reconnecting…' : '');
}
function updateBell() {
  const b = document.getElementById('bellBadge');
  b.hidden = S.unread === 0;
  b.textContent = S.unread > 9 ? '9+' : S.unread;
}

/* ─────────── app / harness sessions vs work sessions ───────────
   Active sub-apps (Harvest Ask, Harvestor Harry runs) spin up
   real bridge sessions so free-helm chat works — but those are NOT "work desks".
   Sessions tab = intentional work only. Admin sessions = harness list + full
   transcripts (autoprompts, fences). Extend APP_SESSION_* when a new desk lands. */
const APP_SESSION_EXACT = new Set(['todo-desk', 'journal-desk', 'gym-coach-desk']);
const RETIRED_DESKS = new Set(['todo-desk', 'journal-desk']);
export const isRetiredDesk = (s) => RETIRED_DESKS.has(typeof s === 'string' ? s : s?.key);
const APP_SESSION_PREFIXES = ['hv-ask-', 'harvestor-harry'];

/** True if this bridge session was spawned by a Mothership sub-app harness. */
export function isAppSession(s) {
  const key = typeof s === 'string' ? s : (s?.key || '');
  if (!key) return false;
  if (APP_SESSION_EXACT.has(key)) return true;
  return APP_SESSION_PREFIXES.some((p) => key === p || key.startsWith(p));
}

/** Group label for Admin list cards. */
export function appSessionKind(s) {
  const key = typeof s === 'string' ? s : (s?.key || '');
  if (key === 'gym-coach-desk') return { id: 'coach', label: 'Gym coach', emoji: '🏋️' };
  if (key.startsWith('hv-ask-')) return { id: 'hv-ask', label: 'Harvest Ask', emoji: '⚡' };
  if (key.startsWith('harvestor-harry')) return { id: 'harvest', label: 'Harvest run', emoji: '◎' };
  return { id: 'app', label: 'App harness', emoji: '⚙' };
}

export function workSessions(list) {
  return (list || S.sessions || []).filter((s) => !isAppSession(s) && !isRetiredDesk(s));
}
export function appSessions(list) {
  return (list || S.sessions || []).filter((s) => isAppSession(s) && !isRetiredDesk(s));
}

/** Where the full-chat ‹ back button should land for this session key. */
export function sessionListRoute(key) {
  return isAppSession(key) ? 'admin-sessions' : 'sessions';
}

/** Merge a live session list from Workstation without resurrecting a just-deleted card. */
export function applySessionList(list) {
  const incoming = Array.isArray(list) ? list : [];
  const now = Date.now();
  for (const [k, rec] of [...goneSessions.entries()]) {
    const stillThere = incoming.some((s) => s.key === k);
    if (!stillThere) goneSessions.delete(k);
    else if (now - (rec?.at || 0) > GONE_HOLD_MS) goneSessions.delete(k);
  }
  S.sessions = incoming.filter((s) => !goneSessions.has(s.key) && !isRetiredDesk(s));
}

/** Drop a session from the local list right now (Delete / Archive). */
export function forgetSession(key) {
  if (!key) return;
  const live = (S.sessions || []).find((s) => s.key === key);
  if (!goneSessions.has(key)) goneSessions.set(key, { sess: live || { key }, at: Date.now() });
  S.sessions = (S.sessions || []).filter((s) => s.key !== key);
  S.busy.delete(key);
  try { updateSessionsBadge(); } catch {}
}

/** Undo forgetSession if the bridge rejected the delete/archive. */
export function rememberSession(key) {
  if (!key || !goneSessions.has(key)) return;
  const stashed = goneSessions.get(key)?.sess;
  goneSessions.delete(key);
  if (stashed && !(S.sessions || []).some((s) => s.key === key)) {
    S.sessions = [...(S.sessions || []), stashed];
  }
  try { updateSessionsBadge(); } catch {}
}

/** Forget the card and leave the chat page immediately — don't wait on Workstation. */
export function leaveSession(key) {
  forgetSession(key);
  try {
    const saved = localStorage.getItem('ms_sdash');
    const dash = saved === 'compact' ? saved : 'list';
    localStorage.setItem('ms_sview', dash);
    sessionStorage.removeItem('ms_view_group');
  } catch {}
  const raw = (location.hash || '').replace(/^#\//, '');
  let viewing = false;
  try {
    const decoded = decodeURIComponent(raw);
    viewing = raw === `sessions/${key}`
      || raw === `sessions/${encodeURIComponent(key)}`
      || decoded === `sessions/${key}`;
  } catch {
    viewing = raw === `sessions/${key}` || raw === `sessions/${encodeURIComponent(key)}`;
  }
  if (viewing) nav(sessionListRoute(key));
}

/* ─────────── unread session markers ─────────── */
const readKey = (key) => `ms_read:${S.machine}:${key}`;
export function markRead(key) {
  localStorage.setItem(readKey(key), String(Date.now()));
  updateSessionsBadge();
}
export function isUnread(s) {
  const t = +(localStorage.getItem(readKey(s.key)) || 0);
  return (s.lastUsed || 0) > t && !S.busy.has(s.key);
}
export function updateSessionsBadge() {
  const b = document.getElementById('sessBadge');
  if (!b) return;
  // Badge = work sessions only — harness chatter must not light the Sessions tab.
  const n = workSessions().filter(isUnread).length;
  b.hidden = n === 0;
  b.textContent = n > 9 ? '9+' : n;
}

/* ─────────── notifications drawer ─────────── */
async function openBell() {
  S.unread = 0; updateBell();
  const s = sheet(`<h2>Notifications</h2><div id="notifList"><div class="skeleton"></div></div>
    <div class="actions"><button class="btn ghost" id="pushEnable">Enable push</button><button class="btn ghost" id="pushTest">Test push</button></div>`);
  try {
    const { notifications } = await api('/api/notifications');
    S.notifications = ordinaryNotifications(notifications);
    const el = s.el.querySelector('#notifList');
    el.innerHTML = S.notifications.length ? S.notifications.slice(0, 40).map((n) => `
      <div class="card"><div class="row"><div class="grow">
        <h3>${esc(n.title)}</h3><div class="sub">${esc(n.body || '')}</div>
      </div><span class="chip">${esc(n.machine || '')}</span></div>
      <div class="small muted" style="margin-top:4px">${fmtAgo(n.ts)}</div></div>`).join('')
      : '<div class="empty"><div class="big">🔕</div>Nothing yet</div>';
  } catch (e) { toast(e.message, 'err'); }
  s.el.querySelector('#pushEnable').onclick = enablePush;
  s.el.querySelector('#pushTest').onclick = async () => { await api('/api/push/test', { method: 'POST' }); toast('Test push sent', 'ok'); };
}

export async function enablePush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return toast('Push not supported here', 'err');
    const reg = await navigator.serviceWorker.ready;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return toast('Permission denied', 'err');
    const { vapidPublicKey } = await api('/api/config');
    if (!vapidPublicKey) return toast('Hub missing VAPID keys', 'err');
    const raw = Uint8Array.from(atob(vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
    await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub.toJSON()) });
    toast('Push enabled on this device', 'ok');
    return true;
  } catch (e) { toast(`Push failed: ${e.message}`, 'err'); }
  return false;
}

/* ─────────── machine switcher ─────────── */
/** Prefer an online bridge. Saved pick wins only while that machine is live. */
export function pickLiveMachine(machines, saved) {
  const list = Array.isArray(machines) ? machines : [];
  if (!list.length) return saved || '';
  const want = String(saved || '');
  const savedRow = want ? list.find((m) => m.name === want) : null;
  if (savedRow?.online) return savedRow.name;
  const live = list.find((m) => m.online);
  return (live || savedRow || list[0])?.name || want;
}

export function switchMachine(name) {
  const next = String(name || '').trim();
  if (!next) return;
  const changed = next !== S.machine;
  S.machine = next;
  try { localStorage.setItem('ms_machine', next); } catch {}
  if (!changed && S.wsReady) {
    updateConnDot();
    return;
  }
  S.sessions = [];
  S.info = null;
  S.stats = null;
  S.sessionsVersion = null;
  S.online = false;
  S.busy = new Set();
  updateConnDot();
  connectWs();
  ensureSuperCarlInbox();
  route();
}

let scInboxMounted = false;
function ensureSuperCarlInbox() {
  if (!isBriefApp() && !scInboxMounted) {
    scInboxMounted = true;
    const inbox = mountSuperCarlInbox({
      canOpenChat: item => item.machine === S.machine && (item.origin === 'carl-reply' || S.sessions.some(s => s.key === item.sessionId)),
      // An actual click records the scoped approval in CARL's authenticated
      // desk before his normal policy can dispatch it. No direct peer send.
      submitHandler: async ({ instruction, idempotencyKey, decision }) => {
        if (!S.online || decision.machine !== S.machine) return { ok: false, reason: `Mothership is not connected to ${decision.machine || 'that machine'} right now` };
        return submitYes({ instruction, idempotencyKey, decision, req, device: deviceLabel() });
      },
    });
    // A request that lands in the inbox lights the button card already drawn in its chat.
    // The audio pills: one mp3 per request (made by the bridge when it arrived) and one voice picker.
    inbox.setAudio((noticeId, voice) => req('notice.audio', { noticeId, voice }, 90000));
    // Every card can be heard: when the bridge made no summary, the card's own words go to the voice plant.
    inbox.setSpeak((text, voice) => req('tts.speak', { text, voice, timeoutMs: 90000 }, 100000));
    inbox.setVoices({
      list: async () => {
        try { const r = await req('tts.voices', {}, 8000); if (r && r.available) return mergeKokoroCatalog(r.voices).filter((v) => v.available !== false).map((v) => ({ id: v.id, label: v.label || v.id })); } catch { /* plant offline: the known five */ }
        return KOKORO_VOICES.map((v) => ({ id: v.id, label: v.label }));
      },
      get: async () => { const r = await req('supercarl.settings', {}, 8000); return r && r.settings && r.settings.voice; },
      set: (voice) => req('notice.voice', { voice }, 8000),
    });
    connectSuperCarlInbox({ on, req, state: S, inbox: { ...inbox, ingest: (e) => { const r = inbox.ingest(e); paintInlineDecisions(inbox); return r; } } });
    wireInlineDecisions({ inbox, state: S });
    // Agent Core gateway cards from the Hub agents' hands (slice 34): a Yes button in the same notice strip.
    // Slice 45 (GS1): every Yes / No carries Lenny's Google sign-in (google-tap.js), or is not sent.
    mountGatewayCards({ api: withGoogleTap(api) });
  }
}

async function openMachinePicker() {
  const s = sheet(`<h2>Machines</h2><div id="mList"><div class="skeleton"></div></div>`);
  try {
    const { machines } = await api('/api/machines');
    S.machines = machines;
    const el = s.el.querySelector('#mList');
    el.innerHTML = machines.length ? machines.map((m) => `
      <div class="card tap" data-m="${esc(m.name)}"><div class="row">
        <span class="dot ${m.online ? 'on' : ''}"></span>
        <div class="grow"><h3>${esc(m.name)}</h3>
        <div class="sub">${esc(m.info?.hostname || '')} · ${m.online ? 'online' : `last seen ${fmtAgo(m.lastSeen)}`}</div></div>
        ${m.name === S.machine ? '<span class="chip blue">current</span>' : ''}
      </div></div>`).join('')
      : '<div class="empty"><div class="big">🛸</div>No machines yet.<br>Install the bridge on one (Settings → Install kit).</div>';
    el.querySelectorAll('[data-m]').forEach((c) => c.onclick = () => {
      s.close();
      switchMachine(c.dataset.m);
    });
  } catch (e) { toast(e.message, 'err'); }
}

/* ─────────── router ─────────── */
const views = { 'agent-stack': agentStack, 'all-agents': allAgents, schedule: scheduleView, contentAgent, chief, sessions, harvest, ingest, 'work-ingest': us3Ingest, library, more, files, fleet, machine, operator, talk, fieldagent, history, settings, agents, usage, costs, 'admin-sessions': adminSessions, Inventory, dealAgent, jc, keeper, 'ops-desk': ops, podcast, triage, templates, morning, brief, dotmap, carl, aloud, 'mission-control': missionControl, coach, 'ladder-control': ladderControl, 'gate-dashboard': gateDashboard, 'gate-registry': gateRegistry, 'gate-credits': gateCredits, 'gate-models': gateModels };
let activeView = null;

// Routes that live under More when not pinned to the bottom bar.
// Pinning a route (Settings → Bottom bar) lights its own strip slot instead.
export const MORE_ROUTES = ['contentAgent', 'chief', 'coach', 'mission-control', 'morning', 'brief', 'triage', 'templates', 'carl', 'aloud', 'dotmap', 'fleet', 'files', 'history', 'machine', 'operator', 'talk', 'fieldagent', 'agents', 'usage', 'costs', 'admin-sessions', 'Inventory', 'dealAgent', 'jc', 'keeper', 'ops-desk', 'harvest', 'ingest', 'work-ingest', 'settings', 'podcast', 'all-agents', 'schedule'];

/* ── Bottom bar pins (Settings → Bottom bar) ──
   More is always fixed on the right. The left strip scrolls and holds whatever
   Lenny pins — core desks, Admin, every agent, etc.
   Stored ordered in ms_tabbar_pins. Migrates old ms_agent_slots (2 agent picks). */
const TAB_PINS_KEY = 'ms_tabbar_pins';
const AGENT_SLOTS_KEY = 'ms_agent_slots'; // legacy

const ALOUD_ICO = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true"><rect x="2" y="9" width="3" height="6" rx="1.5" fill="#FFC35E"/><rect x="7" y="5" width="3" height="14" rx="1.5" fill="#FFA24A"/><rect x="12" y="2" width="3" height="20" rx="1.5" fill="#FF8A3D"/><rect x="17" y="7" width="3" height="10" rx="1.5" fill="#FF8A3D" opacity=".6"/></svg>`;
const LIB_ICO = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="9" r="1.6"/><path d="M3 15.2l4.6-3.7 3.4 2.7 3-2.4L21 15.6"/><path d="M6.5 21h11"/></svg>`;
// Fieldagent's actual portrait, matching his chat avatar.
const LARRY_ICO = '';
// The board as a phone's home screen: four tiles.
const BOARD_ICO = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/></svg>`;
// Ladder Control's rising bars — the same glyph as its More tile.
const LADDER_ICO = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4v-5H4z"/><path d="M10 20h4v-9h-4z"/><path d="M16 20h4V6h-4z"/></svg>`;

/** Non-agent desks that can ride the bottom bar. Agents come from AGENTS. */
const DESK_TAB_DEFS = [
  // CARL is the bar's first tab (Lenny, 2026-10-08): his blue orb as the icon,
  // the open-session count on it (operator.updateCarlBadge). Since 2026-10-09
  // it opens his chat (#/talk, "the forever chat"); the pin keeps its id
  // ('operator'), so no saved strip needs migrating. The board it used to open
  // is its own pin right after it.
  { id: 'operator', route: 'talk', label: 'Carl', kind: 'desk', icoHtml: carlDesk.CARL_TAB_ICO, icoClass: 'carl', badge: 'carlBadge', sub: 'The forever chat' },
  { id: 'board', route: 'operator', label: 'Board', kind: 'desk', icoHtml: BOARD_ICO, sub: 'Every session + The Watcher' },
  // Fieldagent (Lenny, 2026-10-14): the WORK work agent as a chat tab, with Fleet Live and the W2 dashboard beside him.
  { id: 'fieldagent', route: 'fieldagent', label: 'Fieldagent', kind: 'desk', icoHtml: LARRY_ICO, icoClass: 'agent', sub: 'WORK work agent + Fleet Live + W2' },
  { id: 'sessions', route: 'sessions', label: 'Sessions', kind: 'core', ico: '💬', badge: 'sessBadge', sub: 'Work desks & chat' },
  { id: 'library', route: 'library', label: 'Library', kind: 'core', icoHtml: LIB_ICO, sub: 'Photos & media wall' },
  // These four shipped as routes + More tiles but were never added here, so
  // they could not be pinned to the bar OR appear as desktop tabs — Morning
  // was unreachable from desktop entirely.
  { id: 'morning', route: 'morning', label: 'Morning', kind: 'desk', ico: '🌅', sub: 'Daily cross-stack digest' },
  { id: 'triage', route: 'triage', label: 'Triage', kind: 'desk', ico: '🚦', sub: 'Stuck · waiting · working · idle' },
  { id: 'mission-control', route: 'mission-control', label: 'Mission', kind: 'desk', ico: '🛰', sub: 'Ops fund queue — add, drop, skip' },
  { id: 'templates', route: 'templates', label: 'Templates', kind: 'desk', ico: '🧩', sub: 'Personas + saved setups' },
  { id: 'carl', route: 'carl', label: 'Ops Carl', kind: 'desk', ico: '🧠', sub: 'Assistant desk' },
  { id: 'coach', route: 'coach', label: 'Coach', kind: 'desk', ico: '🏋️', sub: 'Coach Meta-Goggins — same chat as Telegram + the gym app' },
  { id: 'aloud', route: 'aloud', label: 'Aloud', kind: 'desk', icoHtml: ALOUD_ICO, sub: 'Paste anything, hear it read' },
  { id: 'podcast', route: 'podcast', label: 'Podcast', kind: 'desk', ico: '🎙', sub: 'Studio editor · record · review · cuts' },
  { id: 'admin-sessions', route: 'admin-sessions', label: 'Admin', kind: 'desk', ico: '✦', sub: 'Harvest and other harness chats' },
  { id: 'costs', route: 'costs', label: 'Costs', kind: 'desk', ico: '💵', sub: 'Stack $ + life bills' },
  { id: 'usage', route: 'usage', label: 'Usage', kind: 'desk', ico: '📊', sub: 'Token burn' },
  { id: 'dotmap', route: 'dotmap', label: 'Dot map', kind: 'desk', ico: '🟢', sub: 'Every session, everywhere' },
  { id: 'fleet', route: 'fleet', label: 'Fleet', kind: 'desk', ico: '🛰', sub: 'Workers & crons' },
  { id: 'files', route: 'files', label: 'Files', kind: 'desk', ico: '📁', sub: 'Browse this machine' },
  { id: 'history', route: 'history', label: 'History', kind: 'desk', ico: '🕐', sub: 'Notifications + activity' },
  { id: 'machine', route: 'machine', label: 'Machine', kind: 'desk', ico: '💻', sub: 'Stats & power' },
  { id: 'agents', route: 'agents', label: 'Agents', kind: 'desk', ico: '🤖', sub: 'The roster' },
  { id: 'agent-stack', route: 'agent-stack', label: 'Agent stack', kind: 'desk', ico: '◈', sub: 'Every agent · powers, health, Telegram and repair notes' },
  // Ladder Control (Lenny, 2026-11-15): the gate ladder editor. It shipped
  // for a few hours as a standalone page behind an href def; Lenny rejected
  // that pattern the same day (no bottom bar, no back, "out of the
  // mothership"), so it is a native routed view now (views/ladder-control.js)
  // and this def carries its route like every other desk. The pin itself was
  // his order: on the bar, one tap from the desk.
  { id: 'ladder-control', route: 'ladder-control', label: 'Ladders', kind: 'desk', icoHtml: LADDER_ICO, sub: 'Ladder Control — edit the gate ladders' },
  // The gate's other human surfaces (2026-11-16): Dashboard, Registry,
  // Credits and the Super Table shipped as routed views with no tab defs —
  // no bar entry, no More tile, unreachable unless you already knew the
  // hash. They are first-class desks now, beside Ladder Control.
  { id: 'gate-dashboard', route: 'gate-dashboard', label: 'Dashboard', kind: 'desk', ico: '🎛️', sub: 'Gate Dashboard — pool state, what gets stuck, recent attempts' },
  { id: 'gate-registry', route: 'gate-registry', label: 'Registry', kind: 'desk', ico: '📋', sub: 'Gate Registry — every caller and its ladder' },
  { id: 'gate-credits', route: 'gate-credits', label: 'Credits', kind: 'desk', ico: '💳', sub: 'Credits — paid-lane limits, alerts, stop or warn' },
  { id: 'gate-models', route: 'gate-models', label: 'Super Table', kind: 'desk', ico: '🗂️', sub: 'Super Table — every model the gate holds' },
  { id: 'settings', route: 'settings', label: 'Settings', kind: 'desk', ico: '⚙️', sub: 'Providers, pins, install' },
];

// His order (Lenny, 2026-10-08): CARL · Sessions · Morning · Harvester · Sell
// stuff · Ingestor · Aloud · Library, then the rest as before. The Board rides
// right after CARL (2026-10-09: the chat and the board became two pages).
const DEFAULT_TAB_PINS = ['operator', 'board', 'sessions', 'triage', 'ladder-control', 'fleet', 'machine', 'files', 'history', 'settings'];

/** Desktop bar shows every More tile as a tab (phone keeps pins + More). */
const DESKTOP_TAB_ORDER = ['operator', 'board', 'sessions', 'triage', 'templates', 'aloud', 'library', 'usage', 'fleet', 'files', 'history', 'machine', 'ladder-control', 'gate-dashboard', 'gate-registry', 'gate-credits', 'gate-models', 'settings'];
const DESKTOP_TAB_MQ = '(min-width: 1100px)';
const isDesktopTabs = () => {
  try { return window.matchMedia(DESKTOP_TAB_MQ).matches; } catch { return false; }
};

/** Full catalog of pin-able bottom-bar items (desks + every agent). */
export function getTabCatalog() {
  const desks = DESK_TAB_DEFS.map((d) => ({ ...d }));
  const ags = agents.AGENTS.map((a) => ({
    id: a.id,
    route: a.tab || `agents/${a.id}`,
    label: a.short || a.name,
    kind: 'agent',
    agent: a,
    sub: a.role || '',
  }));
  return [...desks, ...ags];
}

export function tabById(id) {
  return getTabCatalog().find((t) => t.id === id) || null;
}

function legacyAgentSlots() {
  try {
    const a = JSON.parse(localStorage.getItem(AGENT_SLOTS_KEY) || '[]');
    if (Array.isArray(a) && a.length === 2 && a.every((x) => agents.agentById(x))) return a;
  } catch {}
  return ['harvester', 'ingestor'];
}

function defaultTabPins() {
  return ['operator', 'board', 'sessions', 'triage', 'ladder-control', 'fleet', 'machine', 'files', 'history', 'settings'];
}

const PODCAST_SEED_KEY = 'ms_podcast_tab_seeded';

/** One-time: put Podcast on existing saved pin strips. Later unpin sticks. */
function seedPodcastPin() {
  if (localStorage.getItem(PODCAST_SEED_KEY)) return;
  localStorage.setItem(PODCAST_SEED_KEY, '1');
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('podcast')) return;
    const i = raw.indexOf('sessions');
    raw.splice(i >= 0 ? i + 1 : raw.length, 0, 'podcast');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

const DESKS_SEED_KEY = 'ms_keeper_ops_tabs_seeded';

/** One-time (2026-10-23): the Income Keeper and Ops Ops get their own tabs right after
 *  Fieldagent on existing saved strips, like Fieldagent's. A later unpin sticks. */
function seedAgentHubPins() {
  try {
    if (localStorage.getItem('ms_paige_chief_tabs_seeded')) return;
    localStorage.setItem('ms_paige_chief_tabs_seeded', '1');
    const pins = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(pins) || !pins.length) return;
    const add = ['contentAgent', 'chief'].filter(id => !pins.includes(id));
    const i = pins.indexOf('fieldagent');
    pins.splice(i < 0 ? Math.min(2, pins.length) : i + 1, 0, ...add);
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(pins));
  } catch {}
}
function seedDeskPins() {
  if (localStorage.getItem(DESKS_SEED_KEY)) return;
  localStorage.setItem(DESKS_SEED_KEY, '1');
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length) return;
    const add = ['keeper', 'ops-desk'].filter((id) => !raw.includes(id));
    if (!add.length) return;
    const i = raw.indexOf('fieldagent');
    raw.splice(i >= 0 ? i + 1 : Math.min(2, raw.length), 0, ...add);
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

const RICO_SEED_KEY = 'ms_rico_tab_seeded';

/** One-time: put Writer right after Ops Ops (or Keeper) on existing saved pin strips. */
function seedRicoPin() {
  if (localStorage.getItem(RICO_SEED_KEY)) return;
  localStorage.setItem(RICO_SEED_KEY, '1');
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('rico')) return;
    const i = raw.indexOf('ops-desk');
    const j = i >= 0 ? i : raw.indexOf('keeper');
    raw.splice(j >= 0 ? j + 1 : raw.length, 0, 'rico');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

const ALOUD_SEED_KEY = 'ms_aloud_tab_seeded';

/** One-time: put Aloud on existing saved pin strips, right after Sessions. */
function seedAloudPin() {
  if (localStorage.getItem(ALOUD_SEED_KEY)) return;
  localStorage.setItem(ALOUD_SEED_KEY, '1');
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('aloud')) return;
    const i = raw.indexOf('sessions');
    raw.splice(i >= 0 ? i + 1 : 0, 0, 'aloud');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

const CARL_SEED_KEY = 'ms_carl_tab_seeded';

/** His order, the front of the strip on every device (2026-10-08; the Board after CARL since 2026-10-09). */
const CARL_PIN_ORDER = ['operator', 'board', 'sessions', 'morning', 'harvester', 'Inventory', 'ingestor', 'aloud', 'library'];

/** One-time: an existing device's saved pins take his order — CARL, Sessions,
 *  Morning, Harvester, Inventory, Ingestor, Aloud, Library — then the rest of
 *  what that device had pinned, in its old order. A CARL already pinned
 *  somewhere in the middle moves to the front, never twice. A later unpin or
 *  re-order sticks (this runs once). */
function seedCarlPin() {
  try {
    if (localStorage.getItem(CARL_SEED_KEY)) return;
    localStorage.setItem(CARL_SEED_KEY, '1');
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length) return;
    const head = CARL_PIN_ORDER.filter((id) => tabById(id));
    const rest = raw.filter((id) => !head.includes(id));
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify([...head, ...rest]));
  } catch { /* no device storage: the defaults carry CARL first */ }
}

const LARRY_SEED_KEY = 'ms_larry_tab_seeded';

/** One-time (2026-10-14): Fieldagent's tab is seeded once into an existing saved strip
 *  right after the Board. A later unpin sticks. */
function seedLarryPin() {
  try {
    if (localStorage.getItem(LARRY_SEED_KEY)) return;
    localStorage.setItem(LARRY_SEED_KEY, '1');
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('fieldagent')) return;
    const i = raw.indexOf('board');
    const j = i >= 0 ? i : raw.indexOf('operator');
    raw.splice(j >= 0 ? j + 1 : 0, 0, 'fieldagent');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* no device storage: the defaults carry Fieldagent */ }
}

const BOARD_SEED_KEY = 'ms_board_tab_seeded';

/** One-time (2026-10-09): CARL's pin now opens his chat, so the board he used
 *  to open gets its own pin — seeded once into an existing saved strip right
 *  after CARL (at the front when CARL isn't pinned). A later unpin sticks. */
function seedBoardPin() {
  try {
    if (localStorage.getItem(BOARD_SEED_KEY)) return;
    localStorage.setItem(BOARD_SEED_KEY, '1');
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('board')) return;
    const i = raw.indexOf('operator');
    raw.splice(i >= 0 ? i + 1 : 0, 0, 'board');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* no device storage: the defaults carry the Board */ }
}

function seedCoachPin() {
  try {
    if (localStorage.getItem('ms_coach_front_20261024')) return;
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (Array.isArray(raw) && raw.length) {
      const pins = raw.filter(id => id !== 'coach');
      pins.splice(Math.max(0, pins.indexOf('operator') + 1), 0, 'coach');
      localStorage.setItem(TAB_PINS_KEY, JSON.stringify(pins));
    }
    localStorage.setItem('ms_coach_front_20261024', '1');
  } catch { /* defaults carry Coach when storage is unavailable */ }
}

const LADDER_SEED_KEY = 'ms_ladder_tab_seeded';

/** One-time (2026-11-15): Ladder Control goes on existing saved pin strips,
 *  right after Sessions (the Aloud/Podcast spot). A later unpin sticks. */
function seedLadderPin() {
  if (localStorage.getItem(LADDER_SEED_KEY)) return;
  localStorage.setItem(LADDER_SEED_KEY, '1');
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (!Array.isArray(raw) || !raw.length || raw.includes('ladder-control')) return;
    const i = raw.indexOf('sessions');
    raw.splice(i >= 0 ? i + 1 : raw.length, 0, 'ladder-control');
    localStorage.setItem(TAB_PINS_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

export function getTabbarPins() {
  seedPodcastPin();
  seedAloudPin();
  seedCarlPin();
  seedDeskPins();
  seedRicoPin();
  
  seedBoardPin();
  
  seedCoachPin();
  seedLadderPin();
  try {
    const raw = JSON.parse(localStorage.getItem(TAB_PINS_KEY) || 'null');
    if (Array.isArray(raw) && raw.length) {
      const valid = raw.map(id => id === 'brief' ? 'morning' : id).filter((id) => tabById(id));
      // de-dupe preserve order
      const seen = new Set();
      const out = [];
      for (const id of valid) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      if (out.length) return out;
    }
  } catch {}
  return defaultTabPins();
}

export function setTabbarPins(ids) {
  const catalog = new Set(getTabCatalog().map((t) => t.id));
  const seen = new Set();
  const clean = [];
  for (const oldId of ids || []) {
    const id = oldId === 'brief' ? 'morning' : oldId;
    if (!catalog.has(id) || seen.has(id)) continue;
    seen.add(id);
    clean.push(id);
  }
  if (!clean.length) clean.push(...DEFAULT_TAB_PINS);
  localStorage.setItem(TAB_PINS_KEY, JSON.stringify(clean));
  renderTabbar();
  lightTabbar();
}

/** Reset pins to the product default (not the migration of old 2-slot prefs). */
export function resetTabbarPins() {
  localStorage.setItem(TAB_PINS_KEY, JSON.stringify(DEFAULT_TAB_PINS));
  renderTabbar();
  lightTabbar();
}

function pinButtonHtml(t) {
  if (t.kind === 'agent' && t.agent) {
    return `<button type="button" data-route="${esc(t.route)}" data-pin="${esc(t.id)}">
      <span class="ico agent">${agents.portraitHtml(t.agent, 32)}</span>
      <span class="slot-label">${esc(t.label)}</span>
    </button>`;
  }
  const badge = t.badge ? `<span id="${esc(t.badge)}" class="badge" hidden></span>` : '';
  const icoInner = t.icoHtml || esc(t.ico || '·');
  // An href tab leaves the SPA: it carries data-href instead of data-route,
  // and renderTabbar wires those buttons to location.href — the same
  // treatment the More tiles get. (No catalog def uses href today — Ladder
  // Control was the one, until it became a native view on 2026-11-15.)
  const navAttr = t.href ? `data-href="${esc(t.href)}"` : `data-route="${esc(t.route)}"`;
  return `<button type="button" ${navAttr} data-pin="${esc(t.id)}">
    <span class="ico${t.icoClass ? ` ${esc(t.icoClass)}` : ''}">${icoInner}${badge}</span>
    <span class="slot-label">${esc(t.label)}</span>
  </button>`;
}

/** Paint the scrollable pin strip. More stays fixed in the HTML shell. */
export function renderTabbar() {
  const scroll = document.getElementById('tabbarScroll');
  const more = document.getElementById('tabbarMore');
  const bar = document.getElementById('tabbar');
  if (!scroll) return;
  const wide = isDesktopTabs();
  if (bar) bar.classList.toggle('is-desktop-full', wide);
  const pins = wide
    ? DESKTOP_TAB_ORDER.filter((id) => tabById(id))
    : getTabbarPins();
  scroll.innerHTML = pins.map((id) => {
    const t = tabById(id);
    return t ? pinButtonHtml(t) : '';
  }).join('');
  scroll.querySelectorAll('button[data-route]').forEach((b) => {
    b.onclick = () => nav(b.dataset.route);
  });
  scroll.querySelectorAll('button[data-href]').forEach((b) => {
    b.onclick = () => { location.href = b.dataset.href; };
  });
  if (more) {
    more.hidden = wide;
    more.onclick = () => nav('more');
  }
  updateSessionsBadge();
  operator.updateCarlBadge();
  paintAloudTab();
}

/* The CARL tab's badge while the board (#/operator) is NOT on screen (on it,
   the board feeds the badge after every read; his chat at #/talk reads it
   this way too). A fleet event, a registry change or a
   (re)connect's snapshot asks ONE light fleet.list — at most once a minute: an
   event inside the minute waits for its end, then reads once. Event-driven,
   never a timer loop; never while the PC is offline. */
const CARL_BADGE_MIN_MS = 60000;
let carlReadAt = 0;
let carlReadT = null;
let carlReading = false;
let carlDirty = false;
function carlBadgeSoon(m) {
  if (m && m.machine && S.machine && m.machine !== S.machine) return;
  if (activeView === operator || carlReadT) return;
  // A read already out began before this event, so its answer may predate it:
  // mark it, and the read's end asks once more (inside the same minute rule).
  if (carlReading) { carlDirty = true; return; }
  const wait = carlReadAt + CARL_BADGE_MIN_MS - Date.now();
  if (wait > 0) { carlReadT = setTimeout(() => { carlReadT = null; carlBadgeRead(); }, wait); return; }
  carlBadgeRead();
}
async function carlBadgeRead() {
  if (activeView === operator || !S.online || carlReading) return;
  carlReading = true;
  carlReadAt = Date.now();
  try {
    const r = await req('fleet.list', {}, 40000);
    operator.updateCarlBadge(r && r.ok === true ? operator.boardRows(r) : null);
  } catch (e) {
    // No socket: nothing was read, so the badge keeps its last answer. Any other failure: unknown, hidden.
    if (!/^(not connected|disconnected)/.test((e && e.message) || '')) operator.updateCarlBadge(null);
  } finally {
    carlReading = false;
    if (carlDirty) { carlDirty = false; carlBadgeSoon(); }
  }
}
on('fleet.event', carlBadgeSoon);
on('fleet.changed', carlBadgeSoon);
on('snapshot', carlBadgeSoon);
on('machine.offline', () => operator.updateCarlBadge(null));

/** The Aloud pin glows while something is being read — playback survives tab changes. */
function paintAloudTab() {
  const b = document.querySelector('#tabbarScroll button[data-pin="aloud"]');
  if (b) b.classList.toggle('speaking', aloud.isSpeaking());
}
aloud.onState(paintAloudTab);

export function nav(hash) { location.hash = `#/${hash}`; }

/** Light the bottom-bar pin for the current hash without touching the view.
 *  Pin edits in Settings used to call route() for this, which re-rendered the
 *  whole Settings page and threw the scroll back to the top on every tap. */
export function lightTabbar() {
  const parts = (location.hash.replace(/^#\//, '') || 'sessions').split('/');
  const name = views[parts[0]] ? parts[0] : 'sessions';
  const full = parts.filter(Boolean).join('/') || name;
  const buttons = [...document.querySelectorAll('#tabbarScroll button[data-route], #tabbarMore')];
  let lit = null;
  // Prefer full path match (agents/rico) then top-level route (Inventory, harvest).
  for (const b of buttons) {
    if (b.dataset.route === full) { lit = b.dataset.route; break; }
  }
  if (!lit) {
    for (const b of buttons) {
      if (b.dataset.route === name) { lit = b.dataset.route; break; }
    }
  }
  // Agent pinned via tab route (e.g. Inventory) also lights when on #/agents/<id>.
  if (!lit) {
    for (const b of buttons) {
      const pin = b.dataset.pin;
      if (pin && full === `agents/${pin}`) { lit = b.dataset.route; break; }
    }
  }
  if (!lit) lit = 'more';
  buttons.forEach((b) => b.classList.toggle('active', b.dataset.route === lit));
}

function route() {
  let parts = (location.hash.replace(/^#\//, '') || 'sessions').split('/');
  // Old bookmarks and saved tab links land on a real page after retirement.
  if (['todo', 'journal'].includes(parts[0]) || (parts[0] === 'sessions' && isRetiredDesk(parts[1]))) {
    window.history.replaceState(null, '', '#/sessions');
    parts = ['sessions'];
  }
  const name = views[parts[0]] ? parts[0] : 'sessions';
  const el = document.getElementById('view');
  if (activeView?.destroy) { try { activeView.destroy(); } catch {} }
  activeView = views[name];
  lightTabbar();
  // Tabbar stays on every routed screen (desktop + phone). Lock screen is the only hide.
  // The installed Morning Brief app is a second home-screen icon — hide the mothership strip.
  const tabbar = document.getElementById('tabbar');
  if (tabbar) tabbar.hidden = isBriefApp();
  // Detach the old tree first so More / the next view paint immediately.
  // Clearing a 32-panel Pro deck inline used to freeze the tab click ~15s.
  const doomed = document.createElement('div');
  doomed.style.display = 'none';
  while (el.firstChild) doomed.appendChild(el.firstChild);
  requestAnimationFrame(() => { doomed.replaceChildren(); });
  activeView.render(el, parts.slice(1));
}

function showLockScreen() {
  document.getElementById('topbar').hidden = true;
  document.getElementById('tabbar').hidden = true;
  const view = document.getElementById('view');
  const showInstall = !install.isStandalone;

  view.innerHTML = `
    <div class="lock-screen">
      <div class="lock-card">
        <div class="lock-icon">🔒</div>
        <h2>${isBriefApp() ? 'Morning Brief Locked' : 'Mothership Locked'}</h2>
        <p class="muted">Enter access token or password to unlock</p>
        <form id="lockForm">
          <input type="password" id="lockPass" placeholder="Password / Secret Token" required autofocus>
          <button type="submit" class="btn">Unlock</button>
        </form>
        ${showInstall ? `
          <div style="margin-top: 20px; border-top: 1px solid rgba(255,255,255,0.08); padding-top: 16px;">
            <button type="button" id="lockInstallBtn" class="btn ghost small" style="width: 100%; border-color: rgba(91,157,255,0.3); color: var(--primary);">⬇ Install App</button>
          </div>
        ` : ''}
        <div id="pwaDiag" style="margin-top: 15px; font-size: 11px; color: var(--muted); border-top: 1px dashed rgba(255,255,255,0.06); padding-top: 12px; text-align: left; line-height: 1.4;">
          Loading diagnostics...
        </div>
      </div>
    </div>
  `;
  const form = view.querySelector('#lockForm');
  const input = view.querySelector('#lockPass');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const val = input.value.trim();
    if (!val) return;
    S.token = val;
    try {
      await ensureSession();
      await api('/api/machines');
      localStorage.setItem('ms_token', val);
      toast('Unlocked successfully', 'ok');
      boot();
    } catch (err) {
      S.token = localStorage.getItem('ms_token') || '';
      toast('Invalid token or password', 'err');
      input.value = '';
      input.focus();
    }
  };

  if (showInstall) {
    view.querySelector('#lockInstallBtn').onclick = () => install.prompt();
  }

  updateDiagnostics();
}

/* ─────────── boot ─────────── */
async function boot() {
  try {
    await ensureSession();
    await api('/api/machines');
  } catch (err) {
    if (err.message === 'unauthorized') {
      // Demo mode is deliberately PUBLIC — static fictional briefs, no API
      // surface. A tokenless visitor on #/brief/demo gets the show, not the
      // lock; every other route still locks.
      if (!location.hash.startsWith('#/brief/demo')) {
        showLockScreen();
        return;
      }
      window.addEventListener('hashchange', () => {
        if (!S.token && !location.hash.startsWith('#/brief/demo')) location.reload();
      });
    }
  }

  document.body.classList.toggle('brief-app', isBriefApp());
  document.getElementById('topbar').hidden = false;
  document.getElementById('tabbar').hidden = isBriefApp();
  document.getElementById('machinePill').onclick = openMachinePicker;
  document.getElementById('searchBtn').onclick = () => sessions.openGlobalSearchSheet();
  document.getElementById('bellBtn').onclick = openBell;
  document.getElementById('gearBtn').onclick = () => nav('settings');
  document.getElementById('installChip').onclick = () => install.prompt();
  updateInstallChip();
  renderTabbar();
  try {
    window.matchMedia(DESKTOP_TAB_MQ).addEventListener('change', () => {
      renderTabbar();
      // Relight the active pin after the bar rebuilds.
      const hash = location.hash.replace(/^#\//, '') || 'sessions';
      const buttons = [...document.querySelectorAll('#tabbarScroll button[data-route], #tabbarMore')];
      buttons.forEach((b) => {
        const r = b.dataset.route;
        b.classList.toggle('active', r === hash || r === hash.split('/')[0]);
      });
    });
  } catch {}
  updateConnDot();

  try {
    const { machines } = await api('/api/machines');
    S.machines = machines || [];
    const prev = S.machine;
    const pick = pickLiveMachine(S.machines, prev);
    if (pick && pick !== prev) {
      S.machine = pick;
      try { localStorage.setItem('ms_machine', pick); } catch {}
      if (prev) toast(`${prev} is offline — switched to ${pick}`, 'ok');
    } else if (pick && !prev) {
      S.machine = pick;
      try { localStorage.setItem('ms_machine', pick); } catch {}
    }
  } catch {}
  updateConnDot();
  connectWs();
  ensureSuperCarlInbox();
  if (!S.machine && !isBriefApp() && !location.hash.startsWith('#/brief/demo')) openMachinePicker();
  if (isBriefApp() && (!location.hash || location.hash === '#' || location.hash === '#/')) location.hash = '#/brief';
  route();
}

/* ─────────── install (PWA) ─────────── */
export const install = {
  get deferred() { return window.deferredInstallPrompt || this._deferred || null; },
  set deferred(val) { this._deferred = val; window.deferredInstallPrompt = val; },
  _deferred: null,
  get isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  },
  get isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream; },
  available() { return !!this.deferred || (this.isIOS && !this.isStandalone); },
  // Chrome fires beforeinstallprompt seconds AFTER load; a tap that beats it
  // used to fall straight through to the menu instructions. Wait for it.
  waitForEvent(ms = 5000) {
    if (this.deferred) return Promise.resolve(this.deferred);
    return new Promise((resolve) => {
      const prev = window.onBeforeInstallPrompt;
      const t = setTimeout(() => { window.onBeforeInstallPrompt = prev; resolve(null); }, ms);
      window.onBeforeInstallPrompt = (e) => {
        if (prev) try { prev(e); } catch {}
        clearTimeout(t);
        window.onBeforeInstallPrompt = prev;
        resolve(this.deferred);
      };
    });
  },
  // Chrome NEVER fires the install event when the app is already installed
  // (leftover WebAPK). Detect that so we tell the truth instead of looping
  // the user through menu instructions that can't work either.
  async isInstalled() {
    try {
      if (!navigator.getInstalledRelatedApps) return false;
      const apps = await navigator.getInstalledRelatedApps();
      return apps.some((a) => a.platform === 'webapp');
    } catch { return false; }
  },
  async prompt() {
    let promptEvent = this.deferred;
    if (!promptEvent && !this.isIOS && !this.isStandalone) {
      toast('Checking installability…', 'ok');
      promptEvent = await this.waitForEvent();
    }
    if (promptEvent) {
      try {
        await promptEvent.prompt();
        const { outcome } = await promptEvent.userChoice;
        this.deferred = null;
        updateInstallChip();
        return outcome;
      } catch (err) {
        console.error('PWA install prompt failed:', err);
        toast('Native install failed: ' + err.message, 'err');
      }
    }
    if (this.isIOS) {
      sheet(`<h2>Install on iPhone</h2>
        <p class="muted" style="white-space:normal; margin-bottom: 16px; font-size: 14px;">Mothership runs full-screen as a native app on iOS when added to your home screen:</p>
        <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); padding: 16px; border-radius: 12px; margin-bottom: 20px; text-align: left;">
          <ol style="margin: 0; padding: 0 0 0 20px; line-height: 1.6; font-size: 14px; color: var(--text);">
            <li style="margin-bottom: 10px;">Tap the <strong>Share</strong> button at the bottom of Safari (the square with an up-arrow).</li>
            <li>Scroll down and select <strong>“Add to Home Screen”</strong>.</li>
          </ol>
        </div>
        <div class="actions"><button class="btn" style="width: 100%;" onclick="document.getElementById('sheetHost').innerHTML=''">Got it</button></div>`);
      return 'ios-instructions';
    }
    if (await this.isInstalled()) {
      sheet(`<h2>Already installed ✓</h2>
        <p class="muted" style="white-space:normal; margin-bottom: 16px; font-size: 14px;">Chrome reports Mothership is <strong>already installed</strong> on this device — that's why it refuses to show the install popup (it never offers to install an app twice).</p>
        <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); padding: 16px; border-radius: 12px; margin-bottom: 20px; text-align: left;">
          <ol style="margin: 0; padding: 0 0 0 20px; line-height: 1.6; font-size: 14px; color: var(--text);">
            <li style="margin-bottom: 10px;">Find the <strong>Mothership</strong> icon on your home screen or app drawer and open it from there.</li>
            <li>If the icon is gone or broken: long-press it → <strong>Uninstall</strong>, come back here, and this button will pop the real install dialog.</li>
          </ol>
        </div>
        <div class="actions"><button class="btn" style="width: 100%;" onclick="document.getElementById('sheetHost').innerHTML=''">Got it</button></div>`);
      return 'already-installed';
    }
    sheet(`<h2>Install Mothership</h2>
      <div id="installLateWrap" hidden style="margin-bottom: 16px;">
        <p class="muted" style="white-space:normal; margin-bottom: 10px; font-size: 14px;">✅ Chrome just offered the install event:</p>
        <button class="btn" id="installLateBtn" style="width: 100%;">⬇ Install now</button>
      </div>
      <p class="muted" style="white-space:normal; margin-bottom: 16px; font-size: 14px;">This site passes every Chrome install check, so a withheld popup almost always means <strong>Chrome still has Mothership installed</strong> — removing the home-screen icon does <strong>not</strong> uninstall the app, and Chrome never re-prompts for an installed app.</p>
      <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); padding: 16px; border-radius: 12px; margin-bottom: 14px; text-align: left;">
        <p style="margin: 0 0 8px; font-size: 13px; color: var(--text);"><strong>The definitive fix:</strong></p>
        <ol style="margin: 0; padding: 0 0 0 20px; line-height: 1.6; font-size: 14px; color: var(--text);">
          <li style="margin-bottom: 10px;">Android <strong>Settings → Apps</strong> → search <strong>“Mothership”</strong> → <strong>Uninstall</strong> (also check the app drawer).</li>
          <li>Reload this page, tap <strong>⬇ Install</strong> → the native dialog pops.</li>
        </ol>
      </div>
      <p class="muted" style="white-space:normal; margin-bottom: 16px; font-size: 13px;">Not installed anywhere? Leave this open — Chrome often fires the event 5–30s after load, and an <strong>Install now</strong> button will appear right here. The menu route (⋮ → “Install app” / “Add to Home Screen”) also always works.</p>
      <div class="actions"><button class="btn" style="width: 100%;" onclick="document.getElementById('sheetHost').innerHTML=''">Got it</button></div>`);
    const lateBtn = document.getElementById('installLateBtn');
    if (lateBtn) lateBtn.onclick = () => { document.getElementById('sheetHost').innerHTML = ''; this.prompt(); };
    if (this.deferred) { const w = document.getElementById('installLateWrap'); if (w) w.hidden = false; }
    return 'instructions';
  },
};

async function updateDiagnostics() {
  const el = document.getElementById('pwaDiag');
  if (!el) return;
  const swState = 'serviceWorker' in navigator ? (navigator.serviceWorker.controller ? 'Active ✓' : 'Registering/Inactive...') : 'Not supported ✗';
  const promptState = window.deferredInstallPrompt ? 'Ready (Will trigger prompt) ✓' : 'Waiting for Chrome event...';
  const mode = install.isStandalone ? 'Standalone PWA' : 'Browser tab';
  const installed = await install.isInstalled() ? 'Yes — Chrome blocks re-install prompts ⚠' : 'No';
  // getInstalledRelatedApps misses WebAPKs minted before related_applications
  // existed in the manifest — the "ran standalone before" flag catches those.
  const ranBefore = localStorage.getItem('ms_was_standalone') === '1' && !install.isStandalone
    ? '<br>Ran as installed app before: Yes — likely still installed (Settings → Apps → Mothership → Uninstall) ⚠' : '';
  el.innerHTML = `<strong>PWA Diagnostics:</strong><br>Mode: ${mode}<br>Service Worker: ${swState}<br>Install Event: ${promptState}<br>Already installed: ${installed}${ranBefore}`;
}

function updateInstallChip() {
  const chip = document.getElementById('installChip');
  if (chip) {
    chip.hidden = install.isStandalone;
  }
  updateDiagnostics();
}

window.onBeforeInstallPrompt = (e) => {
  updateInstallChip();
};

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  install.deferred = e;
  updateInstallChip();
  // Late arrival: if the fallback sheet is open, flip it to a real install button
  const lateWrap = document.getElementById('installLateWrap');
  if (lateWrap) lateWrap.hidden = false;
  else if (!install.isStandalone) toast('✅ Install ready — tap ⬇ Install', 'ok');
});
window.addEventListener('appinstalled', () => { install.deferred = null; localStorage.setItem('ms_was_standalone', '1'); toast('Installed 🎉', 'ok'); updateInstallChip(); });
if (install.isStandalone) localStorage.setItem('ms_was_standalone', '1');

window.addEventListener('hashchange', route);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js')
    .then((reg) => {
      updateInstallChip();
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (sw) {
          sw.addEventListener('statechange', () => {
            if (sw.state === 'activated') updateInstallChip();
          });
        }
      });
    })
    .catch((err) => console.error('SW registration failed:', err));

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    updateInstallChip();
  });

  // Deep-link from a notification tap: the SW posts the target route.
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.navigate) location.hash = e.data.navigate.replace(/^\/?#?/, '#');
  });
}

/* ─────────── outbound links (in-app browser) ───────────
   Installed PWA + Capacitor load the hub in a single WebView. window.open
   and target=_blank navigate THAT window, so a tapped dev-page link replaces
   the app and there is no X back to the chat. Overlay keeps the session
   underneath. Desktop browser tabs still get a real new tab. */
function isNativeShell() {
  try {
    if (window.Capacitor?.isNativePlatform?.()) return true;
  } catch { /* ignore */ }
  return false;
}
function isPhoneUa() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}
// A desktop install (Chrome app window, or the Electron shell, whose window-open
// handler hands the URL to the system browser) opens links in a real tab: window.open
// does not replace the app there, and a page behind Google sign-in cannot sign in
// inside the iframe overlay (Google refuses to be framed and answers 403 — Fieldagent's
// Approve page, 2026-10-23). Phones keep the overlay.
function stayInAppForLinks() {
  return isNativeShell() || isPhoneUa();
}
function isInAppHref(abs) {
  if (!abs) return true;
  if (abs.origin !== location.origin) return false;
  const path = abs.pathname || '/';
  if (path === '/' || path === '/index.html') return true;
  return false;
}

let outbOpen = false;
let outbPushed = false;
let outbUrl = '';
let outbWired = false;

function wireOutBrowser() {
  if (outbWired) return;
  const root = document.getElementById('outBrowser');
  if (!root) return;
  outbWired = true;
  document.getElementById('outbClose')?.addEventListener('click', () => closeOutBrowser());
  document.getElementById('outbCopy')?.addEventListener('click', async () => {
    if (!outbUrl) return;
    try {
      await navigator.clipboard.writeText(outbUrl);
      toast('Link copied', 'ok');
    } catch {
      toast(outbUrl, 'ok');
    }
  });
  window.addEventListener('popstate', () => {
    if (outbOpen) closeOutBrowser({ fromPop: true });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && outbOpen) {
      e.preventDefault();
      closeOutBrowser();
    }
  });
}

function openOutBrowser(url) {
  wireOutBrowser();
  const root = document.getElementById('outBrowser');
  const frame = document.getElementById('outbFrame');
  const host = document.getElementById('outbHost');
  if (!root || !frame) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  outbUrl = url;
  let label = url;
  try { label = new URL(url).hostname.replace(/^www\./, ''); } catch { /* keep raw */ }
  if (host) host.textContent = label;
  if (!outbOpen) {
    try { history.pushState({ msOutb: 1 }, '', location.href); outbPushed = true; }
    catch { outbPushed = false; }
  }
  outbOpen = true;
  document.body.classList.add('outb-open');
  root.hidden = false;
  frame.src = url;
  document.getElementById('outbClose')?.focus();
}

function closeOutBrowser({ fromPop } = {}) {
  if (!outbOpen) return;
  outbOpen = false;
  outbUrl = '';
  const root = document.getElementById('outBrowser');
  const frame = document.getElementById('outbFrame');
  const host = document.getElementById('outbHost');
  if (frame) frame.src = 'about:blank';
  if (host) host.textContent = '';
  if (root) root.hidden = true;
  document.body.classList.remove('outb-open');
  if (!fromPop && outbPushed) {
    outbPushed = false;
    try { history.back(); } catch { /* ignore */ }
  } else {
    outbPushed = false;
  }
}

async function tryCapacitorBrowser(url) {
  try {
    const B = window.Capacitor?.Plugins?.Browser;
    if (!B?.open) return false;
    await B.open({ url });
    return true;
  } catch { return false; }
}

/** Open an http(s) URL without navigating the Mothership window away. */
export function openOutbound(url) {
  let abs;
  try { abs = new URL(url, location.href); } catch { return; }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
  const href = abs.href;
  if (!stayInAppForLinks()) {
    // Desktop: a real tab. With noopener window.open always returns null (and the Electron
    // shell denies the window after handing the URL to the system browser), so null is
    // not "blocked" and must not also open the overlay.
    window.open(href, '_blank', 'noopener,noreferrer');
    return;
  }
  if (SIGNIN_HOSTS.test(abs.hostname)) { openOutsideApp(href); return; }
  tryCapacitorBrowser(href).then((ok) => { if (!ok) openOutBrowser(href); });
}

// Lenny's sites behind Google sign-in (src/google-signin.js in each worker). Google
// refuses to run inside a frame, so in the overlay they end on Google's 403; on a phone
// they go to the real browser instead.
const SIGNIN_HOSTS = /^(work-herald\.your_account\.workers\.dev|(w2|work|shelf|content|desk|soapbox|harvestinspo|ingestinspo|life)\.lennymadethat\.com|(hub|ads|content|myletter)\.agenthub\.com|accounts\.google\.com)$/i;
function openOutsideApp(href) {
  // Capacitor sends a navigation to any host outside server.url / allowNavigation to the
  // system browser, and the app stays where it was.
  if (isNativeShell()) { location.assign(href); return; }
  window.open(href, '_blank', 'noopener,noreferrer');
}

// Global click interceptor:
//  - file:// → PWA Files tab
//  - outbound http(s) (chat links, ↗ buttons) → in-app browser on phone / new tab on desktop
document.addEventListener('click', (e) => {
  const a = e.target.closest('a');
  if (!a || e.defaultPrevented) return;
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = a.getAttribute('href') || '';
  if (!href || href === '#' || href.startsWith('javascript:')) return;

  if (href.startsWith('file://') || href.startsWith('file:/')) {
    e.preventDefault();
    let filePath = href.replace(/^file:\/+/i, '');
    filePath = decodeURIComponent(filePath);
    try {
      const utf8Bytes = new TextEncoder().encode(filePath);
      const binaryString = Array.from(utf8Bytes).map(b => String.fromCharCode(b)).join('');
      const b64 = btoa(binaryString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      nav('files/' + b64);
    } catch (err) {
      console.error('Failed to encode path for nav:', err);
    }
    return;
  }

  // In-app hash routes / mailto / tel / download — leave alone
  if (href.startsWith('#') || href.startsWith('/#') || href.startsWith('mailto:') || href.startsWith('tel:') || a.hasAttribute('download')) {
    return;
  }

  let abs;
  try { abs = new URL(href, location.href); } catch { return; }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
  if (isInAppHref(abs) && a.target !== '_blank' && !a.classList.contains('chat-link')) return;
  e.preventDefault();
  openOutbound(abs.href);
});

window.addEventListener('hashchange', () => { if (outbOpen) closeOutBrowser(); });

boot();

