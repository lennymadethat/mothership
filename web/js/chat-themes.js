// ONE theme list for every chat (Lenny, 2026-10-22: "several new colour choices…
// from ONE shared theme list"). chat-skin.js reads it for the swatch row in
// Carl's, Fieldagent's and the agents' sidebars (page scheme, `v` tokens); app.js
// reads it for the session chats' Theme options and Settings → Chat look
// (bubble colours + the page vars, derived from the same `v`). Adding a theme
// here puts it in every picker at once; nothing else needs touching.
//
// `v` = bg page · side sidebar · raise composer/cards · raise2 a step up · user his
// bubble · them the agent's bubble · hover/sel row states · text/body/muted inks ·
// line/line2 rules · accent · send (+ its ink) · code (+ ink) · pre · link · ok.
// Every muted ink is chosen to read at 4.5:1 or better on its own page AND on
// his bubble beside it (the details column sits on both); the harness's
// `themes` scene measures that for each one.

export const THEMES = [
  // Muse (Lenny, 2026-10-22: "as identical to Muse as possible"): a light page,
  // his lines in warm tan on the right, the agent's in light grey on the left.
  // The default everywhere. `serif` = the reply face (Muse reads in one sans).
  { id: 'muse', label: 'Muse', light: true, emoji: '🫧', v: {
    bg: '#f6f6f7', side: '#efeff1', raise: '#ffffff', raise2: '#e9eaed', user: '#e8d3bd', them: '#e9eaed', hover: 'rgba(0,0,0,.05)', sel: 'rgba(0,0,0,.08)',
    text: '#1b1c1f', body: '#26282c', muted: '#5f6368', line: 'rgba(0,0,0,.08)', line2: 'rgba(0,0,0,.16)',
    accent: '#2f62c9', send: '#1b1c1f', 'send-ink': '#ffffff', code: 'rgba(0,0,0,.06)', 'code-ink': '#3b3f46', pre: '#eeeef0', link: '#2f62c9', ok: '#2f8a54',
    serif: "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif" } },
  { id: 'claude', label: 'Claude', light: false, emoji: '🟠', v: {
    bg: '#262624', side: '#1f1e1d', raise: '#30302e', raise2: '#3a3936', user: '#141413', hover: 'rgba(245,244,239,.06)', sel: 'rgba(245,244,239,.10)',
    text: '#f5f4ef', body: '#e8e6dc', muted: '#a29f95', line: 'rgba(222,220,209,.13)', line2: 'rgba(222,220,209,.24)',
    accent: '#d97757', send: '#b4532f', 'send-ink': '#ffffff', code: 'rgba(245,244,239,.08)', 'code-ink': '#f0a48a', pre: '#1b1b19', link: '#e4a58e', ok: '#8fd6a6' } },
  { id: 'paper', label: 'Paper', light: true, emoji: '📄', v: {
    bg: '#faf9f5', side: '#f0eee6', raise: '#ffffff', raise2: '#ebe9e1', user: '#efede5', hover: 'rgba(31,30,29,.05)', sel: 'rgba(31,30,29,.08)',
    text: '#1f1e1d', body: '#3d3a33', muted: '#67655d', line: 'rgba(31,30,29,.10)', line2: 'rgba(31,30,29,.19)',
    accent: '#c96442', send: '#b0532f', 'send-ink': '#ffffff', code: 'rgba(31,30,29,.06)', 'code-ink': '#ad4728', pre: '#f1efe8', link: '#a9532c', ok: '#2f8a54' } },
  { id: 'midnight', label: 'Midnight', light: false, emoji: '🌌', v: {
    bg: '#0f1420', side: '#0b0f19', raise: '#182033', raise2: '#1f2940', user: '#1c2638', hover: 'rgba(140,200,255,.07)', sel: 'rgba(140,200,255,.12)',
    text: '#eef3fb', body: '#d6deeb', muted: '#8b97ab', line: 'rgba(140,170,220,.13)', line2: 'rgba(140,170,220,.25)',
    accent: '#8cc8ff', send: '#5b9dff', 'send-ink': '#06101f', code: 'rgba(140,200,255,.10)', 'code-ink': '#a6d5ff', pre: '#0a0e16', link: '#8cc8ff', ok: '#57d9a3' } },
  { id: 'graphite', label: 'Graphite', light: false, emoji: '⬛', v: {
    bg: '#212121', side: '#171717', raise: '#2f2f2f', raise2: '#3a3a3a', user: '#303030', hover: 'rgba(255,255,255,.06)', sel: 'rgba(255,255,255,.10)',
    text: '#ececec', body: '#dcdcdc', muted: '#9b9b9b', line: 'rgba(255,255,255,.10)', line2: 'rgba(255,255,255,.19)',
    accent: '#f2f2f2', send: '#ececec', 'send-ink': '#171717', code: 'rgba(255,255,255,.08)', 'code-ink': '#f5f5f5', pre: '#171717', link: '#b9c4ff', ok: '#7fd99f' } },
  { id: 'forest', label: 'Forest', light: false, emoji: '🌲', v: {
    bg: '#16201a', side: '#101813', raise: '#203027', raise2: '#2a3b31', user: '#0c140f', hover: 'rgba(200,235,210,.06)', sel: 'rgba(200,235,210,.11)',
    text: '#eef5ef', body: '#d6e3d8', muted: '#93a597', line: 'rgba(190,225,200,.12)', line2: 'rgba(190,225,200,.23)',
    accent: '#7fcf96', send: '#4fa66a', 'send-ink': '#06120a', code: 'rgba(190,225,200,.09)', 'code-ink': '#a9e2b8', pre: '#0c140f', link: '#8fd9a6', ok: '#8fd6a6' } },
  // Meadow (Lenny 2026-10-20, in place of Plum): Paper's light look with green where Paper has clay.
  { id: 'meadow', label: 'Meadow', light: true, emoji: '🌿', v: {
    bg: '#f6f8f3', side: '#e9efe5', raise: '#ffffff', raise2: '#e2e9de', user: '#e6ede1', hover: 'rgba(24,40,28,.05)', sel: 'rgba(24,40,28,.08)',
    text: '#18221b', body: '#34413a', muted: '#5f6b63', line: 'rgba(24,40,28,.10)', line2: 'rgba(24,40,28,.19)',
    accent: '#3f8f5c', send: '#2e7d4f', 'send-ink': '#ffffff', code: 'rgba(24,40,28,.06)', 'code-ink': '#2c6e45', pre: '#edf2ea', link: '#2a7347', ok: '#2f8a54' } },

  // ── the 2026-10-22 additions: a mix of dark and light, a few bold accents ──
  // Dusk: indigo night, his bubble violet, lilac accent.
  { id: 'dusk', label: 'Dusk', light: false, emoji: '🌆', v: {
    bg: '#1b1a2e', side: '#15142a', raise: '#262543', raise2: '#302f52', user: '#3a2f5e', them: '#2a2948', hover: 'rgba(200,190,255,.07)', sel: 'rgba(200,190,255,.12)',
    text: '#f1eefc', body: '#dcd8f0', muted: '#aea9cc', line: 'rgba(200,190,255,.12)', line2: 'rgba(200,190,255,.24)',
    accent: '#b49cff', send: '#8b6cf6', 'send-ink': '#0f0c22', code: 'rgba(200,190,255,.10)', 'code-ink': '#cdbfff', pre: '#121126', link: '#c4b3ff', ok: '#7fd9a6' } },
  // Ocean: deep teal, aqua accent.
  { id: 'ocean', label: 'Ocean', light: false, emoji: '🌊', v: {
    bg: '#0d1f26', side: '#0a1a20', raise: '#163039', raise2: '#1d3b45', user: '#16424a', them: '#183741', hover: 'rgba(120,220,210,.07)', sel: 'rgba(120,220,210,.12)',
    text: '#ebf7f9', body: '#d2e6ea', muted: '#9bc0c8', line: 'rgba(120,220,210,.12)', line2: 'rgba(120,220,210,.24)',
    accent: '#4fd1c5', send: '#2bb3a6', 'send-ink': '#04201d', code: 'rgba(120,220,210,.10)', 'code-ink': '#9ee8df', pre: '#091519', link: '#7fe3d8', ok: '#6fdba0' } },
  // Magma: warm black with a bold orange-red accent.
  { id: 'magma', label: 'Magma', light: false, emoji: '🌋', v: {
    bg: '#1a1412', side: '#140f0d', raise: '#27201c', raise2: '#332a25', user: '#3d2a1f', them: '#2b231f', hover: 'rgba(255,160,120,.07)', sel: 'rgba(255,160,120,.12)',
    text: '#fbf3ee', body: '#e8ddd6', muted: '#b8a89e', line: 'rgba(255,200,170,.12)', line2: 'rgba(255,200,170,.24)',
    accent: '#ff7a45', send: '#ff7a45', 'send-ink': '#1d0e08', code: 'rgba(255,160,120,.10)', 'code-ink': '#ffb899', pre: '#110d0b', link: '#ffa07a', ok: '#8fd6a6' } },
  // Noir: true black (OLED) with an electric lime accent.
  { id: 'noir', label: 'Noir', light: false, emoji: '🖤', v: {
    bg: '#000000', side: '#050505', raise: '#121212', raise2: '#1c1c1c', user: '#1f2a10', them: '#171717', hover: 'rgba(255,255,255,.07)', sel: 'rgba(255,255,255,.12)',
    text: '#f4f4f4', body: '#e0e0e0', muted: '#a6a6a6', line: 'rgba(255,255,255,.11)', line2: 'rgba(255,255,255,.22)',
    accent: '#c6ff3d', send: '#b8f52a', 'send-ink': '#0b1200', code: 'rgba(198,255,61,.10)', 'code-ink': '#d9ff80', pre: '#0a0a0a', link: '#d2ff6a', ok: '#9cff8a' } },
  // Slate: cool blue-grey, sky accent.
  { id: 'slate', label: 'Slate', light: false, emoji: '🪨', v: {
    bg: '#1e242c', side: '#181d24', raise: '#2a323c', raise2: '#343d49', user: '#2f3f52', them: '#2c343f', hover: 'rgba(124,196,255,.07)', sel: 'rgba(124,196,255,.12)',
    text: '#eef2f7', body: '#d6dde6', muted: '#a8b4c3', line: 'rgba(124,196,255,.12)', line2: 'rgba(124,196,255,.24)',
    accent: '#7cc4ff', send: '#4ea4f5', 'send-ink': '#04131f', code: 'rgba(124,196,255,.10)', 'code-ink': '#a8d8ff', pre: '#141920', link: '#8fccff', ok: '#6fd9a3' } },
  // Rosé: a light blush page, raspberry accent.
  { id: 'rose', label: 'Rosé', light: true, emoji: '🌸', v: {
    bg: '#fbf4f6', side: '#f5e9ee', raise: '#ffffff', raise2: '#f0e1e7', user: '#f3cdd8', them: '#efe3e8', hover: 'rgba(60,20,35,.05)', sel: 'rgba(60,20,35,.08)',
    text: '#26171c', body: '#3d2a31', muted: '#5f4650', line: 'rgba(60,20,35,.10)', line2: 'rgba(60,20,35,.19)',
    accent: '#c2185b', send: '#b3164f', 'send-ink': '#ffffff', code: 'rgba(60,20,35,.06)', 'code-ink': '#9a1248', pre: '#f6e8ed', link: '#a8114a', ok: '#237544' } },
  // Sand: warm linen, terracotta accent.
  { id: 'sand', label: 'Sand', light: true, emoji: '🏜️', v: {
    bg: '#f7f1e8', side: '#efe6d8', raise: '#fffdf8', raise2: '#ebe1d2', user: '#e9d4b8', them: '#ece4d6', hover: 'rgba(60,40,20,.05)', sel: 'rgba(60,40,20,.08)',
    text: '#241c12', body: '#3b3225', muted: '#5c5042', line: 'rgba(60,40,20,.10)', line2: 'rgba(60,40,20,.19)',
    accent: '#9e4722', send: '#9e4722', 'send-ink': '#ffffff', code: 'rgba(60,40,20,.06)', 'code-ink': '#8d3f1c', pre: '#f1e9dc', link: '#8a3d1c', ok: '#237544' } },
  // Mint: a cool light green, teal accent.
  { id: 'mint', label: 'Mint', light: true, emoji: '🍃', v: {
    bg: '#f1f8f5', side: '#e4f0ea', raise: '#ffffff', raise2: '#dcebe3', user: '#cfeadd', them: '#e0ede6', hover: 'rgba(20,60,45,.05)', sel: 'rgba(20,60,45,.08)',
    text: '#15241d', body: '#2d3f36', muted: '#4a655a', line: 'rgba(20,60,45,.10)', line2: 'rgba(20,60,45,.19)',
    accent: '#0a6b53', send: '#0a6b53', 'send-ink': '#ffffff', code: 'rgba(20,60,45,.06)', 'code-ink': '#0b6b52', pre: '#e7f1ec', link: '#0a6450', ok: '#1f7f4e' } },
];

