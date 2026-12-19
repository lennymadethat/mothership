'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const meter = require('./ctx-meter');

const CAP = meter.DEFAULT_CAP;
const PCT = meter.DEFAULT_ROLLOVER_PCT;

function grokEv({ input, cache, output }) {
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cache,
    },
    modelUsage: {
      'grok-4.6-build': {
        inputTokens: input,
        cacheReadInputTokens: cache,
        contextWindow: 256000,
      },
    },
  };
}

function claudeEv({ input, cacheRead, cacheCreate, output, window }) {
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cacheRead || 0,
      cache_creation_input_tokens: cacheCreate || 0,
    },
    modelUsage: {
      'claude-opus-4-6': {
        inputTokens: input,
        cacheReadInputTokens: cacheRead || 0,
        contextWindow: window || 1_000_000,
      },
    },
  };
}

function restEv({ input, output, window }) {
  return {
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 },
    modelUsage: {
      'gpt-6-astra': { inputTokens: input, cacheReadInputTokens: 0, contextWindow: window || 128000 },
    },
  };
}

function geminiEv({ input, cached, output }) {
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cached,
    },
    modelUsage: {
      gemini: { inputTokens: input, cacheReadInputTokens: cached, contextWindow: 1_048_576 },
    },
  };
}

function agyEv({ input, output }) {
  return {
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 },
    modelUsage: {
      // Default agy model as of 2026-09-02 (Google retired "Gemini 3.5 Flash
      // (High)" from the CLI's roster) — the key is just a label for
      // windowLimit()'s modelUsage lookup, not a lookup table itself; ctx
      // (1,048,576) comes from bridge/lib/runners/index.js's antigravity cfg
      // regardless of which agy model name is picked.
      'Gemini 3.7 Flash (High)': {
        inputTokens: input, cacheReadInputTokens: 0, contextWindow: 1_048_576,
      },
    },
  };
}

function opencodeEv({ input, cache, output }) {
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cache,
    },
    modelUsage: {
      'opencode/north-mini-code-free': {
        inputTokens: input, cacheReadInputTokens: cache, contextWindow: 131072,
      },
    },
  };
}

function runTurn(session, ev, ok, fill) {
  if (ok !== false) meter.noteOkTurn(session);
  const ctx = meter.computeCtx(ev, session, { rolloverTokenCap: CAP, fill });
  const roll = meter.shouldRollover(ctx, session, { rolloverPct: PCT });
  return { ctx, roll };
}

// A measured conversation size, as readNativeFill / the transcript estimate
// would report it.
const sized = (used, total) => ({ used, total: total || used, source: 'native' });

describe('computeCtx — Grok harness cache is not conversation', () => {
  it('live card turn 1: 93k in + 779k cache is ~62%, not 100%, and does not roll', () => {
    const s = {};
    const { ctx, roll } = runTurn(s, grokEv({ input: 93361, cache: 779008, output: 6253 }));
    assert.equal(ctx.window, 256000);
    assert.equal(ctx.limit, CAP);
    assert.equal(ctx.harness, 779008);
    assert.equal(ctx.used, 93361 + 6253);
    assert.equal(ctx.pct, Math.round(((93361 + 6253) / CAP) * 100));
    assert.ok(ctx.pct < 92, `pct ${ctx.pct} should be under 92`);
    assert.equal(roll, false);
    assert.equal(s._partTurns, 1);
  });

  it('live card turn 2 (cache dropped 779k→498k) still does not roll', () => {
    const s = {};
    runTurn(s, grokEv({ input: 93361, cache: 779008, output: 6253 }));
    const { ctx, roll } = runTurn(s, grokEv({ input: 94903, cache: 498048, output: 5709 }));
    assert.equal(ctx.harness, 779008, 'floor stays at the first-turn high-water cache');
    assert.equal(ctx.used, 94903 + 5709);
    assert.ok(ctx.pct < 92);
    assert.equal(roll, false);
  });

  it('healthy resume: small fresh input, cache only slightly above floor', () => {
    const s = {};
    runTurn(s, grokEv({ input: 93361, cache: 779008, output: 6253 }));
    const { ctx, roll } = runTurn(s, grokEv({ input: 1800, cache: 785200, output: 2100 }));
    assert.equal(ctx.used, 1800 + 2100 + (785200 - 779008));
    assert.ok(ctx.pct < 20);
    assert.equal(roll, false);
  });
});

