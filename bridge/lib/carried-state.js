'use strict';
// Carried-state truncation at boundaries (v1.9.19, fresh-eyes #9).
//
// The wrap's <state> ledger and <brief> used to be cut with a bare
// .slice(0, N) — mid-sentence, mid-word, sometimes mid-URL — and that torn
// tail was re-sent on every later re-prime. Now a budget is spread over the
// ledger's headings and each section is cut at a LINE boundary, so what is
// carried is always whole lines under intact headings, with a marker naming
// how much was trimmed. Budgets are in tokens (≈ chars / 4).

const CHARS_PER_TOKEN = 4;
const tokensOf = (s) => Math.ceil(String(s || '').length / CHARS_PER_TOKEN);

// A heading line: markdown (#…), bold (**PLANS**), an ALL-CAPS label line
// ("OPEN TODOS", "KEY FILES/PATHS:"), or a short Title: label on its own line.
const HEADING_RE = /^\s*(?:#{1,6}\s+\S.*|\*\*[^*\n]{2,60}\*\*:?\s*|[A-Z][A-Z0-9 /&()_-]{2,60}:?\s*|[A-Z][A-Za-z0-9 /&()_-]{2,40}:)\s*$/;

function splitSections(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let cur = { heading: null, lines: [] };
  for (const line of lines) {
    if (HEADING_RE.test(line) && line.trim()) {
      if (cur.heading != null || cur.lines.some((l) => l.trim())) sections.push(cur);
      cur = { heading: line, lines: [] };
    } else {
      cur.lines.push(line);
    }
  }
  sections.push(cur);
  return sections;
}

// Keep whole lines from the top of a section until its token budget is hit.
// Never splits a line. Returns { lines, trimmed } where trimmed = lines dropped.
function cutLines(lines, budgetTokens) {
  const out = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length; i++) {
    const t = tokensOf(lines[i]) + (lines[i] ? 0 : 0) + 0.25; // newline
    if (used + t > budgetTokens && out.length) break;
    if (used + t > budgetTokens && !out.length) break; // even the first line is too big: keep nothing
    out.push(lines[i]);
    used += t;
  }
  // Drop trailing blank lines of the kept block.
  while (out.length && !out[out.length - 1].trim()) out.pop();
  const trimmed = lines.slice(i).filter((l) => l.trim()).length;
  return { lines: out, trimmed };
}

// Spread budgetTokens across sections (water-filling: a short section's
// unused share flows to the long ones), cut each at line boundaries.
function truncateByHeadings(text, budgetTokens, { label = 'trimmed at rollover' } = {}) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!src) return '';
  if (tokensOf(src) <= budgetTokens) return src;
  const sections = splitSections(src);
  const need = sections.map((s) => tokensOf(s.heading || '') + s.lines.reduce((a, l) => a + tokensOf(l) + 0.25, 0));
  // Headings are always kept; their cost — and a marker line per section —
  // comes off the top before the body budget is spread.
  const MARKER_TOKENS = 10;
  const headingCost = sections.reduce((a, s) => a + (s.heading ? tokensOf(s.heading) + 0.25 : 0), 0);
  let pool = Math.max(0, budgetTokens - headingCost - sections.length * MARKER_TOKENS);
  const share = new Array(sections.length).fill(0);
  let open = sections.map((_, i) => i);
  // Water-fill: give every open section an equal slice; sections that need
  // less release the difference; repeat until nothing changes.
  while (open.length && pool > 0) {
    const slice = pool / open.length;
    let released = 0;
    const still = [];
    for (const i of open) {
      const bodyNeed = need[i] - (sections[i].heading ? tokensOf(sections[i].heading) + 0.25 : 0);
      if (bodyNeed <= share[i] + slice) { released += share[i] + slice - bodyNeed; share[i] = bodyNeed; }
      else { share[i] += slice; still.push(i); }
    }
    pool = released;
    if (still.length === open.length) break; // nobody released anything: done
    open = still;
  }
  const kept = sections.map((s, i) => cutLines(s.lines, share[i]));
  const build = () => {
    const out = [];
    sections.forEach((s, i) => {
      if (s.heading != null) out.push(s.heading);
      out.push(...kept[i].lines);
      const n = kept[i].trimmed;
      if (n) out.push(`… [${n} line${n === 1 ? '' : 's'} ${label}]`);
      if (i < sections.length - 1) out.push('');
    });
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  };
  let result = build();
  // Safety: if rounding left us over, take one whole line at a time from the
  // section holding the most body — headings and every other section stay.
  let guard = 10_000;
  while (tokensOf(result) > budgetTokens && guard-- > 0) {
    let big = -1;
    for (let i = 0; i < kept.length; i++) if (kept[i].lines.length && (big < 0 || kept[i].lines.length > kept[big].lines.length)) big = i;
    if (big < 0) break;
    const dropped = kept[big].lines.pop();
    if (dropped && dropped.trim()) kept[big].trimmed += 1;
    while (kept[big].lines.length && !kept[big].lines[kept[big].lines.length - 1].trim()) kept[big].lines.pop();
    result = build();
  }
  return result;
}

module.exports = { truncateByHeadings, splitSections, tokensOf, HEADING_RE };
