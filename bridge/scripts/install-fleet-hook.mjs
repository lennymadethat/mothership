#!/usr/bin/env node
// install-fleet-hook — add (or remove) the zero-token fleet event hook in the
// user's GLOBAL Claude Code settings (slice 3, plan §4; Q3 is Lenny's answer).
//
//   node bridge/scripts/install-fleet-hook.mjs --dry-run      # the diff Lenny reads for Q3
//   node bridge/scripts/install-fleet-hook.mjs                # install (backup + receipt first)
//   node bridge/scripts/install-fleet-hook.mjs --uninstall    # restore the backup byte for byte
//   flags: --settings <path> --node <path> --script <path> --receipt <path>
//
// Rules it keeps (measured 2026-10-02, CLI 2.1.288):
// - The file is 2-space JSON with LF and a trailing newline, so
//   JSON.stringify(obj, null, 2) + '\n' rewrites it without touching other lines.
//   If a round trip WOULD change other lines, the run says so before writing.
// - The three existing groups (UserPromptSubmit → toolbelt-radar, Stop and
//   Notification → claude-notify toasts) are never edited or reordered; ours is
//   a NEW group pushed at the end of each event's array.
// - Exec form (`command` + `args`, no shell) with async:true, so the hook never
//   blocks a turn, and timeout 5 s as a ceiling on a stuck child.
// - Nothing on stdout from the HOOK costs tokens; this installer is run by hand
//   and prints freely.
// Exit 0 = done (or nothing to do). Exit 2 = refused, with the reason by name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EVENTS = ['Stop', 'StopFailure', 'Notification', 'SessionStart', 'SessionEnd', 'UserPromptSubmit'];
export const MARK = 'fleet-event-hook.mjs';

const fwd = (p) => String(p).replace(/\\/g, '/');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function defaults() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return {
    settings: path.join(os.homedir(), '.claude', 'settings.json'),
    node: process.execPath,
    script: fwd(path.resolve(here, MARK)),
    receipt: path.join(os.homedir(), '.mothership', 'fleet-hook-install.json'),
  };
}

export function parseArgs(argv) {
  const o = { ...defaults(), dryRun: false, uninstall: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--uninstall') o.uninstall = true;
    else if (['--settings', '--node', '--script', '--receipt'].includes(a)) {
      const v = argv[++i];
      if (!v) throw refusal(`${a} needs a value`);
      o[a.slice(2)] = a === '--script' ? fwd(path.resolve(v)) : v;
    } else throw refusal(`unknown argument ${a}`);
  }
  return o;
}

function refusal(reason) { const e = new Error(reason); e.refusal = true; return e; }

// A hook object is ours when its args or command names the hook script.
export function isOurs(h) {
  if (!h || typeof h !== 'object') return false;
  const args = Array.isArray(h.args) ? h.args.join(' ') : '';
  return `${h.command || ''} ${args}`.includes(MARK);
}

// Read + parse, keeping what we need to write it back the way it came:
// a BOM and CRLF are preserved if present (Lenny's file has neither).
export function readSettings(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { throw refusal(`settings file unreadable: ${file} (${e.code || e.message})`); }
  let text = buf.toString('utf8');
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw refusal(`settings.json does not parse: ${e.message} — refusing to touch it`); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw refusal('settings.json is not a JSON object — refusing to touch it');
  if (obj.hooks !== undefined && (typeof obj.hooks !== 'object' || obj.hooks === null || Array.isArray(obj.hooks))) {
    throw refusal('settings.json "hooks" is not an object — refusing to touch it');
  }
  return { buf, text, obj, bom, eol };
}

export function serialize(obj, { bom, eol }) {
  let s = JSON.stringify(obj, null, 2) + '\n';
  if (eol === '\r\n') s = s.replace(/\n/g, '\r\n');
  return Buffer.from((bom ? '﻿' : '') + s, 'utf8');
}

export function planInstall(obj, { node, script }) {
  const next = structuredClone(obj);
  if (!next.hooks) next.hooks = {};
  const lines = [], created = [];
  for (const ev of EVENTS) {
    const cur = next.hooks[ev];
    if (cur !== undefined && !Array.isArray(cur)) throw refusal(`settings.json hooks.${ev} is not an array — refusing to touch it`);
    const groups = cur || [];
    const have = groups.some((g) => Array.isArray(g && g.hooks) && g.hooks.some(isOurs));
    if (have) { lines.push(`${ev}: already installed`); continue; }
    groups.push({ hooks: [{ type: 'command', command: node, args: [script], async: true, timeout: 5 }] });
    if (cur === undefined) created.push(ev);
    next.hooks[ev] = groups;
    lines.push(`${ev}: added`);
  }
  return { next, lines, created, added: lines.filter((l) => l.endsWith('added')).map((l) => l.split(':')[0]) };
}