describe('computeCtx — Grok native occupancy is not a full conversation', () => {
  // Live cards 2026-09-01, first turn of a fresh part, cwd = the machine
  // home directory, source native:grok, 1.9.17 priced occupancy against
  // the 160k cap:
  //   session-1by0  used=155183  pct=97
  //   session-2ncl  used=195574  pct=100
  // That is the catalog + restart prompt. The chat had one user message.
  const grokFill = (tokens, win) => ({
    used: tokens, total: tokens, source: 'native:grok', window: win || 500000,
  });

  it('session-1by0 turn 1 is ~31% of Grok\'s 500k window, not 97% of 160k', () => {
    const s = {};
    const { ctx, roll } = runTurn(
      s,
      grokEv({ input: 287350, cache: 4850688, output: 29128 }),
      true,
      grokFill(155183),
    );
    assert.equal(ctx.source, 'native:grok');
    assert.equal(ctx.harness, 155183);
    assert.equal(ctx.used, 0, 'first occupancy reading IS the harness+prime floor');
    assert.equal(ctx.window, 500000);
    assert.equal(ctx.pct, Math.round(155183 / 500000 * 100));
    assert.ok(ctx.pct < 40, `pct ${ctx.pct} must not look full on turn 1`);
    assert.equal(roll, false);
    assert.equal(s._partTurns, 1);
  });

  it('session-2ncl turn 1 is not 100%, and turn 2 does not roll', () => {
    const s = {};
    runTurn(s, grokEv({ input: 276391, cache: 6273280, output: 37300 }), true, grokFill(195574));
    const { ctx, roll } = runTurn(
      s,
      grokEv({ input: 5000, cache: 6273280, output: 2000 }),
      true,
      grokFill(205000),
    );
    assert.equal(ctx.used, 205000 - 195574);
    assert.ok(ctx.pct < 50, `pct ${ctx.pct} — growth is conversation, occupancy is not`);
    assert.equal(roll, false, '1.9.17 would have rolled on sight because native:grok was 100%');
  });

  it('without Grok\'s 500k window, occupancy still must not be priced against 160k', () => {
    const s = {};
    const { ctx, roll } = runTurn(
      s,
      grokEv({ input: 287350, cache: 4850688, output: 29128 }),
      true,
      { used: 155183, total: 155183, source: 'native:grok' },
    );
    // Fallback window is the runner's 256k from grokEv. 155183/256000 ≈ 61%,
    // never 155183/160000 = 97%.
    assert.equal(ctx.window, 256000);
    assert.equal(ctx.used, 0);
    assert.equal(ctx.pct, Math.round(155183 / 256000 * 100));
    assert.ok(ctx.pct < 92);
    assert.equal(roll, false);
  });

  it('REST exact fills are conversation and must NOT be zeroed as a harness', () => {
    const s = {};
    const { ctx } = runTurn(
      s,
      restEv({ input: 12_000, output: 800, window: 128000 }),
      true,
      { used: 12_000, total: 12_000, source: 'exact' },
    );
    assert.equal(ctx.used, 12_000);
    assert.equal(ctx.harness, 0);
  });

  it('transcript estimates are conversation and must NOT be zeroed as a harness', () => {
    const s = {};
    const { ctx } = runTurn(
      s,
      agyEv({ input: 74_735, output: 4595 }),
      true,
      { used: 40_000, total: 40_000, source: 'transcript' },
    );
    assert.equal(ctx.used, 40_000);
  });
});

