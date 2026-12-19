'use strict';
// Tests for the measurement ladder. The invariant every one of these protects:
// a reading may be LOW, never HIGH. Over-counting is what fired 203 false
// rollovers; under-counting only defers to the helm's own compaction.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const src = require('./ctx-sources');

/* --- a throwaway HOME with real files, so probes are exercised for real --- */
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxsrc-'));
  return {
    dir,
    write(rel, body) {
      const f = path.join(dir, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      return f;
    },
    cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } },
  };
}

describe('token dialects', () => {
  it('anthropic ADDS cache (its cache fields are disjoint from input)', () => {
    assert.equal(src.DIALECTS.anthropic({
      input_tokens: 1000, cache_read_input_tokens: 90000, cache_creation_input_tokens: 5000,
    }), 96000);
  });

  it('gemini does NOT add cached — it is already inside the prompt count', () => {
    // Real gemini-cli row: total 14356 = input 14142 + output 51 + thoughts 163.
    // cached 8091 is nowhere in that sum, so adding it inflates by 57%.
    assert.equal(src.DIALECTS.gemini({ tokens: { input: 14142, cached: 8091, output: 51 } }), 14142);
    assert.equal(src.DIALECTS.gemini({ promptTokenCount: 5000, cachedContentTokenCount: 4000 }), 5000);
  });

  it('openai does NOT add cached_tokens', () => {
    assert.equal(src.DIALECTS.openai({ prompt_tokens: 8000, cached_tokens: 7000 }), 8000);
  });

  it('opencode reads both its sqlite shape and its flattened done-event shape', () => {
    assert.equal(src.DIALECTS.opencode({ tokens: { input: 19899, cache: { read: 100, write: 1 } } }), 20000);
    assert.equal(src.DIALECTS.opencode({ input_tokens: 19899, cache_read_input_tokens: 101 }), 20000);
  });

  it('unknown dialect takes the LOWEST defensible reading', () => {
    // A cache field we cannot prove is disjoint is never added.
    assert.equal(src.fillUnknown({ prompt_tokens: 100, cached_tokens: 90 }), 100);
    assert.equal(src.fillUnknown({ promptTokenCount: 250, cachedContentTokenCount: 200 }), 250);
    // ...but the Anthropic shape is documented disjoint, so it does add.
    assert.equal(src.fillUnknown({ input_tokens: 10, cache_read_input_tokens: 90 }), 100);
    assert.equal(src.fillUnknown(null), 0);
    assert.equal(src.fillUnknown({}), 0);
  });
});

describe('window clamp — a reading bigger than the model cannot be real', () => {
  it('discards an over-window reading rather than rolling on it', () => {
    assert.equal(src.clampToWindow({ used: 900000, total: 900000 }, 200000), null);
  });
  it('keeps a reading inside the window', () => {
    assert.deepEqual(src.clampToWindow({ used: 150000, total: 150000 }, 200000),
      { used: 150000, total: 150000 });
  });
  it('allows a little slop for reporting jitter', () => {
    assert.ok(src.clampToWindow({ used: 204000, total: 204000 }, 200000));
    assert.equal(src.clampToWindow({ used: 260000, total: 260000 }, 200000), null);
  });
  it('with no window known, passes through', () => {
    assert.ok(src.clampToWindow({ used: 900000, total: 900000 }, 0));
  });
});

describe('tier 2 — sum / apiCalls', () => {
  const usage = (n) => ({ usage: { input_tokens: n } });

  it('divides the turn aggregate by the call count', () => {
    const r = src.callsFill({ ...usage(800000), apiCalls: 8 }, {}, { window: 200000 });
    assert.equal(r.used, 100000);
    assert.equal(r.source, 'calls');
  });

  it('refuses a single call — indistinguishable from an uncounted turn', () => {
    assert.equal(src.callsFill({ ...usage(500000), apiCalls: 1 }, {}, {}), null);
  });

  it('refuses an uncounted turn outright (this was the original bug)', () => {
    assert.equal(src.callsFill(usage(500000), {}, {}), null);
  });

  it('still discards a division that lands above the window', () => {
    assert.equal(src.callsFill({ ...usage(800000), apiCalls: 2 }, {}, { window: 200000 }), null);
  });

  it('handles a foreign dialect through the conservative reader', () => {
    const r = src.callsFill({ usage: { prompt_tokens: 60000 }, apiCalls: 6 }, {}, { window: 200000 });
    assert.equal(r.used, 10000);
  });

  it('no usage at all yields null, never a guess', () => {
    assert.equal(src.callsFill({ apiCalls: 10 }, {}, {}), null);
    assert.equal(src.callsFill(null, {}, {}), null);
  });
});