/* ── colour maths (the custom-theme derivation and the editor's contrast lines; first, because customThemes() below runs at module load and uses isHex) ── */
const HEX = /^#([0-9a-f]{6})$/i;
export const isHex = (x) => HEX.test(String(x || '').trim());
const toRgb = (hex) => { const n = parseInt(HEX.exec(String(hex).trim())[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const toHex = (r, g, b) => `#${[r, g, b].map((x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0')).join('')}`;
/** WCAG relative luminance of a #rrggbb colour. */
export function luminance(hex) {
  const [r, g, b] = toRgb(hex).map((c) => { const u = c / 255; return u <= 0.03928 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast between two #rrggbb colours (1 … 21); 0 when either is not a hex. */
export function contrastRatio(a, b) {
  if (!isHex(a) || !isHex(b)) return 0;
  const la = luminance(a); const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
/** `a` mixed toward `b` by t (0 … 1). */
export function mix(a, b, t) { const A = toRgb(a); const B = toRgb(b); return toHex(...A.map((x, i) => x + (B[i] - x) * t)); }
const alpha = (hex, a) => `rgba(${rgbOf(hex)},${a})`;
/** `ink` pulled toward `toward` until it reads at `min` on every ground (or as far as it goes). */
function readable(ink, grounds, toward, min = 4.5) {
  let c = ink;
  for (let i = 1; i <= 20 && grounds.some((g) => contrastRatio(c, g) < min); i++) c = mix(ink, toward, i / 20);
  return c;
}

/* ── his own themes (2026-10-22: "a Custom theme with a desktop control panel") ──
   Saved on this device under ms_chat_custom_themes as [{id:'cu-…', label, light,
   picks:{bg, them, user, text, accent, side}, v:{…the same tokens as above…}}].
   deriveTheme() turns the six picks into the full token set so a custom theme
   wears every rule a built-in one does; allThemes() is what every picker lists. */
const CUSTOM_KEY = 'ms_chat_custom_themes';
const MAX_CUSTOM = 24;
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const newCustomId = () => `cu-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let customs = null;
/** The custom themes saved on this device (read once, kept in step by the writers below). */
export function customThemes() {
  if (customs) return customs;
  try {
    const a = JSON.parse(lsGet(CUSTOM_KEY) || '[]');
    customs = Array.isArray(a) ? a.filter((t) => t && /^cu-[a-z0-9]+$/.test(String(t.id)) && t.v && isHex(t.v.bg) && isHex(t.v.text) && isHex(t.v.accent)).map((t) => ({ ...t, custom: true, emoji: '🎨' })) : [];
  } catch { customs = []; }
  return customs;
}
/** Every theme a picker lists: the built-in ones, then his own. */
export const allThemes = () => [...THEMES, ...customThemes()];
/** A live set: saving or deleting a custom theme keeps it current. */
export const THEME_IDS = new Set(allThemes().map((t) => t.id));
export const themeById = (id) => allThemes().find((t) => t.id === id) || null;
export const isCustomId = (id) => /^cu-/.test(String(id || ''));
function writeCustoms(list, detail) {
  customs = list;
  lsSet(CUSTOM_KEY, JSON.stringify(list));
  THEME_IDS.clear(); allThemes().forEach((t) => THEME_IDS.add(t.id));
  try { applyAppTheme(); } catch { /* no document */ }   // an app theme that was just deleted falls back to the default navy
  try { document.dispatchEvent(new CustomEvent('mu-themes-changed', { detail })); } catch { /* no document */ }
}
/** Save (new or replaced by id). Throws past MAX_CUSTOM. Returns the stored theme. */
export function saveCustomTheme(theme) {
  const cur = customThemes();
  const i = cur.findIndex((x) => x.id === theme.id);
  if (i < 0 && cur.length >= MAX_CUSTOM) throw new Error(`Up to ${MAX_CUSTOM} custom themes on a device`);
  const t = { id: theme.id || newCustomId(), label: String(theme.label || '').trim().slice(0, 40) || 'Custom', light: !!theme.light, custom: true, emoji: '🎨', picks: { ...theme.picks }, v: { ...theme.v } };
  const list = cur.slice();
  if (i >= 0) list[i] = t; else list.push(t);
  writeCustoms(list, { kind: 'save', id: t.id });
  return t;
}
export function renameCustomTheme(id, label) {
  const name = String(label || '').trim().slice(0, 40);
  if (!name) return null;
  const list = customThemes().map((t) => (t.id === id ? { ...t, label: name } : t));
  if (!list.some((t) => t.id === id)) return null;
  writeCustoms(list, { kind: 'rename', id });
  return list.find((t) => t.id === id);
}
export function deleteCustomTheme(id) {
  const list = customThemes().filter((t) => t.id !== id);
  if (list.length === customThemes().length) return false;
  writeCustoms(list, { kind: 'delete', id });
  return true;
}

/** The slots the editor shows, in order; `side` is the one he may leave to the derivation. */
export const CUSTOM_SLOTS = [
  { k: 'bg', label: 'Background', hint: 'the page behind the chat' },
  { k: 'them', label: "Agent's bubble", hint: 'their replies' },
  { k: 'user', label: 'Your bubble', hint: 'your own lines' },
  { k: 'text', label: 'Text', hint: 'the words' },
  { k: 'accent', label: 'Accent', hint: 'the send button, links, the ring' },
  { k: 'side', label: 'Sidebar', hint: 'the menu beside the chat' },
];
/**
 * Six picks → a whole theme. Light or dark follows the background; every
 * derived ink (small print, links, the send button's words) is pulled toward
 * the text colour until it reads at 4.5:1 where it can.
 */
export function deriveTheme(picks, { id, label } = {}) {
  const p = {};
  CUSTOM_SLOTS.forEach(({ k }) => { if (isHex(picks[k])) p[k] = String(picks[k]).trim().toLowerCase(); });
  if (!p.bg || !p.text || !p.accent) throw new Error('a background, a text colour and an accent are needed');
  const light = luminance(p.bg) > 0.35;
  const far = light ? '#000000' : '#ffffff';
  const side = p.side || mix(p.bg, '#000000', light ? 0.03 : 0.18);
  const raise = light ? mix(p.bg, '#ffffff', 0.7) : mix(p.bg, '#ffffff', 0.05);
  const raise2 = light ? mix(p.bg, '#000000', 0.05) : mix(p.bg, '#ffffff', 0.1);
  const them = p.them || raise2;
  const user = p.user || (light ? mix(p.accent, '#ffffff', 0.75) : mix(p.accent, p.bg, 0.65));
  const text = p.text;
  const body = mix(text, p.bg, 0.08);
  const muted = readable(mix(text, p.bg, light ? 0.5 : 0.42), [p.bg, user, them, side, raise], text);
  const link = readable(p.accent, [p.bg, them, user], text);
  const sendInk = contrastRatio('#ffffff', p.accent) >= contrastRatio('#0b0b0b', p.accent) ? '#ffffff' : '#0b0b0b';
  const ok = readable(light ? '#2f8a54' : '#8fd6a6', [p.bg], text);
  const v = {
    bg: p.bg, side, raise, raise2, user, them, hover: alpha(far, light ? 0.05 : 0.07), sel: alpha(far, light ? 0.08 : 0.12),
    text, body, muted, line: alpha(far, light ? 0.1 : 0.12), line2: alpha(far, light ? 0.19 : 0.24),
    accent: p.accent, send: p.accent, 'send-ink': sendInk, code: alpha(p.accent, 0.1), 'code-ink': link,
    pre: mix(p.bg, '#000000', light ? 0.04 : 0.3), link, ok,
    serif: "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",   // a custom theme reads in Muse's one sans, not the older serif reply face
  };
  return { id: id || newCustomId(), label: label || 'Custom', light, custom: true, emoji: '🎨', picks: { bg: p.bg, them, user, text, accent: p.accent, side }, v };
}
/** The pairs that must read: what, ink, ground, the ratio, and whether it clears 4.5:1. */
export function contrastReport(v) {
  return [
    ['Text on the page', v.text, v.bg],
    ['Text in your bubble', v.text, v.user],
    ["Text in the agent's bubble", v.body, v.them],
    ['Small print on the page', v.muted, v.bg],
    ['Words on the send button', v['send-ink'], v.send],
    ['Links on the page', v.link, v.bg],
    ['Text on the sidebar', v.text, v.side],
  ].map(([what, ink, ground]) => { const r = contrastRatio(ink, ground); return { what, ink, ground, ratio: Math.round(r * 10) / 10, ok: r >= 4.5 }; });
}

/** "#rrggbb" → "r,g,b" for rgba() vars; anything else passes through. */
export function rgbOf(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '0,0,0';
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

/** The session-chat bubble pack for a shared theme (what app.js's CHAT_THEMES carries). */
// (a custom theme carries `custom: true`; app.js keeps it in the same list)
export function bubblesOf(t) {
  const v = t.v;
  return {
    id: t.id, name: t.label, emoji: t.emoji || '🎨', light: !!t.light, shared: true, custom: !!t.custom,
    desc: t.custom ? `${t.light ? 'Light' : 'Dark'} page · your own colours` : `${t.light ? 'Light' : 'Dark'} page · the ${t.label} look on the whole chat`,
    userBg: v.user, userBorder: 'transparent', userText: v.text, userGlow: 'none',
    aiBg: v.them || v.raise2, aiBorder: 'transparent', aiText: v.body, aiGlow: 'none',
  };
}

/**
 * The page vars a session chat (.chat[data-chat-theme=<id>]) takes from a
 * shared theme — the whole chat wears the look, not just the bubbles. Muse's
 * values match the hand-written block app.css carried before this list existed.
 */
export function sessionVarsOf(t) {
  const v = t.v;
  return {
    '--bg': v.bg, '--bg2': v.side, '--surface': v.raise, '--surface2': v.raise2, '--line': v.line, '--text': v.text, '--muted': v.muted,
    '--primary': v.accent, '--primary-dim': `rgba(${rgbOf(v.accent)},.12)`, '--mu-muted': v.muted, '--mu-bg-rgb': rgbOf(v.bg), '--mu-line2': v.line2,
    '--mu-link': v.link, '--mu-pre': v.pre, '--mu-code': v.code, '--mu-code-ink': v['code-ink'], '--mu-send': v.send, '--mu-send-ink': v['send-ink'],
    '--mu-user': v.user, '--mu-them': v.them || v.raise2, 'color-scheme': t.light ? 'light' : 'dark',
  };
}
/* ── the APP theme (Lenny, 2026-10-22: "recolour the WHOLE Mothership … through one set of CSS
   colour variables so no page is left behind"). The pick (ms_app_theme, '' = the default navy) is
   painted as the design-system vars on <html> — --bg, --bg2, --surface, --surface2, --line, --text,
   --muted, --primary, --primary-dim — which every page already reads; app.css carries a few
   html[data-app-theme] overrides for chrome that was hard-coded (the body gradient, the top and
   bottom bars, badges). ms_chat_follow_app ('1', the default) makes the chat scheme and the
   session default theme follow it; off, chats keep their own picks. ── */
export const APP_KEY = 'ms_app_theme';
export const FOLLOW_KEY = 'ms_chat_follow_app';
/** The app theme's id, or '' for the default navy (a deleted or unknown id reads as ''). */
export const appThemeId = () => { const v = lsGet(APP_KEY); return v && themeById(v) ? v : ''; };
/** Do chats follow the app theme? (on by default) */
export const followApp = () => lsGet(FOLLOW_KEY) !== '0';
/** The chat theme every chat should wear when it follows the app theme, else null. */
export const followedThemeId = () => (followApp() ? appThemeId() : '') || null;
export function appThemeVars(t) {
  const v = t.v;
  // (--app-text / --app-muted repeat the inks under names no page redefines: the Board's .wt-view uses --text for a FONT)
  return { '--bg': v.bg, '--bg2': v.side, '--surface': v.raise, '--surface2': v.raise2, '--line': v.line, '--text': v.text, '--muted': v.muted, '--primary': v.accent, '--primary-dim': `rgba(${rgbOf(v.accent)},.14)`, '--app-text': v.text, '--app-muted': v.muted, '--app-line2': v.line2 };
}
const APP_VAR_KEYS = ['--bg', '--bg2', '--surface', '--surface2', '--line', '--text', '--muted', '--primary', '--primary-dim', '--app-text', '--app-muted', '--app-line2'];
/** Paint (or clear) the app theme on <html>. Returns the theme or null. */
export function applyAppTheme() {
  const root = document.documentElement;
  const t = themeById(appThemeId());
  APP_VAR_KEYS.forEach((k) => root.style.removeProperty(k));
  if (!t) { delete root.dataset.appTheme; delete root.dataset.appLight; return null; }
  Object.entries(appThemeVars(t)).forEach(([k, val]) => root.style.setProperty(k, val));
  root.dataset.appTheme = t.id;
  if (t.light) root.dataset.appLight = ''; else delete root.dataset.appLight;
  return t;
}
export function setAppTheme(id) {
  lsSet(APP_KEY, themeById(id) ? id : '');
  applyAppTheme();
  try { document.dispatchEvent(new CustomEvent('mu-app-theme', { detail: { id: appThemeId(), follow: followApp() } })); } catch { /* no document */ }
}
export function setFollowApp(on) {
  lsSet(FOLLOW_KEY, on ? '1' : '0');
  try { document.dispatchEvent(new CustomEvent('mu-app-theme', { detail: { id: appThemeId(), follow: !!on } })); } catch { /* no document */ }
}

export function sessionThemeCss() {
  return allThemes().map((t) => {
    const vars = Object.entries(sessionVarsOf(t)).map(([k, val]) => `${k}: ${val};`).join(' ');
    return `.chat[data-chat-theme="${t.id}"], #view:has(> .chat[data-chat-theme="${t.id}"]) { ${vars} }`;
  }).join('\n');
}