describe('computeCtx — Claude 1M window still rolls on conversation, not catalog', () => {
  it('turn 1 with 80k skill cache_creation is a few percent, not 100%', () => {
    const s = {};
    const { ctx, roll } = runTurn(s, claudeEv({
      input: 4200, cacheCreate: 80_000, output: 1800, window: 1_000_000,
    }));
    assert.equal(ctx.window, 1_000_000);
    assert.equal(ctx.limit, CAP);
    assert.equal(ctx.harness, 80_000);
    assert.equal(ctx.used, 4200 + 1800);
    assert.ok(ctx.pct < 10);
    assert.equal(roll, false);
  });

  it('rolls once the MEASURED conversation reaches the cap', () => {
    const s = {};
    runTurn(s, claudeEv({ input: 4200, cacheCreate: 80_000, output: 1800, window: 1_000_000 }),
      true, sized(6_000, 86_000));
    const { ctx, roll } = runTurn(s, claudeEv({
      input: 900, cacheRead: 80_000 + 155_000, output: 2500, window: 1_000_000,
    }), true, sized(150_000, 230_000));
    assert.equal(ctx.source, 'native');
    assert.ok(ctx.pct >= 92, `expected roll-ready pct, got ${ctx.pct}`);
    assert.equal(roll, true);
  });

  it('does NOT roll on summed turn spend when no size was measured', () => {
    // The v1.9.10 bug: 10 internal calls re-send the prefix, so the result
    // event reports the conversation ~10x over. 235k of "usage" here is a
    // 25k conversation. Display may show it; a rollover must not fire.
    const s = {};
    runTurn(s, claudeEv({ input: 4200, cacheCreate: 80_000, output: 1800, window: 1_000_000 }));
    const { ctx, roll } = runTurn(s, claudeEv({
      input: 900, cacheRead: 80_000 + 155_000, output: 2500, window: 1_000_000,
    }));
    assert.equal(ctx.source, 'spend');
    assert.equal(ctx.estimated, true);
    assert.equal(roll, false);
  });

  it('Opus multi-million cache_read on turn 1 does not paint 100%', () => {
    const s = {};
    const { ctx, roll } = runTurn(s, claudeEv({
      input: 12_000, cacheRead: 14_000_000, output: 4000, window: 1_000_000,
    }));
    assert.equal(ctx.harness, 14_000_000);
    assert.equal(ctx.used, 12_000 + 4000);
    assert.ok(ctx.pct < 20);
    assert.equal(roll, false);
  });
});

describe('computeCtx — Gemini / opencode / Antigravity / REST', () => {
  it('Gemini CLI cached catalog is subtracted like Grok', () => {
    const s = {};
    const { ctx, roll } = runTurn(s, geminiEv({ input: 40_000, cached: 400_000, output: 2000 }));
    assert.equal(ctx.window, 1_048_576);
    assert.equal(ctx.limit, CAP);
    assert.equal(ctx.used, 40_000 + 2000);
    assert.ok(ctx.pct < 40);
    assert.equal(roll, false);
  });

  it('opencode cache.read is subtracted', () => {
    const s = {};
    const { ctx } = runTurn(s, opencodeEv({ input: 8000, cache: 90_000, output: 500 }));
    assert.equal(ctx.limit, Math.min(131072, CAP));
    assert.equal(ctx.used, 8000 + 500);
  });

  it('Antigravity reports cache_read: 0, so raw spend must never roll it', () => {
    // Real ledger rows (session-dk40, 2026-08-28): in 74k, then 180k, then
    // 185k on consecutive turns with cr: 0. The old meter read those as
    // conversation and rolled on turn 2. This is that bug, pinned.
    const s = {};
    runTurn(s, agyEv({ input: 74_735, output: 4595 }));
    const { ctx, roll } = runTurn(s, agyEv({ input: 180_779, output: 6947 }));
    assert.equal(ctx.source, 'spend');
    assert.equal(roll, false, 'summed spend must not tear the session down');
  });

  it('Antigravity DOES roll once the transcript estimate reaches the cap', () => {
    const s = {};
    runTurn(s, agyEv({ input: 74_735, output: 4595 }), true,
      { used: 40_000, total: 40_000, source: 'transcript' });
    const hotFill = { used: 152_000, total: 152_000, source: 'transcript' };
    // A DERIVED reading has to say it twice: one 2.11x outlier turn was
    // measured in 228, and a single spike must not tear a live session down.
    const first = runTurn(s, agyEv({ input: 180_779, output: 6947 }), true, hotFill);
    assert.equal(first.ctx.limit, CAP);
    assert.equal(first.ctx.used, 152_000);
    assert.ok(first.ctx.pct >= 92);
    assert.equal(first.roll, false, 'first hot turn on a derived reading must not roll');
    const { roll } = runTurn(s, agyEv({ input: 180_779, output: 6947 }), true, hotFill);
    assert.equal(roll, true, 'confirmed hot reading rolls');
  });

  it('OpenAI REST rolls when the MEASURED history exceeds the cap', () => {
    const s = {};
    runTurn(s, restEv({ input: 10_000, output: 500, window: 128000 }), true, sized(10_000));
    const { ctx, roll } = runTurn(s, restEv({ input: 155_000, output: 800, window: 128000 }),
      true, sized(122_000));
    assert.equal(ctx.limit, Math.min(128000, CAP));
    assert.ok(ctx.pct >= 92, `expected roll-ready pct, got ${ctx.pct}`);
    assert.equal(roll, true);
  });

  it('a measured size still rolls when TOTAL fill nears the real window', () => {
    // Conversation is only 90k (under the 160k cap) but the window is 128k and
    // total occupancy is 120k - roll before the CLI auto-compacts on us.
    const s = {};
    runTurn(s, restEv({ input: 10_000, output: 500, window: 128000 }), true, sized(5_000, 35_000));
    const { ctx, roll } = runTurn(s, restEv({ input: 20_000, output: 800, window: 128000 }),
      true, sized(90_000, 120_000));
    assert.ok(ctx.pct >= 92, `expected roll-ready pct, got ${ctx.pct}`);
    assert.equal(roll, true);
  });
});

