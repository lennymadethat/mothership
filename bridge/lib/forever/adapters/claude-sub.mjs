// claude-sub.mjs — production adapter: a stripped `claude -p` spawn, no
// tools, no setting sources, no MCP, replaced system prompt, neutral tmp
// cwd. Modeled byte-for-byte on the measured recipe in
// bridge/lib/claude.js recap() (~160 harness tokens vs ~39,600 for a bare
// `claude -p` spawn — see that file's header comment for the measurement).
// This is the PRIMARY reply lane in the default chain (chain order is
// assembled in bridge/lib/runners/forever.js): the engine already assembled
// a flat, capped context (FRAME/HOT/WARM/RECALL — see engine.mjs), so there
// is nothing for a tool-using agent to do here; every turn is a clean
// one-shot completion, which is exactly what -p with no tools is for.
//
// Quota/usage-limit detection: claude -p prints its wall message to stdout
// (not stream-json here, so it comes back as plain prose) — matched against
// the same WALL_RE the bridge's runner registry uses.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WallError, WALL_RE } from './errors.mjs';
import { flattenMessages, roleInstruction } from './prompt-shape.mjs';

// D6 (slice 5): the Claude-subscription kill switch (Settings → "cut Claude
// everywhere") lives in bridge/data/claude-sub-switch.json and is read
// through the CJS module bridge/lib/claude-sub-switch.js — the same file
// every other Claude lane in the bridge checks (runners/index.js:248
// `subSwitch.isOff()`). Before this fix `available` here was ONLY "does the
// claude binary exist", so a killed Claude-sub still answered forever-spine
// turns; chain.mjs (the waterfall) skips any lane whose `available()` is
// false and falls to the next one (Grok), so making this check the switch
// too is the entire fix.
const requireFn = createRequire(import.meta.url);
let subSwitch = null;
function claudeSubOff() {
  try {
    if (!subSwitch) subSwitch = requireFn('../../claude-sub-switch.js');
    return subSwitch.isOff();
  } catch {
    return false; // switch file missing/unreadable = normal (matches claude-sub-switch.js's own default)
  }
}

// The general per-provider kill map (Settings → per-brain "unkill" toggle,
// `providers.kill` in bridge.js) lives in provider-policy.json's `killed`
// object, keyed 'anthropic' — same id runners/index.js uses.
let providerPolicy = null;
function claudeKilled() {
  try {
    if (!providerPolicy) providerPolicy = requireFn('../../provider-policy.js');
    return providerPolicy.isKilled('anthropic');
  } catch {
    return false;
  }
}

let claudeCmd = null;
function resolveClaude() {
  if (claudeCmd) return claudeCmd;
  try {
    claudeCmd = execSync('where claude', { encoding: 'utf8' }).trim().split(/\r?\n/)[0] || 'claude';
  } catch {
    claudeCmd = 'claude';
  }
  return claudeCmd;
}

function claudePresent() {
  try {
    return !!execSync('where claude', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return false;
  }
}

// Neutral cwd with no CLAUDE.md in its ancestry (tmp, not the repo/home) —
// same rationale as bridge/lib/claude.js ensureRecapCwd().
let cwdDir = null;
function neutralCwd() {
  if (cwdDir) return cwdDir;
  const dir = path.join(os.tmpdir(), 'ms-forever-claude-sub-cwd');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best-effort */ }
  cwdDir = dir;
  return dir;
}

// Slice 3: this child runs with `--setting-sources ""`, so it runs no user
// hooks and the fleet event bus can never hear it. Tag it in bridge/lib/
// claude.js's settingSourcesEmptyParents — loaded lazily through the CJS cache,
// the same Map instance bridge.js hands lib/fleet/agents.js — so its Operator
// row reads "can't be heard" instead of "nothing heard yet". Best-effort: a
// failure here leaves the row untagged and never touches the reply.
let claudeRunner = null;
function tagNoHookChild(child, spawnedMs) {
  try {
    if (!claudeRunner) claudeRunner = requireFn('../../claude.js');
    if (typeof claudeRunner.tagSettingSourcesEmpty === 'function') claudeRunner.tagSettingSourcesEmpty(child, spawnedMs);
  } catch { /* untagged, never a broken reply */ }
}

// The child never inherits ANTHROPIC_API_KEY: with one in the bridge's env the
// CLI would bill these turns to the metered API instead of the subscription.
// Same rule (and, when it loads, the same function) as bridge/lib/claude.js
// buildChildEnv(), which recap() already spawns with.
function childEnv() {
  try {
    if (!claudeRunner) claudeRunner = requireFn('../../claude.js');
    if (typeof claudeRunner.buildChildEnv === 'function') return claudeRunner.buildChildEnv();
  } catch { /* fall through to the local copy */ }
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return env;
}

// Same shape the bridge's own runner validates argv values against before
// they ever reach a shell:true command line (bridge/lib/claude.js run()).
const MODEL_RE = /^[a-zA-Z0-9._[\]-]{1,64}$/;

// spawnFn / killFn: test seams only (default: child_process.spawn and a real
// taskkill tree-kill). A test passes a no-op killFn so its fake pid can never
// reach a real taskkill on this machine.
const taskkillTree = (pid) => execSync(`taskkill /pid ${pid} /t /f`, { stdio: 'ignore' });
export function makeClaudeSubAdapter({ model = 'haiku', timeoutMs = 120_000, spawnFn = spawn, killFn = taskkillTree } = {}) {
  if (!MODEL_RE.test(model)) throw new Error('claude-sub: invalid model');
  return {
    name: `claude-sub:${model}`,
    available: () => claudePresent() && !claudeSubOff() && !claudeKilled(),
    async chat(messages, opts = {}) {
      const role = (opts && opts.role) || 'assistant';
      const systemPrompt = roleInstruction(role);
      const prompt = flattenMessages(messages);

      return new Promise((resolve, reject) => {
        const cmd = resolveClaude();
        const cmdline =
          `"${cmd}" -p --model ${model}`
          + ` --system-prompt "${systemPrompt}"`
          + ' --tools "" --setting-sources "" --strict-mcp-config';
        const spawnedMs = Date.now();
        const child = spawnFn(cmdline, { shell: true, cwd: neutralCwd(), windowsHide: true, env: childEnv() });
        tagNoHookChild(child, spawnedMs);

        let out = '';
        let errTail = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { killFn(child.pid); } catch { /* already gone */ }
          reject(new Error('claude-sub: timed out waiting for a reply'));
        }, timeoutMs);

        child.stdout.on('data', (c) => { out += c.toString('utf8'); });
        child.stderr.on('data', (c) => { errTail = (errTail + c.toString('utf8')).slice(-2000); });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const text = out.trim();
          const blob = `${text}\n${errTail}`;
          if (WALL_RE.test(blob)) {
            reject(new WallError(`claude-sub wall: ${blob.slice(0, 300)}`));
            return;
          }
          if (!text) {
            reject(new Error(`claude-sub: empty output (exit ${code}). ${errTail.slice(-300)}`));
            return;
          }
          resolve({ text });
        });
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`claude-sub: spawn failed: ${err.message}`));
        });

        // The context block is bounded by the engine's ceiling (default
        // 12,000 tokens / ~48,000 chars) — small enough for a direct
        // write+end, unlike the multi-hundred-KB seamless-continuation
        // primes bridge/lib/write-stdin.js exists to chunk.
        child.stdin.write(prompt);
        child.stdin.end();
      });
    },
  };
}
