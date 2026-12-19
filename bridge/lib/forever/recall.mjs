// recall.mjs — memory over the whole session life.
// A dependency-free BM25-flavored lexical scorer. The index is built
// incrementally in memory as events/summaries are indexed (O(1) amortized per
// call) — search() never touches disk, so RECALL never contributes to
// "reading the full log" regardless of how old the session gets.
// search(query, budgetTokens) is the swap point for embeddings later
// (Lenny's stack has bge-m3 in the vault index) — not wired up here.
//
// Ported byte-for-byte from the forever-sessions prototype.
import { estimate } from './budget.mjs';

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'to', 'of', 'and', 'in', 'on',
  'for', 'it', 'this', 'that', 'we', 'i', 'you', 'be', 'as', 'at', 'with',
]);

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export class Recall {
  constructor() {
    this.docs = new Map(); // key -> {text, ts, terms, len, label}
    this.df = new Map(); // term -> doc freq
    this.totalLen = 0;
  }

  /** Index a raw turn or a compactor summary. key must be unique. */
  index(key, text, ts, label) {
    const terms = tokenize(text);
    this.docs.set(key, { text, ts, terms, len: terms.length, label });
    const seen = new Set();
    for (const t of terms) {
      if (seen.has(t)) continue;
      seen.add(t);
      this.df.set(t, (this.df.get(t) || 0) + 1);
    }
    this.totalLen += terms.length;
  }

  /** Top-k snippets (score > 0 only — recall is conditional, not always-on). */
  search(query, budgetTokens, excludeKeys = new Set()) {
    const qTerms = [...new Set(tokenize(query))];
    if (!qTerms.length || !this.docs.size) return [];
    const N = this.docs.size;
    const avgdl = this.totalLen / N || 1;
    const k1 = 1.5;
    const b = 0.75;

    const scored = [];
    for (const [key, doc] of this.docs) {
      if (excludeKeys.has(key)) continue;
      const tf = new Map();
      for (const t of doc.terms) tf.set(t, (tf.get(t) || 0) + 1);
      let score = 0;
      for (const qt of qTerms) {
        const f = tf.get(qt) || 0;
        if (!f) continue;
        const df = this.df.get(qt) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * doc.len) / avgdl));
      }
      if (score > 0) scored.push({ key, score, doc });
    }
    scored.sort((a, b2) => b2.score - a.score);

    const results = [];
    let used = 0;
    for (const s of scored) {
      const snippet = `[${s.doc.label}, ${s.doc.ts}] ${s.doc.text}`;
      const tok = estimate(snippet);
      if (used + tok > budgetTokens) continue; // greedy: skip, keep trying smaller hits
      results.push({ key: s.key, score: s.score, text: snippet });
      used += tok;
      if (used >= budgetTokens) break;
    }
    return results;
  }
}