describe('shouldRollover — never on turn 1 of a part or first helm turn', () => {
  it('blocks a 100%-looking first turn even when the size is measured', () => {
    const s = {};
    const { ctx, roll } = runTurn(s, restEv({ input: 200_000, output: 1000, window: 128000 }),
      true, sized(200_000));
    assert.equal(ctx.pct, 100);
    assert.equal(roll, false);
  });

  it('helm change resets the floor so the successor does not inherit the old catalog', () => {
    const s = {};
    runTurn(s, grokEv({ input: 93361, cache: 779008, output: 6253 }));
    runTurn(s, grokEv({ input: 1800, cache: 785200, output: 2100 }));
    meter.resetHelm(s);
    const { ctx, roll } = runTurn(s, claudeEv({
      input: 5000, cacheCreate: 70_000, output: 1200, window: 1_000_000,
    }));
    assert.equal(s._partTurns, 1);
    assert.equal(ctx.harness, 70_000);
    assert.equal(roll, false);
  });

  it('resetPart after a real wrap starts a fresh floor', () => {
    const s = {};
    runTurn(s, grokEv({ input: 93361, cache: 779008, output: 6253 }));
    meter.resetPart(s);
    assert.equal(s._ctxHarness, null);
    assert.equal(s._partTurns, 0);
    const { ctx, roll } = runTurn(s, grokEv({ input: 2000, cache: 400000, output: 900 }));
    assert.equal(ctx.harness, 400000);
    assert.equal(ctx.used, 2900);
    assert.equal(roll, false);
  });
});

describe('computeCtx — empty / degenerate', () => {
  it('returns null when there is no usage object', () => {
    assert.equal(meter.computeCtx({}, {}, { rolloverTokenCap: CAP }), null);
  });

  it('returns null when every token field is zero', () => {
    assert.equal(meter.computeCtx({
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
    }, {}, { rolloverTokenCap: CAP }), null);
  });

  it('rolloverCap floors at 60k and defaults to 160k', () => {
    assert.equal(meter.rolloverCap(0), 160_000);
    assert.equal(meter.rolloverCap(undefined), 160_000);
    assert.equal(meter.rolloverCap(10_000), 60_000);
    assert.equal(meter.rolloverCap(200_000), 200_000);
  });
});

