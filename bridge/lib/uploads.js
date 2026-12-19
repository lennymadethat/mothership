'use strict';
/* ---- uploads/ naming + size rules (one home, 2026-10-22) ----

   Files that reach a chat as attachments land in `bridge/data/uploads`. Two
   doors write there: the phone/desktop app (upload.begin/chunk/end over the
   WS, bridge.js) and CARL's Telegram lane (lib/operator/telegram.js). Both
   use THIS module for the name and the cap, so a file has the same rules
   whichever door it came through. Pure apart from fs reads of the folder. */

const fs = require('fs');
const path = require('path');

const MAX_UPLOAD = 200 * 1024 * 1024;
const TOO_LARGE = 'file too large (200 MB cap)';

// Strip separators/devices, no dot-only names, Windows reserved names → 'file'.
function safeUploadName(raw) {
  let name = path.basename(String(raw || 'file')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 120);
  if (!name || /^\.+$/.test(name) || /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\..*)?$/i.test(name)) name = 'file';
  return name;
}

/**
 * The destination for `rawName` inside `dir`: sanitized, never outside the
 * folder, `-2`, `-3`… on a collision. Creates `dir`. -> {ok, path} | {ok:false, error}.
 */
function uploadDest(dir, rawName, { exists = fs.existsSync } = {}) {
  const name = safeUploadName(rawName);
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let dest = path.join(dir, name);
  if (!path.resolve(dest).startsWith(path.resolve(dir) + path.sep)) return { ok: false, error: 'bad name' };
  for (let n = 2; exists(dest); n++) dest = path.join(dir, `${base}-${n}${ext}`);
  return { ok: true, path: dest };
}

// The block every chat door puts before the message text (web sessions.js / carl-desk.js).
const ATTACH_HEAD = '[Attached files — uploaded to this machine, read them from these paths:';
const NO_TEXT = 'Take a look at the attached file(s).';
function attachText(paths, text) {
  const t = String(text == null ? '' : text).trim() || NO_TEXT;
  if (!paths || !paths.length) return t;
  return `${ATTACH_HEAD}\n${paths.map((p) => `- ${p}`).join('\n')}]\n\n${t}`;
}

module.exports = { MAX_UPLOAD, TOO_LARGE, safeUploadName, uploadDest, attachText, ATTACH_HEAD, NO_TEXT };
