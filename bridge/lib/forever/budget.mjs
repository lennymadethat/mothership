// budget.mjs — token accounting.
// estimate() is a chars/4 heuristic. Measured against real tokenizers this is
// typically within +/-15% for English prose (worse for code/JSON-heavy text,
// which runs denser). Adapters that have a real tokenizer may override per-call
// via usage.promptTokens/completionTokens later; the engine's budgeting itself
// always uses this heuristic so it never depends on a network round-trip to
// know how much room it has.
//
// Ported byte-for-byte from the forever-sessions prototype.
import fs from 'node:fs';
import path from 'node:path';

export function estimate(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/** Build a Receipt object. total is derived, never passed in. */
export function makeReceipt({ seq, frame, hot, warm, recall, ceiling, model }) {
  return { seq, frame, hot, warm, recall, total: frame + hot + warm + recall, ceiling, model };
}

/** Append one receipt line to sessions/<id>/receipts.jsonl. */
export function writeReceipt(dir, receipt) {
  const file = path.join(dir, 'receipts.jsonl');
  fs.appendFileSync(file, JSON.stringify(receipt) + '\n');
  return receipt;
}

export function truncateToTokens(text, maxTokens) {
  const maxChars = maxTokens * 4;
  if (!text || text.length <= maxChars) return text || '';
  return text.slice(0, maxChars) + '…';
}