// Surgical removal: our hook objects only. A group left empty goes. An event
// array left empty goes only when it LOST one of ours and install created it
// (receipt `created`; with no receipt, any array we emptied goes and one that
// was already empty, say `"PreToolUse": []`, stays). The hooks object goes
// only when it ends empty AND the receipt says it did not exist before install
// (`hadHooks: false`); with no receipt it stays.
export function planUninstall(obj, { created = null, hadHooks } = {}) {
  const next = structuredClone(obj);
  let removed = 0;
  const hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks) ? next.hooks : null;
  for (const ev of Object.keys(hooks || {})) {
    if (!Array.isArray(hooks[ev])) continue;
    const before = removed;
    const kept = [];
    for (const g of hooks[ev]) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const left = g.hooks.filter((h) => !isOurs(h));
      removed += g.hooks.length - left.length;
      if (left.length === g.hooks.length) kept.push(g);
      else if (left.length) kept.push({ ...g, hooks: left });
    }
    const lostOurs = removed > before;
    if (kept.length || !lostOurs || (Array.isArray(created) && !created.includes(ev))) hooks[ev] = kept;
    else delete hooks[ev];
  }
  if (hooks && removed && hadHooks === false && !Object.keys(hooks).length) delete next.hooks;
  return { next, removed };
}

// Minimal unified diff (LCS over lines). settings.json is ~100 lines, so the
// O(n·m) table is a few thousand cells — no dependency needed.
export function unifiedDiff(a, b, { from = 'a', to = 'b', context = 3 } = {}) {
  // A trailing newline ends the last line; it is not an empty extra line.
  const lines = (t) => { const x = t.replace(/\r\n/g, '\n').split('\n'); if (x.at(-1) === '') x.pop(); return x; };
  const A = lines(a), B = lines(b);
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { ops.push([' ', A[i], i, j]); i++; j++; }
    // Ties take the deletion first, so a changed line reads -old then +new.
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { ops.push(['-', A[i], i, j]); i++; }
    else { ops.push(['+', B[j], i, j]); j++; }
  }
  const changed = ops.map((o, k) => (o[0] !== ' ' ? k : -1)).filter((k) => k >= 0);
  if (!changed.length) return '';
  const out = [`--- ${from}`, `+++ ${to}`];
  let k = 0;
  while (k < changed.length) {
    let start = Math.max(0, changed[k] - context);
    let end = Math.min(ops.length - 1, changed[k] + context);
    while (k + 1 < changed.length && changed[k + 1] - context <= end + 1) { k++; end = Math.min(ops.length - 1, changed[k] + context); }
    const hunk = ops.slice(start, end + 1);
    const aStart = hunk[0][2], bStart = hunk[0][3];
    const aLen = hunk.filter((o) => o[0] !== '+').length, bLen = hunk.filter((o) => o[0] !== '-').length;
    out.push(`@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@`);
    for (const o of hunk) out.push(o[0] + o[1]);
    k++;
  }
  return out.join('\n') + '\n';
}

function stamp(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// tmp + rename, so a crash mid-write never leaves a half settings.json that
// every new session would fail to parse. On Windows a rename over a file that
// another process has open throws EPERM/EBUSY/EACCES, and on Workstation dozens of
// sessions read settings.json, so: 3 retries 50 ms apart, then the tmp is
// removed before the error goes up (no stray settings.json.tmp-NNNN left).
const RENAME_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
function writeAtomic(file, buf) {
  const tmp = `${file}.tmp-${process.pid}`;
  try { fs.writeFileSync(tmp, buf); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  for (let tries = 0; ; tries++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (RENAME_RETRY.has(e.code) && tries < 3) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); continue; }
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }
}

// The backup name carries the second; two writes in one second (tests) get a
// -2/-3 suffix instead of overwriting an earlier backup.
function backupPath(settings) {
  const base = `${settings}.bak-${stamp()}`;
  let p = base, n = 1;
  while (fs.existsSync(p)) p = `${base}-${++n}`;
  return p;
}

// A backup is clean when it holds no hook OBJECT of ours. A raw substring test
// is not enough: a permissions rule such as "Bash(node C:/x/fleet-event-hook.mjs:*)"
// names the script too, and pushed a plain install then uninstall off the
// byte-for-byte restore (reproduced in review, 2026-10-02).
export function backupIsClean(buf) {
  try {
    const b = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
    const h = b && typeof b.hooks === 'object' && b.hooks !== null ? b.hooks : {};
    return !Object.values(h).some((a) => Array.isArray(a) && a.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isOurs)));
  } catch { return false; }
}