describe('rolloverCap — per helm, window-relative for flat-rate (v1.9.19)', () => {
  it('an explicit config cap overrides both branches', () => {
    assert.equal(meter.rolloverCap(200_000, { metered: false, window: 500_000 }), 200_000);
    assert.equal(meter.rolloverCap(200_000, { metered: true, window: 500_000 }), 200_000);
  });
  it('a metered helm keeps 160k whatever its window', () => {
    assert.equal(meter.rolloverCap(null, { metered: true, window: 500_000 }), 160_000);
    assert.equal(meter.rolloverCap(null, { metered: true, window: 1_000_000 }), 160_000);
    assert.equal(meter.rolloverCap(null, { window: 500_000 }), 160_000, 'metered omitted = metered');
  });
  it('a flat-rate helm caps at 92% of its own window, floored at 60k', () => {
    assert.equal(meter.rolloverCap(null, { metered: false, window: 500_000 }), 460_000);
    assert.equal(meter.rolloverCap(null, { metered: false, window: 1_048_576 }), Math.round(1_048_576 * 0.92));
    assert.equal(meter.rolloverCap(null, { metered: false, window: 50_000 }), 60_000);
    assert.equal(meter.rolloverCap(null, { metered: false }), 160_000, 'no window known → legacy cap');
  });

  const grokFill = (tokens) => ({ used: tokens, total: tokens, source: 'native:grok', window: 500_000 });
  const grokTurn = (s, fill) => {
    meter.noteOkTurn(s);
    const ctx = meter.computeCtx(grokEv({ input: 5000, cache: 4_850_688, output: 2000 }), s, {
      rolloverTokenCap: null, metered: false, fill,
    });
    return { ctx, roll: meter.shouldRollover(ctx, s, { rolloverPct: PCT }) };
  };

  it('Grok 500k window must NOT roll at 147k of growth (it used to, every 2.2 turns)', () => {
    const s = {};
    const t1 = grokTurn(s, grokFill(155_183));
    assert.equal(t1.ctx.limit, 460_000, 'cap = 92% of the 500k window');
    assert.equal(t1.roll, false);
    const t2 = grokTurn(s, grokFill(155_183 + 147_200));
    assert.equal(t2.ctx.used, 147_200);
    assert.equal(t2.ctx.window, 500_000);
    assert.ok(t2.ctx.pct < PCT, `pct ${t2.ctx.pct} must stay below ${PCT}`);
    assert.equal(t2.roll, false);
    // Two more turns of the same growth (449k occupancy, 90%) still do not roll.
    const t4 = grokTurn(s, grokFill(155_183 + 147_200 * 2));
    assert.equal(t4.roll, false, `pct ${t4.ctx.pct}`);
  });

  it('a metered helm still rolls at 160k × 0.92 even on a 1M window', () => {
    const s = {};
    const turn = (used) => {
      meter.noteOkTurn(s);
      const ctx = meter.computeCtx(claudeEv({ input: 5000, cacheRead: 100_000, cacheCreate: 0, output: 1000, window: 1_000_000 }), s, {
        rolloverTokenCap: null, metered: true, fill: { used, total: used, source: 'native', window: 1_000_000 },
      });
      return { ctx, roll: meter.shouldRollover(ctx, s, { rolloverPct: PCT }) };
    };
    const t1 = turn(50_000); // harness floor calibrates here
    assert.equal(t1.ctx.limit, 160_000);
    assert.equal(t1.roll, false);
    const t2 = turn(50_000 + 140_000); // 87.5% of the cap, 19% of the window
    assert.equal(t2.roll, false, `pct ${t2.ctx.pct}`);
    const t3 = turn(50_000 + 147_200); // 92% of the cap
    assert.equal(t3.ctx.used, 147_200);
    assert.equal(t3.ctx.pct, PCT);
    assert.equal(t3.roll, true, 'the metered 160k economics cap still governs');
  });
});

