'use strict';
// Local single-writer queue. The supervisor owns process exclusivity. A job
// that had started at a crash is held for review, never blindly replayed.
// 1.9.121 (2026-10-28): a held request never blocks the conversation behind it
// (one failed turn used to freeze a card: every later message sat `waiting`
// forever). A plain failure is final, because the chat already shows its error
// and Lenny resends by typing; capacity holds retry themselves on a timer.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const TERMINAL = new Set(['completed', 'cancelled', 'failed']);
const HELD = new Set(['uncertain', 'capacity']);
const STATES = new Set(['waiting', 'started', ...TERMINAL, ...HELD]);

function openQueue(file, { io = fs, now = Date.now, maxActive = 8, leaseMs = 120000 } = {}) {
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 32) throw Error('Queue concurrency must be between 1 and 32');
  if (!Number.isFinite(leaseMs) || leaseMs < 1000) throw Error('Invalid queue lease duration');
  const owner = `${process.pid}:${crypto.randomUUID()}`;
  let state = { version: 1, records: [] };
  try {
    state = JSON.parse(io.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (state.version !== 1 || !Array.isArray(state.records)
      || state.records.some(r => !r.id || !r.key || typeof r.prompt !== 'string' || !STATES.has(r.state))) throw Error('invalid queue shape');
    const ids = state.records.map(r => r.key + '\0' + r.id);
    if (new Set(ids).size !== ids.length) throw Error('duplicate queue identity');
  } catch (e) {
    if (e.code !== 'ENOENT') throw Error('Queue unreadable; retained on disk, refusing new work: ' + e.message);
  }
  const queues = Object.create(null);
  const refresh = () => {
    for (const key of Object.keys(queues)) delete queues[key];
    for (const r of state.records) if (!TERMINAL.has(r.state) && r.state !== 'started') (queues[r.key] ||= []).push({ ...r });
  };
  const save = next => {
    io.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    let fd;
    try {
      fd = io.openSync(temp, 'w');
      io.writeFileSync(fd, JSON.stringify(next));
      io.fsyncSync(fd); io.closeSync(fd); fd = undefined;
      io.renameSync(temp, file);
    } catch (e) {
      if (fd !== undefined) try { io.closeSync(fd); } catch {}
      try { io.unlinkSync(temp); } catch {}
      throw e;
    }
    state = next; refresh();
  };
  const change = fn => {
    const next = structuredClone(state); const result = fn(next.records);
    save(next); return structuredClone(result);
  };
  const find = (rows, key, id) => {
    const record = rows.find(r => r.key === key && r.id === id);
    if (!record) throw Error('not in queue'); return record;
  };
  const fingerprint = r => crypto.createHash('sha256').update(JSON.stringify([r.prompt, r.model || null, r.attachments || []])).digest('hex');
  refresh();
  if (state.records.some(r => r.state === 'started')) change(rows => {
    for (const r of rows) if (r.state === 'started') Object.assign(r, { state: 'uncertain', reason: 'Interrupted by restart. Check prior results before retrying; external actions may have completed.', updatedAt: now() });
  });
  return {
    queues,
    hasCapacity: () => state.records.filter(r => r.state === 'started').length < maxActive,
    pendingKeys: () => [...new Set(state.records.filter(r => r.state === 'waiting').map(r => r.key))],
    has: key => state.records.some(r => r.key === key),
    active: key => structuredClone(state.records.find(r => r.key === key && r.state === 'started') || null),
    get: (key, id) => structuredClone(state.records.find(r => r.key === key && r.id === id) || null),
    accept(key, item) {
      if (!key || !item.id || typeof item.prompt !== 'string' || !item.prompt.trim()) throw Error('Invalid queue request');
      const old = state.records.find(r => r.key === key && r.id === item.id);
      if (old) {
        if (old.fingerprint !== fingerprint(item)) throw Error('Request identity already belongs to different work');
        return { duplicate: true, record: structuredClone(old) };
      }
      return change(rows => {
        const record = { ...item, key, fingerprint: fingerprint(item), state: 'waiting', acceptedAt: now(), updatedAt: now() };
        rows.push(record); return { duplicate: false, record };
      });
    },
    claim(key) {
      if (state.records.filter(r => r.state === 'started').length >= maxActive) return null;
      if (state.records.some(r => r.key === key && r.state === 'started')) return null;
      const first = state.records.find(r => r.key === key && r.state === 'waiting');
      if (!first) return null;
      return change(rows => Object.assign(find(rows, key, first.id), { state: 'started', startedAt: now(), updatedAt: now(),
        lease: { owner, id: crypto.randomUUID(), heartbeatAt: now(), expiresAt: now() + leaseMs } }));
    },
    maintain(isLive) {
      // Elapsed time alone never means a live child may be replayed. The bridge
      // supplies its current runner/reservation observation for each active key.
      if (typeof isLive !== 'function') throw Error('Live runner observation is required');
      const active = state.records.filter(r => r.state === 'started');
      const live = new Map(active.map(r => [r.key, isLive(r.key) === true]));
      const due = active.filter(r => live.get(r.key) || !r.lease || r.lease.expiresAt <= now());
      if (!due.length) return [];
      return change(rows => {
        const held = [];
        for (const record of due) {
          const r = find(rows, record.key, record.id);
          if (r.lease?.owner !== owner) throw Error('Queue lease belongs to another writer');
          if (live.get(r.key)) Object.assign(r.lease, { heartbeatAt: now(), expiresAt: now() + leaseMs });
          else {
            Object.assign(r, { state: 'uncertain', reason: 'Runner disappeared without a completion receipt. Check prior results before retrying; external actions may have completed.', updatedAt: now() });
            held.push(r.key);
          }
        }
        return held;
      });
    },
    // A capacity hold goes back in line by itself once `afterMs` has passed
    // since it was held, at most `maxTries` times; then it stays for Lenny.
    requeueCapacity(afterMs, maxTries = 6) {
      const due = state.records.filter(r => r.state === 'capacity' && (r.autoRetries || 0) < maxTries && now() - (r.updatedAt || 0) >= afterMs);
      if (!due.length) return [];
      return change(rows => due.map(d => {
        const r = find(rows, d.key, d.id);
        Object.assign(r, { state: 'waiting', reason: null, lease: null, autoRetries: (r.autoRetries || 0) + 1, updatedAt: now() });
        return r.key;
      }));
    },
    finish(key, id, outcome, reason) {
      if (!['completed', 'failed', 'capacity', 'uncertain'].includes(outcome)) throw Error('Invalid queue outcome');
      return change(rows => {
        const r = find(rows, key, id);
        if (TERMINAL.has(r.state)) return r;
        if (r.state !== 'started') throw Error('Only active work may finish');
        return Object.assign(r, { state: outcome, reason: reason || null, updatedAt: now() });
      });
    },
    retry(key, id, { reviewed = false } = {}) {
      return change(rows => {
        const r = find(rows, key, id);
        if (!HELD.has(r.state)) throw Error('Only retained work can be retried');
        if (r.state === 'uncertain' && !reviewed) throw Error('Review previous external actions before retrying interrupted work');
        Object.assign(r, { state: 'waiting', reason: null, lease: null, updatedAt: now() }); return r;
      });
    },
    edit(key, id, prompt, model) {
      return change(rows => {
        const r = find(rows, key, id);
        if (r.state === 'started' || TERMINAL.has(r.state)) throw Error('Active or finished work cannot be edited');
        if (typeof prompt !== 'string' || !prompt.trim()) throw Error('empty prompt');
        r.prompt = prompt.slice(0, 100000); if (model !== undefined) r.model = model;
        r.fingerprint = fingerprint(r); r.updatedAt = now(); return r;
      });
    },
    cancel(key, id) {
      return change(rows => {
        const r = find(rows, key, id);
        if (r.state === 'started') throw Error('Active work is protected; stop its runner first');
        r.state = 'cancelled'; r.updatedAt = now(); return r;
      });
    },
    clear(key, { includeActive = false } = {}) {
      return change(rows => {
        for (const r of rows) if (r.key === key && !TERMINAL.has(r.state) && (includeActive || r.state !== 'started')) Object.assign(r, { state: 'cancelled', updatedAt: now() });
      });
    },
  };
}
module.exports = { openQueue };
