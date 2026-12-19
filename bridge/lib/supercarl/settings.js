'use strict';
// SuperCARL settings (2026-10-15): Lenny's switches, kept in
// bridge/data/supercarl/settings.json (an Update never touches data/).
// Every field has a default, so a missing or broken file means defaults.

const DEFAULTS = Object.freeze({
  notify: { enabled: true },
  // CARL wakes when a worker he spawned finishes. The caps bound the cost:
  // a wake is one CARL turn on his subscription helm (never a paid key).
  wake: { enabled: true, maxPerHour: 6, maxPerDay: 30, maxChain: 3, debounceMs: 20_000 },
  // Off by default: Lenny asked for notices "at any time".
  quietHours: { enabled: false, start: 22, end: 7 },
  touchHours: 6,       // a session he messaged in this window counts as one he is working with
  repeatHours: 6,      // the same summary from the same source is not sent twice in this window
  telegram: 'fallback', // 'fallback' (only when no phone took the push) | 'always' | 'off'
  muted: {},           // sourceId -> true | untilMs
  // 2026-10-16 (Lenny, after Fieldagent's every reply reached Telegram): a session
  // he messaged in the last `activeMinutes` is a live conversation and never
  // gets a "finished" notice. Sessions he chats with default to 'decisions'
  // (only decisions, permission prompts, failures); 'all' adds one notice when
  // work of `longRunMinutes`+ finishes while he is away. Workers stay 'all'.
  activeMinutes: 10,
  longRunMinutes: 3,
  chatMode: 'decisions',
  voice: 'marcus',     // Voice Factory voice the inbox's audio pills speak in
  modes: {},           // sourceId | 'name:<lower name>' -> 'all' | 'decisions'
});

const VOICE_RE = /^[a-z][a-z0-9_]{0,39}$/i;
const clampInt = (v, lo, hi, d) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** Merge a stored or patched object over the defaults, validating every field. */
function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULTS;
  const n = r.notify || {}, w = r.wake || {}, q = r.quietHours || {};
  const muted = {};
  if (r.muted && typeof r.muted === 'object') {
    for (const [k, v] of Object.entries(r.muted).slice(0, 200)) {
      if (typeof k !== 'string' || !k || k.length > 200) continue;
      if (v === true || (Number.isFinite(Number(v)) && Number(v) > 0)) muted[k] = v === true ? true : Number(v);
    }
  }
  const modes = {};
  if (r.modes && typeof r.modes === 'object') {
    for (const [k, v] of Object.entries(r.modes).slice(0, 200)) {
      if (typeof k === 'string' && k && k.length <= 200 && (v === 'all' || v === 'decisions')) modes[k] = v;
    }
  }
  return {
    notify: { enabled: n.enabled !== false },
    wake: {
      enabled: w.enabled !== false,
      maxPerHour: clampInt(w.maxPerHour, 0, 30, d.wake.maxPerHour),
      maxPerDay: clampInt(w.maxPerDay, 0, 200, d.wake.maxPerDay),
      maxChain: clampInt(w.maxChain, 1, 10, d.wake.maxChain),
      debounceMs: clampInt(w.debounceMs, 0, 300_000, d.wake.debounceMs),
    },
    quietHours: { enabled: q.enabled === true, start: clampInt(q.start, 0, 23, d.quietHours.start), end: clampInt(q.end, 0, 23, d.quietHours.end) },
    touchHours: clampInt(r.touchHours, 1, 72, d.touchHours),
    repeatHours: clampInt(r.repeatHours, 0, 72, d.repeatHours),
    telegram: ['fallback', 'always', 'off'].includes(r.telegram) ? r.telegram : d.telegram,
    muted,
    activeMinutes: clampInt(r.activeMinutes, 1, 120, d.activeMinutes),
    longRunMinutes: clampInt(r.longRunMinutes, 0, 120, d.longRunMinutes),
    chatMode: r.chatMode === 'all' ? 'all' : 'decisions',
    voice: typeof r.voice === 'string' && VOICE_RE.test(r.voice) ? r.voice : d.voice,
    modes,
  };
}

/** Deep-merge a patch from the phone onto the current settings (only known keys). */
function applyPatch(cur, patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const next = JSON.parse(JSON.stringify(cur));
  for (const k of ['notify', 'wake', 'quietHours']) if (p[k] && typeof p[k] === 'object') Object.assign(next[k], p[k]);
  for (const k of ['touchHours', 'repeatHours', 'telegram', 'activeMinutes', 'longRunMinutes', 'chatMode', 'voice']) if (p[k] !== undefined) next[k] = p[k];
  if (p.modes && typeof p.modes === 'object') {
    for (const [k, v] of Object.entries(p.modes)) {
      if (v === null || v === false) delete next.modes[k];
      else next.modes[k] = v;
    }
  }
  if (p.muted && typeof p.muted === 'object') {
    for (const [k, v] of Object.entries(p.muted)) {
      if (v === null || v === false || v === 0) delete next.muted[k];
      else next.muted[k] = v;
    }
  }
  return normalize(next);
}

module.exports = { DEFAULTS, VOICE_RE, normalize, applyPatch };
