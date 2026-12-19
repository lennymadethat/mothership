'use strict';
// The workers CARL spawned himself (2026-10-22). fleet.spawn through the MCP
// door (caller 'operator') records each worker it started here: a card by its
// key, a bg worker by its native sessionId. Two operator verbs read it:
//   fleet.close — CARL may close his OWN idle workers without Lenny's words;
//                 anything else needs Lenny's newest desk message naming it.
//   card.model  — CARL may change the model / effort of his OWN cards only.
// A worker Lenny spawned from the phone is never in here, even when it went
// through the same spawner.
//
// The file is data/fleet/carl-workers.json, written atomically (tmp + rename).
// An unreadable file reads as "owns nothing" (fail closed: CARL then needs
// Lenny's words for every close and may change no card's model).
//
// Ownership is of ONE worker instance, never of a name or key: a closed entry
// owns nothing, and a card entry carries the card's own `created` stamp
// (session.create sets it), which must equal the live card's (instanceOf) —
// a card deleted on the phone and later re-made under the same key is not
// CARL's. An entry with a stamp and no way to read the live one owns nothing.
const fs = require('fs');
const path = require('path');

const KEY_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

function createCarlWorkers({ file, now = Date.now, log = () => {}, instanceOf = null } = {}) {
  if (!file) throw new Error('carl-workers: file required');

  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return j && typeof j === 'object' && j.workers && typeof j.workers === 'object' ? j : { workers: {} };
    } catch { return { workers: {} }; }
  }
  function write(j) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(j, null, 2));
      fs.renameSync(tmp, file);
      return true;
    } catch (e) { log(`[carl-workers] not written: ${e.message}`); return false; }
  }

  // record({lane:'card', key} | {lane:'bg', sessionId}, facts) -> boolean
  function record(id, facts = {}) {
    const k = idOf(id);
    if (!k) return false;
    const j = read();
    j.workers[k] = {
      lane: id.lane, name: facts.name || null, repo: facts.repo || null, provider: facts.provider || null,
      opId: facts.opId || null, spawnedAt: new Date(now()).toISOString(),
      ...(facts.instance != null ? { instance: String(facts.instance) } : {}),
    };
    return write(j);
  }
  function owns(id) {
    const k = idOf(id);
    if (!k) return false;
    const w = read().workers[k];
    if (!w || typeof w !== 'object' || w.closedAt) return false;
    // A bg worker's sessionId is a fresh UUID: unique to that one session. A
    // card key can be reused, so a card entry without its stamp owns nothing.
    if (w.instance == null) return w.lane === 'bg';
    let live = null;
    try { live = typeof instanceOf === 'function' ? instanceOf(id) : null; } catch { live = null; }
    return live != null && String(live) === w.instance;
  }
  function get(id) {
    const k = idOf(id);
    return k ? read().workers[k] || null : null;
  }
  // After a close: the record says when, so the row stays as history.
  function markClosed(id, facts = {}) {
    const k = idOf(id);
    if (!k) return false;
    const j = read();
    if (!j.workers[k]) return false;
    j.workers[k] = { ...j.workers[k], closedAt: new Date(now()).toISOString(), closeHow: facts.how || null };
    return write(j);
  }
  function list() { return read().workers; }
  return { record, owns, get, markClosed, list };
}

// card -> 'card:<key>', bg -> 'bg:<sessionId>'; anything else -> null.
function idOf(id) {
  if (!id || typeof id !== 'object') return null;
  if (id.lane === 'card' && KEY_RE.test(String(id.key || ''))) return `card:${id.key}`;
  if (id.lane === 'bg' && KEY_RE.test(String(id.sessionId || ''))) return `bg:${id.sessionId}`;
  return null;
}

module.exports = { createCarlWorkers, idOf };