describe('tier 1b — runners that report a size, not a sum', () => {
  it('trusts fillIsExact through the named dialect', () => {
    const r = src.exactFill({
      fillIsExact: true, usageDialect: 'openai', usage: { prompt_tokens: 42000 },
    }, { window: 200000 });
    assert.equal(r.used, 42000);
    assert.equal(r.source, 'exact');
  });

  it('ignores the flag when no usage came with it', () => {
    assert.equal(src.exactFill({ fillIsExact: true }, {}), null);
  });

  it('does not trust a runner that never claimed it', () => {
    assert.equal(src.exactFill({ usage: { input_tokens: 9999 } }, {}), null);
  });

  it('a wrongly-set flag still degrades instead of rolling', () => {
    assert.equal(src.exactFill({
      fillIsExact: true, usageDialect: 'anthropic', usage: { input_tokens: 5000000 },
    }, { window: 200000 }), null);
  });
});

describe('helm routing survives a rename', () => {
  it('matches on substring, not exact id', () => {
    assert.equal(src.registryFor('grok'), src.registryFor('grok-cli'));
    assert.equal(src.registryFor('agy'), src.registryFor('antigravity'));
    assert.ok(src.registryFor('gemini-cli'));
    assert.ok(src.registryFor('opencode'));
  });
  it('an unknown helm is not force-fit to a wrong probe', () => {
    assert.equal(src.registryFor('some-future-cli'), null);
    assert.equal(src.registryFor(''), null);
    assert.equal(src.registryFor(null), null);
  });
});

describe('grok probe', () => {
  it('reads the CLI\'s own contextTokensUsed', () => {
    const s = sandbox();
    try {
      s.write(path.join('.grok', 'sessions', 'C%3A%5Cwork', 'sess-1234abcd', 'signals.json'), {
        contextTokensUsed: 107312, contextWindowTokens: 500000, contextWindowUsage: 21,
      });
      const r = src.probeGrok({ sessionId: 'sess-1234abcd', homeDir: s.dir });
      assert.equal(r.used, 107312);
      assert.equal(r.source, 'native:grok');
      assert.equal(r.window, 500000, 'Grok\'s own window must ride with the reading so the 160k cap cannot win');
    } finally { s.cleanup(); }
  });

  it('finds the session even when the cwd guess is wrong', () => {
    const s = sandbox();
    try {
      s.write(path.join('.grok', 'sessions', 'C%3A%5Celsewhere', 'sess-1234abcd', 'signals.json'),
        { contextTokensUsed: 5000, contextWindowTokens: 500000 });
      const r = src.probeGrok({ sessionId: 'sess-1234abcd', cwd: 'C:\\work', homeDir: s.dir });
      assert.equal(r.used, 5000);
    } finally { s.cleanup(); }
  });

  it('a reading past grok\'s own window is discarded', () => {
    const s = sandbox();
    try {
      s.write(path.join('.grok', 'sessions', 'b', 'sess-1234abcd', 'signals.json'),
        { contextTokensUsed: 9000000, contextWindowTokens: 500000 });
      assert.equal(src.probeGrok({ sessionId: 'sess-1234abcd', homeDir: s.dir }), null);
    } finally { s.cleanup(); }
  });

  it('missing session and missing store both yield null, never a throw', () => {
    const s = sandbox();
    try {
      assert.equal(src.probeGrok({ sessionId: 'nope-nope-nope', homeDir: s.dir }), null);
      assert.equal(src.probeGrok({ homeDir: s.dir }), null);
    } finally { s.cleanup(); }
  });
});

describe('generic discovery — helms we have never met', () => {
  it('measures an unknown CLI that merely writes a jsonl transcript', () => {
    const s = sandbox();
    try {
      // A hypothetical future helm under a root we already sweep.
      s.write(path.join('.config', 'newhelm', 'sess-abcd1234', 'log.jsonl'), [
        JSON.stringify({ usage: { input_tokens: 1000 } }),
        JSON.stringify({ usage: { input_tokens: 34000, cache_read_input_tokens: 6000 } }),
      ].join('\n'));
      const r = src.probeGeneric({ sessionId: 'sess-abcd1234', homeDir: s.dir, window: 200000 });
      assert.equal(r.used, 40000);
      assert.equal(r.source, 'native:discovered');
    } finally { s.cleanup(); }
  });

  it('nativeFill falls through to discovery for an unregistered helm', () => {
    const s = sandbox();
    try {
      s.write(path.join('.config', 'zzz', 'sess-abcd1234', 'x.jsonl'),
        JSON.stringify({ usage: { prompt_tokens: 12345 } }));
      const r = src.nativeFill('a-helm-invented-next-year', {
        sessionId: 'sess-abcd1234', homeDir: s.dir, window: 200000,
      });
      assert.equal(r.used, 12345);
    } finally { s.cleanup(); }
  });

  it('refuses a session id too short to be unique', () => {
    const s = sandbox();
    try {
      assert.equal(src.probeGeneric({ sessionId: 'ab', homeDir: s.dir }), null);
    } finally { s.cleanup(); }
  });
});