describe('readNativeFill — size from the CLI session file, not from spend', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  // Build a fake ~/.claude/projects/<slug>/<id>.jsonl and read it back.
  function fixture(calls) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxmeter-'));
    // Not a real machine path — just an arbitrary string fed to
    // projectSlug() to derive a fixture directory name. C3 (slice 9): this
    // used to spell the real developer's home directory here (unescaped,
    // single backslashes), which is exactly the drift bridge/lib/paths.js
    // exists to prevent — fixed to a generic placeholder, properly escaped.
    const cwd = 'C:\\Users\\demo\\Documents\\demo-repo';
    const id = '4a5dd435-167a-4777-91ef-d05b7a6e01dd';
    const dir = path.join(home, '.claude', 'projects', meter.projectSlug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const lines = calls.map((c) => JSON.stringify({
      type: 'assistant',
      message: {
        usage: {
          input_tokens: c.input,
          output_tokens: c.output || 500,
          cache_read_input_tokens: c.cacheRead || 0,
          cache_creation_input_tokens: c.cacheCreate || 0,
        },
      },
    }));
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${lines.join('\n')}\n`);
    return { home, cwd, id };
  }

  it('takes the LAST call as fill and the FIRST as the harness+prime floor', () => {
    // Three internal calls of one agentic turn. Spend sums to ~360k; the
    // conversation is 120k. The meter must see 120k.
    const f = fixture([
      { input: 1000, cacheCreate: 39_000 },   // floor: 40k harness+prime
      { input: 2000, cacheRead: 78_000 },
      { input: 4000, cacheRead: 156_000 },    // fill: 160k
    ]);
    const read = meter.readNativeFill(f.id, f.cwd, f.home);
    assert.equal(read.fill, 160_000);
    assert.equal(read.floor, 40_000);
    assert.equal(read.fill - read.floor, 120_000);
  });

  it('measureNative feeds computeCtx a size, so pct tracks conversation', () => {
    const f = fixture([
      { input: 1000, cacheCreate: 39_000 },
      { input: 4000, cacheRead: 156_000 },
    ]);
    const s = { claudeSessionId: f.id, repo: f.cwd };
    const fill = meter.measureNative(s, {}, { homeDir: f.home });
    assert.equal(fill.source, 'native');
    assert.equal(fill.used, 120_000);
    assert.equal(fill.total, 160_000);
    const ctx = meter.computeCtx(
      claudeEv({ input: 900, cacheRead: 900_000, output: 2500, window: 1_000_000 }),
      s, { rolloverTokenCap: CAP, fill },
    );
    // 900k of summed cache would have painted 100% before; the real fill is 75%.
    assert.equal(ctx.source, 'native');
    assert.equal(ctx.used, 120_000);
    assert.equal(ctx.pct, 75);
    assert.equal(ctx.spend, 900 + 2500 + 900_000, 'spend is still reported, just not used for pct');
  });

  it('returns null for a session file that is not there', () => {
    const f = fixture([{ input: 1000, cacheCreate: 39_000 }]);
    assert.equal(meter.readNativeFill('no-such-session', f.cwd, f.home), null);
    assert.equal(meter.measureNative({ claudeSessionId: null, repo: f.cwd }, {}, { homeDir: f.home }), null);
  });

  it('a one-call session is all floor: no conversation yet, but the window still counts', () => {
    const f = fixture([{ input: 5000, cacheRead: 195_000 }]);
    const read = meter.readNativeFill(f.id, f.cwd, f.home);
    assert.equal(read.fill, 200_000);
    assert.equal(read.floor, 200_000, 'the only call IS the harness + prime');
    const s = { claudeSessionId: f.id, repo: f.cwd };
    const fill = meter.measureNative(s, {}, { homeDir: f.home });
    assert.equal(fill.used, 0, 'nothing of the conversation has accumulated');
    assert.equal(fill.total, 200_000);
    // total still guards a small window: 200k in a 200k window is full.
    const ctx = meter.computeCtx(
      restEv({ input: 900, output: 500, window: 200_000 }), s, { rolloverTokenCap: CAP, fill },
    );
    assert.equal(ctx.pct, 100, 'window guard fires even when used is 0');
  });

  it('drops a floor that somehow reads above the fill', () => {
    // Defensive: a shrunken/rewritten file must never produce a negative size.
    const f = fixture([{ input: 5000, cacheRead: 195_000 }, { input: 1000, cacheRead: 9_000 }]);
    const read = meter.readNativeFill(f.id, f.cwd, f.home);
    assert.equal(read.fill, 10_000);
    assert.equal(read.floor, 0, 'floor > fill is discarded rather than going negative');
    const s = { claudeSessionId: f.id, repo: f.cwd };
    assert.equal(meter.measureNative(s, {}, { homeDir: f.home }).used, 10_000);
  });

  it('resetPart clears the carried-prime measure', () => {
    const s = { _ctxPrimedChars: 27_000 };
    meter.resetPart(s);
    assert.equal(s._ctxPrimedChars, 0);
  });
});

describe('estimateFill — transcript fallback for helms with no native file', () => {
  const say = (role, text, tools) => ({ role, text, tools });

  it('counts chat text AND tool calls, because chat alone is ~16% of real context', () => {
    const turns = [say('user', 'x'.repeat(400)), say('assistant', 'y'.repeat(400), [{}, {}, {}])];
    const fill = meter.estimateFill(turns, 0);
    assert.equal(fill.source, 'transcript');
    assert.equal(fill.used, 800 / meter.CHARS_PER_TOKEN + 3 * meter.TOKENS_PER_TOOL_CALL);
  });

  it('the tool allowance leans BELOW the measured median, never above', () => {
    // Calibration was 379-2,316 tok/call, median 1,247. Over-counting is the
    // failure mode that tore sessions down, so the constant must stay under it.
    assert.ok(meter.TOKENS_PER_TOOL_CALL < 1247,
      `${meter.TOKENS_PER_TOOL_CALL} must stay below the measured median`);
    assert.ok(meter.TOKENS_PER_TOOL_CALL >= 379, 'but not below the cheapest observed session');
  });

  it('stops at a rollover — earlier parts are in a different context', () => {
    const turns = [
      say('user', 'a'.repeat(4000)),                 // part 1, must NOT count
      { role: 'rollover', part: 2 },
      say('user', 'b'.repeat(400), [{}]),
    ];
    assert.equal(meter.estimateFill(turns, 0).used, 100 + meter.TOKENS_PER_TOOL_CALL);
  });

  it('counts the re-prime preamble the part opened with', () => {
    const turns = [say('user', 'c'.repeat(400))];
    assert.equal(meter.estimateFill(turns, 27_000).used, Math.round(27_400 / 4));
  });

  it('an estimate is a size, so it may roll (unlike spend)', () => {
    const s = {};
    // 300k chars of chat (75k tok) + 100 tool calls (80k tok) = 155k, over the
    // 92% line of the 160k cap.
    const big = [say('assistant', 'z'.repeat(300_000), new Array(100).fill({}))];
    const fill = meter.estimateFill(big, 0);
    assert.equal(fill.used, 75_000 + 100 * meter.TOKENS_PER_TOOL_CALL);
    assert.ok(fill.used >= 147_200, `expected over the roll line, got ${fill.used}`);
    runTurn(s, restEv({ input: 5_000, output: 500, window: 1_000_000 }), true, fill);
    const first = runTurn(s, restEv({ input: 5_000, output: 500, window: 1_000_000 }), true, fill);
    assert.equal(first.ctx.source, 'transcript');
    assert.equal(first.roll, false, 'a derived reading is confirmed before it rolls');
    const { roll } = runTurn(s, restEv({ input: 5_000, output: 500, window: 1_000_000 }), true, fill);
    assert.equal(roll, true);
  });

  it('returns null on an empty / toolless / unusable transcript', () => {
    assert.equal(meter.estimateFill([], 0), null);
    assert.equal(meter.estimateFill(null, 0), null);
    assert.equal(meter.estimateFill([{ role: 'recap' }, null], 0), null);
  });
});

describe('a derived reading must repeat before it tears a session down', () => {
  const hot = (source) => ({ pct: 99, source });
  const warm = (source) => ({ pct: 10, source });

  it('a direct helm reading rolls on sight', () => {
    for (const s of ['native', 'native:grok', 'native:opencode', 'exact']) {
      const sess = { _partTurns: 5 };
      assert.equal(meter.shouldRollover(hot(s), sess, {}), true, s);
    }
  });

  it('a derived reading needs two consecutive hot turns', () => {
    const sess = { _partTurns: 5 };
    assert.equal(meter.shouldRollover(hot('calls'), sess, {}), false);
    assert.equal(meter.shouldRollover(hot('calls'), sess, {}), true);
  });

  it('one cold turn between spikes resets the streak', () => {
    const sess = { _partTurns: 5 };
    assert.equal(meter.shouldRollover(hot('transcript'), sess, {}), false);
    assert.equal(meter.shouldRollover(warm('transcript'), sess, {}), false);
    assert.equal(meter.shouldRollover(hot('transcript'), sess, {}), false);
    assert.equal(meter.shouldRollover(hot('transcript'), sess, {}), true);
  });

  it('a new part starts cold — the old part\'s streak cannot roll it', () => {
    const sess = { _partTurns: 5 };
    meter.shouldRollover(hot('calls'), sess, {});
    assert.equal(sess._ctxHotStreak, 1);
    meter.resetPart(sess);
    assert.equal(sess._ctxHotStreak, 0);
  });

  it('spend still never rolls, however many times it repeats', () => {
    const sess = { _partTurns: 5 };
    for (let i = 0; i < 5; i++) {
      assert.equal(meter.shouldRollover({ pct: 100, source: 'spend', estimated: true }, sess, {}), false);
    }
  });
});
