#!/usr/bin/env node
// U1/U3 — every importer of sessions.js / harvest.js / ingest.js / Inventory.js
// must use ONE identical specifier (same query string, or none) for a given
// module, so the browser resolves them to the same module instance (a `?v=`
// mismatch makes ES modules load twice, with two copies of any module-level
// state — e.g. a handler that registers itself once per module load fires
// twice). U3 extends the same rule to web/sw.js's SHELL cache list: every
// versioned specifier actually imported must have a matching SHELL entry,
// and SHELL must carry no stray variant nothing imports any more.
//
// Usage: node scripts/check-imports.mjs   (exits 0 on success, 1 + a report on failure)
'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_JS = path.join(ROOT, 'web', 'js');
const SW_PATH = path.join(ROOT, 'web', 'sw.js');

// The modules this check governs. Basenames only — the specifier's leading
// path (./x.js vs ../views/x.js) legitimately differs by importer location;
// what must match is the trailing filename + query string.
// carl-desk.js (2026-10-09) is imported by app.js, operator.js, talk.js and
// sessions.js: a second instance would split its light reader's state.
const TARGET_BASENAMES = ['app.js', 'sessions.js', 'harvest.js', 'ingest.js', 'Inventory.js', 'carl-desk.js', 'operator.js', 'talk.js'];
// Modules that live in web/js/ itself (the rest live in web/js/views/).
const TOP_LEVEL = new Set(['app.js', 'carl-desk.js']);

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...listJsFiles(p)); continue; }
    if (entry.isFile() && entry.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// Matches `from '...sessions.js'` / `from "...sessions.js?v=131"` — captures
// the specifier's tail (basename + optional query) for one target basename.
function importSpecifiersFor(basename, src) {
  const esc = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`from\\s+['"][^'"]*?\\/(${esc}(?:\\?[^'"]*)?)['"]`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  return out;
}

function main() {
  const problems = [];
  const files = listJsFiles(WEB_JS);
  const swSrc = fs.readFileSync(SW_PATH, 'utf8');

  // Parse SHELL as a JS array literal by eval-ish extraction — simplest and
  // safest without a bundler here: pull every quoted string in the SHELL[...]
  // block between `const SHELL = [` and its closing `];`.
  const shellMatch = swSrc.match(/const SHELL\s*=\s*\[([\s\S]*?)\];/);
  if (!shellMatch) { problems.push('sw.js: could not find `const SHELL = [ ... ];`'); }
  const shellEntries = shellMatch
    ? [...shellMatch[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2])
    : [];

  for (const basename of TARGET_BASENAMES) {
    // 1. Collect every importer's specifier tail for this module.
    const bySpecifier = new Map(); // specifier tail -> [ {file, line} ]
    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      const src = fs.readFileSync(file, 'utf8');
      for (const tail of importSpecifiersFor(basename, src)) {
        if (!bySpecifier.has(tail)) bySpecifier.set(tail, []);
        bySpecifier.get(tail).push(rel);
      }
    }
    if (basename === 'app.js') {
      const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
      for (const m of html.matchAll(/src=["']\/js\/(app\.js(?:\?[^"']*)?)["']/g)) {
        if (!bySpecifier.has(m[1])) bySpecifier.set(m[1], []);
        bySpecifier.get(m[1]).push('web/index.html');
      }
    }
    if (bySpecifier.size === 0) continue; // nothing imports this module — not this check's problem
    if (bySpecifier.size > 1) {
      const detail = [...bySpecifier.entries()]
        .map(([tail, importers]) => `    "${tail}" ← ${importers.join(', ')}`)
        .join('\n');
      problems.push(`U1: ${basename} is imported with ${bySpecifier.size} different specifiers (loads as separate module instances):\n${detail}`);
    }
    const canonicalTail = [...bySpecifier.keys()][0]; // only meaningful when size===1, checked above

    // 2. U3 — sw.js SHELL must carry exactly the imported specifier(s) for
    //    this module (as `/js/views/<tail>`), and no other variant.
    const prefix = TOP_LEVEL.has(basename) ? '/js/' : '/js/views/';
    const wantEntry = `${prefix}${canonicalTail}`;
    const shellVariants = shellEntries.filter(e => e.startsWith(prefix) && e.slice(prefix.length).split('?')[0] === basename);
    if (bySpecifier.size === 1) {
      if (!shellEntries.includes(wantEntry)) {
        problems.push(`U3: sw.js SHELL is missing "${wantEntry}" (the specifier every importer actually uses for ${basename})`);
      }
      const stray = shellVariants.filter((e) => e !== wantEntry);
      if (stray.length) {
        problems.push(`U3: sw.js SHELL carries stray ${basename} entr${stray.length > 1 ? 'ies' : 'y'} no importer uses: ${stray.join(', ')}`);
      }
    }
  }

  if (problems.length) {
    console.error('check-imports FAILED:\n');
    for (const p of problems) console.error(`- ${p}\n`);
    process.exit(1);
  }
  console.log(`check-imports OK — ${TARGET_BASENAMES.join(', ')} each load through one specifier, matched in sw.js SHELL.`);
  process.exit(0);
}

main();