describe('codex probe', () => {
  it('reads the rollout jsonl token_usage_record usage', () => {
    const s = sandbox();
    try {
      const id = '01a0934c-1dda-7651-b432-72e661e1abf5';
      s.write(path.join('.codex', 'sessions', '2026', '09', '11', `rollout-2026-09-11T18-47-14-${id}.jsonl`), [
        JSON.stringify({ type: 'session_meta', payload: { session_id: id } }),
        JSON.stringify({ type: 'token_usage_record', payload: { usage: { input_tokens: 15726, cached_input_tokens: 15104, output_tokens: 20 } } }),
      ].join('\n'));
      const r = src.probeCodex({ sessionId: id, homeDir: s.dir, window: 272000 });
      assert.ok(r);
      assert.equal(r.used, 15726);
      assert.equal(r.source, 'native:codex');
    } finally { s.cleanup(); }
  });

  it('a reading past window is discarded', () => {
    const s = sandbox();
    try {
      const id = '01a0934c-1dda-7651-b432-999999999999';
      s.write(path.join('.codex', 'sessions', '2026', '09', '11', `rollout-${id}.jsonl`),
        JSON.stringify({ type: 'token_usage_record', payload: { usage: { input_tokens: 9000000 } } }));
      assert.equal(src.probeCodex({ sessionId: id, homeDir: s.dir, window: 272000 }), null);
    } finally { s.cleanup(); }
  });
});

describe('antigravity call counting', () => {
  it('yields nothing on first sight, then the per-turn delta', () => {
    // agy's token counts are locked in protobuf; its generation-row count is
    // not, and a count is all tier 2 needs.
    const session = {};
    const stub = { helm: 'antigravity', sessionId: 'x' };
    const orig = src.registryFor('antigravity').callCount;
    src.registryFor('antigravity').callCount = () => 100;
    try {
      assert.equal(src.resolveCalls({}, session, stub), 0);   // no baseline yet
      assert.equal(session._ctxGenSeen, 100);
      src.registryFor('antigravity').callCount = () => 112;
      assert.equal(src.resolveCalls({}, session, stub), 12);  // 12 calls this turn
    } finally { src.registryFor('antigravity').callCount = orig; }
  });

  it('an explicit apiCalls from a runner always wins', () => {
    assert.equal(src.resolveCalls({ apiCalls: 7 }, {}, { helm: 'antigravity' }), 7);
  });
});

describe('probes never throw', () => {
  it('survives a nonexistent home, garbage json and a missing sqlite', () => {
    const bogus = { sessionId: 'aaaaaaaa-bbbb', homeDir: path.join(os.tmpdir(), 'no-such-home-xyz') };
    for (const p of [src.probeGrok, src.probeOpencode, src.probeGeminiCli, src.probeCodex, src.probeGeneric]) {
      assert.doesNotThrow(() => p(bogus));
      assert.equal(p(bogus), null);
    }
    assert.equal(src.agyGenerationCount(bogus), 0);
    assert.equal(src.nativeFill('grok', bogus), null);
  });

  it('malformed signals.json degrades to null', () => {
    const s = sandbox();
    try {
      s.write(path.join('.grok', 'sessions', 'b', 'sess-1234abcd', 'signals.json'), '{not json');
      assert.equal(src.probeGrok({ sessionId: 'sess-1234abcd', homeDir: s.dir }), null);
    } finally { s.cleanup(); }
  });
});

describe('discovery is memoised — the sweep must not run every turn', () => {
  it('remembers the located file and re-reads only that', () => {
    const s = sandbox();
    try {
      const id = 'sess-memo1234';
      s.write(path.join('.config', 'h', id, 'log.jsonl'),
        JSON.stringify({ usage: { input_tokens: 1000 } }));
      const a = src.probeGeneric({ sessionId: id, homeDir: s.dir, window: 200000 });
      assert.equal(a.used, 1000);
      assert.equal(src._discoveryCache.get(`${s.dir}\u0000${id}`).files.length, 1);
      // The value must still track the file as it grows — we cache the PATH,
      // never the number.
      s.write(path.join('.config', 'h', id, 'log.jsonl'),
        JSON.stringify({ usage: { input_tokens: 90000 } }));
      assert.equal(src.probeGeneric({ sessionId: id, homeDir: s.dir, window: 200000 }).used, 90000);
    } finally { src._discoveryCache.clear(); s.cleanup(); }
  });

  it('a miss is remembered, so the expensive sweep is not repeated', () => {
    const s = sandbox();
    try {
      const id = 'sess-missing-9999';
      assert.equal(src.probeGeneric({ sessionId: id, homeDir: s.dir }), null);
      const rec = src._discoveryCache.get(`${s.dir}\u0000${id}`);
      assert.equal(rec.files.length, 0);
      src.probeGeneric({ sessionId: id, homeDir: s.dir });
      assert.ok(src._discoveryCache.get(`${s.dir}\u0000${id}`).seen > 1, 'miss is counted, not re-swept');
    } finally { src._discoveryCache.clear(); s.cleanup(); }
  });

  it('the cache is bounded so a long-lived bridge cannot grow it forever', () => {
    const s = sandbox();
    try {
      for (let i = 0; i < 300; i++) src.probeGeneric({ sessionId: `bulk-session-${i}`, homeDir: s.dir });
      assert.ok(src._discoveryCache.size <= 256, `cache grew to ${src._discoveryCache.size}`);
    } finally { src._discoveryCache.clear(); s.cleanup(); }
  });
});