function readReceipt(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function roundTripNote(cur) {
  const again = serialize(cur.obj, cur);
  if (again.equals(cur.buf)) return null;
  const extra = unifiedDiff(cur.buf.toString('utf8'), again.toString('utf8')).split('\n').filter((l) => /^[+-][^+-]/.test(l)).length;
  return `note: re-serializing would also reformat ${extra} other line(s) — the diff shows them`;
}

export function run(argv, out = (s) => process.stdout.write(s + '\n')) {
  const o = parseArgs(argv);
  const cur = readSettings(o.settings);

  if (o.uninstall) {
    const rcAny = readReceipt(o.receipt);
    // A receipt written for another settings file says nothing about this one:
    // it is neither used nor removed.
    const rc = rcAny && rcAny.settings && path.resolve(rcAny.settings) === path.resolve(o.settings) ? rcAny : null;
    const curSha = sha256(cur.buf);
    const hasBackup = !!(rc && rc.backup && fs.existsSync(rc.backup));
    // Restore only when nothing has touched the file since we wrote it AND the
    // backup itself is clean (an install over a partial install would back up
    // a file that already held some of our hooks).
    if (rc && rc.writtenSha256 === curSha && hasBackup) {
      const bk = fs.readFileSync(rc.backup);
      if (backupIsClean(bk)) {
        if (o.dryRun) {
          out(unifiedDiff(cur.buf.toString('utf8'), bk.toString('utf8'), { from: o.settings, to: `${o.settings} (restored from ${rc.backup})` }) || '(no change)');
          out(`would restore ${rc.backup} byte for byte and remove ${o.receipt}`);
          return 0;
        }
        writeAtomic(o.settings, bk);
        fs.rmSync(o.receipt, { force: true });
        out(`restored ${rc.backup} byte for byte`);
        return 0;
      }
    }
    const { next, removed } = planUninstall(cur.obj, rc ? { created: Array.isArray(rc.created) ? rc.created : null, hadHooks: rc.hadHooks } : {});
    if (!removed) { out('nothing to uninstall: no fleet hook objects in ' + o.settings); return 0; }
    const buf = serialize(next, cur);
    const why = !rcAny ? 'no install receipt'
      : !rc ? `the install receipt is for ${rcAny.settings}`
      : rc.writtenSha256 !== curSha ? 'settings changed since install'
      : !hasBackup ? 'backup missing'
      : 'the backup already held fleet hooks';
    const where = hasBackup ? `backup kept at ${rc.backup}` : rc && rc.backup ? `(backup missing: ${rc.backup})` : '(no backup on record)';
    if (o.dryRun) {
      out(unifiedDiff(cur.buf.toString('utf8'), buf.toString('utf8'), { from: o.settings, to: `${o.settings} (fleet hooks removed)` }));
      out(`would remove ${removed} fleet hook object(s) only (${why})`);
      return 0;
    }
    writeAtomic(o.settings, buf);
    if (rc) fs.rmSync(o.receipt, { force: true });
    out(`${why} — removed the fleet hook objects only (${removed}); ${where}`);
    return 0;
  }

  const { next, lines, added, created } = planInstall(cur.obj, o);
  const buf = serialize(next, cur);
  const note = added.length ? roundTripNote(cur) : null;
  if (o.dryRun) {
    out(unifiedDiff(cur.buf.toString('utf8'), buf.toString('utf8'), { from: o.settings, to: `${o.settings} (with fleet hook)` }) || '(no change)');
    for (const l of lines) out(l);
    if (note) out(note);
    out(added.length ? `would back up to ${o.settings}.bak-${stamp()}` : 'nothing to write');
    return 0;
  }
  for (const l of lines) out(l);
  if (!added.length) { out('nothing to write — no backup taken'); return 0; }
  if (note) out(note);
  const backup = backupPath(o.settings);
  fs.copyFileSync(o.settings, backup);
  if (!fs.readFileSync(backup).equals(cur.buf)) throw refusal(`backup ${backup} does not match the original bytes — refusing to write`);
  writeAtomic(o.settings, buf);
  fs.mkdirSync(path.dirname(o.receipt), { recursive: true });
  // created + hadHooks let a later partial uninstall drop exactly what install
  // made (empty event arrays, an empty hooks object) and nothing else.
  const receipt = { at: new Date().toISOString(), settings: o.settings, backup, writtenSha256: sha256(buf), node: o.node, script: o.script, events: added, created, hadHooks: cur.obj.hooks !== undefined };
  writeAtomic(o.receipt, Buffer.from(JSON.stringify(receipt, null, 2) + '\n'));
  out(`backup: ${backup}`);
  return 0;
}

// Only run when executed directly — importing this file (the test) runs nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = run(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`install-fleet-hook: ${e.refusal ? 'refused' : 'failed'}: ${e.message}\n`);
    process.exitCode = e.refusal ? 2 : 1;
  }
}
