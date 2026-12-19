// store.mjs — append-only truth for one session.
// log.jsonl is NEVER rewritten. All reads go through an in-memory byte-offset
// index built once at load, so lastN()/readRange() seek directly instead of
// scanning the file — this is what keeps buildContext's log reads O(1) w.r.t.
// session age (see store.stats.logEventsRead, sampled by the demo).
//
// Ported byte-for-byte from the forever-sessions prototype (fresh-eyes Phase 1,
// SPEC.md) into the Mothership bridge as bridge/lib/forever/store.mjs. Caller
// supplies `dir` — the runner passes bridge/data/forever/<sessionKey>/.
import fs from 'node:fs';
import path from 'node:path';

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.logPath = path.join(dir, 'log.jsonl');
    this.summariesPath = path.join(dir, 'summaries.json');
    this.charterPath = path.join(dir, 'charter.json');
    this.metaPath = path.join(dir, 'meta.json');
    if (!fs.existsSync(this.logPath)) fs.writeFileSync(this.logPath, '');

    this.stats = { logEventsRead: 0, indexRebuilds: 0 };
    this.index = []; // [{seq, offset, length}], one-time scan at load
    this._endOffset = 0;
    this._rebuildIndex();
  }

  _rebuildIndex() {
    const raw = fs.readFileSync(this.logPath, 'utf8');
    this.stats.indexRebuilds += 1;
    let offset = 0;
    if (raw.length) {
      const parts = raw.split('\n');
      // BUGFIX (found via bridge/lib/forever/spine.js's restart path —
      // the first caller to ever construct a Store against a PRE-EXISTING
      // non-empty log; every prior in-process caller only ever built the
      // index once against an empty file, then tracked _endOffset purely
      // incrementally via append(), so this never fired before): String
      // split('\n') on content ending in '\n' (every append() write ends
      // in one) always yields a trailing empty string that is NOT a real
      // line — the byte for that final '\n' already belongs to the
      // preceding line's own recorded length. The old code treated EVERY
      // empty split result as "a blank line worth one newline byte",
      // which counted that trailing artifact too and left _endOffset (and
      // every index offset appended afterward, in this same run) off by
      // one past the true end of file — corrupting later _readEntries()
      // byte-range reads (lastN/readRange) with a torn JSON.parse. A
      // genuine mid-file blank line (i < parts.length-1) still counts.
      for (let i = 0; i < parts.length; i += 1) {
        const line = parts[i];
        if (line === '') {
          if (i < parts.length - 1) offset += Buffer.byteLength('\n', 'utf8');
          continue;
        }
        const len = Buffer.byteLength(line + '\n', 'utf8');
        const evt = JSON.parse(line);
        this.index.push({ seq: evt.seq, offset, length: len });
        offset += len;
      }
    }
    this._endOffset = offset;
  }

  /** Append an event; seq/ts are assigned here. Returns the full event. */
  append(partial) {
    const seq = this.index.length + 1;
    const event = {
      seq,
      ts: partial.ts || new Date().toISOString(),
      role: partial.role,
      text: partial.text,
      tokens: partial.tokens,
    };
    const line = JSON.stringify(event) + '\n';
    const buf = Buffer.from(line, 'utf8');
    fs.appendFileSync(this.logPath, buf);
    this.index.push({ seq, offset: this._endOffset, length: buf.length });
    this._endOffset += buf.length;
    return event;
  }

  /** Crash-safety: fsync once per turn, not per event. */
  fsync() {
    const fd = fs.openSync(this.logPath, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  _readEntries(entries) {
    if (!entries.length) return [];
    const fd = fs.openSync(this.logPath, 'r');
    try {
      const out = [];
      for (const e of entries) {
        const buf = Buffer.alloc(e.length);
        fs.readSync(fd, buf, 0, e.length, e.offset);
        out.push(JSON.parse(buf.toString('utf8')));
      }
      this.stats.logEventsRead += entries.length;
      return out;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Bounded read: exactly the last n events (or fewer), by direct seek. */
  lastN(n) {
    const entries = this.index.slice(-n);
    return this._readEntries(entries);
  }

  /** Bounded read: events with fromSeq <= seq <= toSeq (toSeq default = end). */
  readRange(fromSeq, toSeq = Infinity) {
    const entries = this.index.filter((e) => e.seq >= fromSeq && e.seq <= toSeq);
    return this._readEntries(entries);
  }

  get length() {
    return this.index.length;
  }

  // summaries.json: { entries: [{level, coversSeq:[a,b], text, superseded}] }.
  // "superseded" entries have been rolled up into a higher level and are
  // excluded from WARM's candidate pool (recursive ladder — see compactor.mjs).
  getSummaries() {
    return readJson(this.summariesPath, { entries: [] });
  }
  putSummaries(obj) {
    writeJson(this.summariesPath, obj);
  }

  /** All level-1 (segment) summaries — a convenience view over getSummaries(). */
  allSegments() {
    return this.getSummaries().entries.filter((e) => e.level === 1);
  }

  getCharter() {
    return readJson(this.charterPath, { entries: [] });
  }
  putCharter(obj) {
    writeJson(this.charterPath, obj);
  }

  getMeta() {
    return readJson(this.metaPath, {});
  }
  putMeta(obj) {
    writeJson(this.metaPath, obj);
  }
}
