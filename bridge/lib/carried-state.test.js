'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { truncateByHeadings, splitSections, tokensOf } = require('./carried-state');

const HEADINGS = ['PLANS', 'OPEN TODOS', 'DECISIONS', 'KEY FILES/PATHS', 'POINTERS', 'DEAD ENDS'];

// A realistic 20k-char ledger: six headings, long bullet lines with URLs and
// full stops, so any mid-line cut would be visible.
function bigState(charsTarget = 20_000) {
  const out = [];
  const perHeading = Math.ceil(charsTarget / HEADINGS.length / 120);
  for (const h of HEADINGS) {
    out.push(h);
    for (let i = 0; i < perHeading; i++) {
      out.push(`- ${h.toLowerCase()} item ${i}: a complete sentence that ends properly, with a path C:\\Users\\operator\\Documents\\x${i}.js and https://example.com/${h.replace(/\W/g, '')}/${i} inside it. as of part 3`);
    }
    out.push('');
  }
  return out.join('\n');
}

test('a 20k-char state is cut per heading, at line boundaries, never mid-sentence', () => {
  const src = bigState(20_000);
  assert.ok(src.length >= 20_000);
  const srcLines = new Set(src.split('\n').map((l) => l.trim()).filter(Boolean));
  const budget = 3500; // = the old 14,000-char cap, in tokens
  const out = truncateByHeadings(src, budget);
  assert.ok(tokensOf(out) <= budget, `tokens ${tokensOf(out)} > ${budget}`);
  assert.ok(out.length <= 14_000 + 20, `chars ${out.length}`);
  for (const h of HEADINGS) assert.ok(out.split('\n').includes(h), `heading ${h} kept`);
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (/^… \[\d+ lines? trimmed at rollover\]$/.test(t)) continue;
    assert.ok(srcLines.has(t), `line is a whole source line: ${t.slice(0, 60)}`);
  }
  assert.ok(/trimmed at rollover/.test(out), 'marker present');
  // Every section kept SOME body: budget spread across headings, not first-heading-wins.
  const sections = splitSections(out);
  for (const s of sections) if (s.heading) assert.ok(s.lines.some((l) => /item \d+/.test(l)), `${s.heading} kept body`);
});

test('under budget: returned unchanged (trimmed of outer whitespace only)', () => {
  const s = 'PLANS\n- one\n\nOPEN TODOS\n- two';
  assert.equal(truncateByHeadings(s + '\n\n', 1000), s);
  assert.equal(truncateByHeadings('', 100), '');
  assert.equal(truncateByHeadings(null, 100), '');
});

test('a short section releases its share to the long ones', () => {
  const short = 'PLANS\n- only line';
  const long = 'OPEN TODOS\n' + Array.from({ length: 200 }, (_, i) => `- todo ${i} is a full sentence.`).join('\n');
  const out = truncateByHeadings(`${short}\n\n${long}`, 400);
  assert.ok(out.includes('- only line'));
  const todos = (out.match(/- todo \d+/g) || []).length;
  assert.ok(todos > 30, `long section got the released share (${todos})`);
  assert.ok(tokensOf(out) <= 400);
});

test('headings are recognised in markdown, bold, caps and Title: forms', () => {
  const s = '## Plans\n- a\n**Open Todos**\n- b\nDECISIONS:\n- c\nKey Files:\n- d\nplain text line\n- e';
  const secs = splitSections(s);
  assert.deepEqual(secs.map((x) => x.heading), ['## Plans', '**Open Todos**', 'DECISIONS:', 'Key Files:']);
  assert.deepEqual(secs[3].lines, ['- d', 'plain text line', '- e']);
});

test('headingless text is still cut at a line boundary', () => {
  const s = Array.from({ length: 100 }, (_, i) => `Sentence number ${i} ends here.`).join('\n');
  const out = truncateByHeadings(s, 50);
  assert.ok(tokensOf(out) <= 50);
  for (const l of out.split('\n')) assert.ok(/^Sentence number \d+ ends here\.$|^… \[/.test(l), l);
});
