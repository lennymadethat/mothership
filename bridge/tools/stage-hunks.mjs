#!/usr/bin/env node
// Filter a `git diff -U0` patch down to the hunks whose NEW-file line ranges
// fall inside the given ranges, so one session can stage its own edits to a
// file that also carries a sibling session's uncommitted hunks.
//
//   git diff -U0 -- bridge/bridge.js > bridge/data/_all.patch
//   node bridge/tools/stage-hunks.mjs bridge/data/_all.patch 1-3400,3600- > bridge/data/_mine.patch
//   git apply --cached --unidiff-zero bridge/data/_mine.patch
//
// Ranges: comma-separated `a-b` (inclusive, new-file numbering), `a-` = to end,
// `!a-b` = exclude (wins over include). Pure-deletion hunks (`+N,0`) count as
// sitting at line N. Output goes to stdout.
import fs from 'node:fs';

const [, , patchPath, rangeSpec = ''] = process.argv;
if (!patchPath) { console.error('usage: stage-hunks.mjs <patch> <ranges>'); process.exit(2); }
const inc = [], exc = [];
for (const raw of rangeSpec.split(',').map((s) => s.trim()).filter(Boolean)) {
  const neg = raw.startsWith('!');
  const [a, b] = raw.replace(/^!/, '').split('-');
  const lo = Number(a), hi = b === '' || b === undefined ? (b === '' ? Infinity : lo) : Number(b);
  (neg ? exc : inc).push([lo, hi]);
}
const within = (lo, hi, r) => lo >= r[0] && hi <= r[1];
const keep = (lo, hi) => {
  if (exc.some((r) => !(hi < r[0] || lo > r[1]))) return false;
  return inc.length === 0 || inc.some((r) => within(lo, hi, r));
};

const text = fs.readFileSync(patchPath, 'utf8');
const lines = text.split(/\r?\n/);
const out = [];
let header = [];
let inHunk = false, hunkKeep = false, kept = 0, dropped = 0;
for (const line of lines) {
  if (line.startsWith('diff --git')) { header = [line]; inHunk = false; continue; }
  if (!inHunk && (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ '))) { header.push(line); continue; }
  if (line.startsWith('@@')) {
    const m = /\+(\d+)(?:,(\d+))?/.exec(line);
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const lo = start, hi = count === 0 ? start : start + count - 1;
    hunkKeep = keep(lo, hi);
    inHunk = true;
    if (hunkKeep) { if (header.length) { out.push(...header); header = []; } out.push(line); kept++; }
    else dropped++;
    continue;
  }
  if (inHunk && hunkKeep) out.push(line);
}
process.stdout.write(out.join('\n') + (out.length ? '\n' : ''));
console.error(`[stage-hunks] kept ${kept} hunk(s), dropped ${dropped}`);
