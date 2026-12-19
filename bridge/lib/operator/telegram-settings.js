'use strict';
// CARL's Telegram settings (2026-10-23, Lenny: "a Telegram settings section
// for CARL"). One small JSON file on the bridge, data/operator/telegram-settings.json,
// written by the Mothership's sidebar (bridge verbs telegram.settings /
// telegram.settings.set) and read LIVE by telegram.js on every decision — a
// flip takes effect on the next message, no restart. Never holds a secret.
//
//   enabled      false = the bot neither sends nor answers; an inbound message
//                gets one short "paused" line and is not passed to CARL
//   replyStyle   'summary' (the plain-English block + a line pointing at the
//                Mothership) | 'both' (the block, then the rest: the 1.9.56
//                behaviour) | 'one' (block, a divider, the rest, as one text,
//                still chunked at ~3800)
//   stamp        the "answered in … · cost" footer on/off
//   mirror       copy desk exchanges into the chat (1.9.90 mirrorDesk) on/off
//   attachments  accept photos / files / voice / audio / video on/off
//   formatting   send **bold**, `code` and fences as Telegram HTML (parse_mode),
//                everything else escaped; plain text when Telegram refuses it

const fs = require('fs');
const path = require('path');

const STYLES = Object.freeze(['summary', 'both', 'one']);
const DEFAULTS = Object.freeze({ enabled: true, replyStyle: 'both', stamp: true, mirror: true, attachments: true, formatting: false });
const BOOLS = Object.freeze(['enabled', 'stamp', 'mirror', 'attachments', 'formatting']);

/** Any parsed object -> a full, valid settings object (unknown keys dropped). Pure. */
function normalise(j) {
  const s = { ...DEFAULTS };
  if (!j || typeof j !== 'object') return s;
  for (const k of BOOLS) if (typeof j[k] === 'boolean') s[k] = j[k];
  if (STYLES.includes(j.replyStyle)) s.replyStyle = j.replyStyle;
  return s;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * The store. get() re-reads the file only when its mtime/size moved (cheap to
 * call per message); an unreadable or broken file reads as the defaults.
 * set(patch) validates every key and refuses by name; a valid patch is
 * written atomically and returned as the whole new settings object.
 */
function createTelegramSettings({ file, readFile = (p) => fs.readFileSync(p, 'utf8'), writeFile = writeAtomic, stat = (p) => fs.statSync(p), now = () => Date.now() } = {}) {
  if (!file) throw new Error('telegram-settings: a file path is required');
  let cache = null;
  let stamp = null;
  function get() {
    let st = null;
    try { st = stat(file); } catch { cache = { ...DEFAULTS }; stamp = 'none'; return { ...cache }; }
    const key = `${st.mtimeMs}:${st.size}`;
    if (cache && stamp === key) return { ...cache };
    try { cache = normalise(JSON.parse(readFile(file))); } catch { cache = { ...DEFAULTS }; }
    stamp = key;
    return { ...cache };
  }
  function set(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, status: 'refused', reason: 'patch must be an object of settings' };
    const next = get();
    for (const [k, v] of Object.entries(patch)) {
      if (BOOLS.includes(k)) {
        if (typeof v !== 'boolean') return { ok: false, status: 'refused', reason: `${k} must be true or false` };
        next[k] = v;
      } else if (k === 'replyStyle') {
        if (!STYLES.includes(v)) return { ok: false, status: 'refused', reason: `replyStyle must be one of ${STYLES.join(', ')}` };
        next[k] = v;
      } else return { ok: false, status: 'refused', reason: `unknown Telegram setting: ${String(k).slice(0, 40)}` };
    }
    try { writeFile(file, `${JSON.stringify({ v: 1, ...next, savedAt: new Date(now()).toISOString() }, null, 2)}\n`); } catch (e) {
      return { ok: false, status: 'error', reason: `settings not written: ${(e && (e.code || e.message)) || 'error'}` };
    }
    cache = null;
    return { ok: true, status: 'done', reason: null, settings: get() };
  }
  return { get, set, file };
}

module.exports = { createTelegramSettings, normalise, DEFAULTS, STYLES };
