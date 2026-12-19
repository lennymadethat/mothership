// Fleet event hook — one Claude Code hook event → one JSONL line. Zero tokens.
//
// Installed (by install-fleet-hook.mjs, only on Lenny's word) as an async
// command hook on Stop / StopFailure / Notification / SessionStart /
// SessionEnd / UserPromptSubmit. UserPromptSubmit + SessionStart stdout is
// injected into the session's context, so a single printed byte costs tokens
// in every session on the box: this script NEVER writes to stdout, not even
// on error, and always exits 0. No network, no bridge code, no transcript.
// lib/fleet/events.js tails the folder; this side only appends.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = path.join(os.homedir(), '.mothership', 'fleet-events');
const STOP_CAP = 16 * 1024;   // last_assistant_message kept up to 16 K chars
const PROMPT_CAP = 4 * 1024;  // prompt kept up to 4 K chars
const RAW_CAP = 2 * 1024;     // unparseable stdin kept up to 2 KB

function localDay(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readStdin() {
  // readFileSync(0) reads a pipe to EOF. Windows reports a closed/empty pipe
  // as an 'EOF' error and a missing stdin as EBADF/EINVAL — all mean "nothing".
  // Any other failure is named on stderr (never stdout) and still yields a
  // record, so a hook that fired with a broken pipe leaves a trace.
  try { return fs.readFileSync(0); } catch (e) {
    const code = e && e.code;
    if (code !== 'EOF' && code !== 'EBADF' && code !== 'EINVAL' && code !== 'EAGAIN') {
      try { process.stderr.write(`fleet-event-hook: stdin read failed: ${code || (e && e.message) || e}\n`); } catch { /* nothing left to say it on */ }
    }
    return Buffer.alloc(0);
  }
}

function cap(payload, key, max) {
  if (typeof payload[key] === 'string' && payload[key].length > max) {
    let s = payload[key].slice(0, max);
    // A cut that lands between the halves of a surrogate pair would leave a
    // lone high surrogate (an emoji is two UTF-16 units): drop it.
    if (s.length && s.charCodeAt(s.length - 1) >= 0xD800 && s.charCodeAt(s.length - 1) <= 0xDBFF) s = s.slice(0, -1);
    payload[key] = s;
    payload[`${key}_truncated`] = true;
  }
}

try {
  const buf = readStdin();
  // An empty stdin still gets a line: plan §4 gates (a)/(b) ask whether the
  // hook FIRED in a run mode, and the modes are undocumented — a fire with no
  // payload is evidence, an absent line is not. events.js counts it unattributed.
  {
    // A UTF-8 BOM in front of the JSON would otherwise turn a real Stop into a
    // raw record and the session into "nothing heard yet".
    const text = buf.toString('utf8').replace(/^﻿/, '');
    let payload;
    try { payload = JSON.parse(text); } catch { payload = null; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      payload = { raw: buf.subarray(0, RAW_CAP).toString('utf8') };
    }
    cap(payload, 'last_assistant_message', STOP_CAP);
    cap(payload, 'prompt', PROMPT_CAP);
    const now = new Date();
    const record = {
      v: 1, at: now.toISOString(), ms: now.getTime(), ppid: process.ppid, pid: process.pid,
      event: typeof payload.hook_event_name === 'string' ? payload.hook_event_name : null,
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : null,
      payload,
    };
    const i = process.argv.indexOf('--file');
    const file = i > 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : path.join(DIR, `${localDay(now)}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // One writeSync on an O_APPEND fd per record: the OS appends the whole
    // buffer at the current end, so two hooks finishing together never interleave.
    const fd = fs.openSync(file, 'a');
    try { fs.writeSync(fd, Buffer.from(JSON.stringify(record) + '\n', 'utf8')); } finally { fs.closeSync(fd); }
  }
} catch (err) {
  try { process.stderr.write(`fleet-event-hook: ${err && err.message ? err.message : err}\n`); } catch { /* nothing left to say it on */ }
}
process.exitCode = 0;
