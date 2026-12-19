// grok-sub.mjs — production adapter: the Grok Build CLI as a one-shot
// completion lane, modeled on bridge/lib/runners/grok-cli.js's spawn recipe
// (SuperGrok OAuth in ~/.grok/auth.json, no API key, `--prompt-file` since
// Grok's prompt is an argument not stdin, `streaming-json` output).
//
// KNOWN LIMITATION (flagged per the landing brief — see the landing report):
// unlike claude-sub, the Grok CLI has no `--tools ""` / `--setting-sources
// ""` / `--strict-mcp-config` equivalent — there is no documented flag that
// strips its tool/skill catalog for a one-shot call. `--no-memory` at least
// keeps Grok's own cross-session memory out of a call whose only memory
// should be the engine's own context block, and `--permission-mode
// bypassPermissions` matches the headless posture the existing grok-cli.js
// runner already uses. bridge/lib/ctx-meter.js's header records Grok
// self-reporting 500k-780k cache_read tokens from loading ~501 SKILL.md
// files on a from-home-directory cwd — this adapter spawns from the OS tmp
// dir specifically to avoid that trigger (no CLAUDE.md/skills directory in
// its ancestry), but there is no way to PROVE from here that the CLI loads
// nothing extra. Treat grok-sub as the closest safe approximation of a
// stripped call, not a measured-cheap one like claude-sub.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WallError, WALL_RE } from './errors.mjs';
import { flattenMessages, roleInstruction } from './prompt-shape.mjs';

let grokCmd = null;
function resolveGrok() {
  if (grokCmd) return grokCmd;
  try {
    grokCmd = execSync('where grok', { encoding: 'utf8' }).trim().split(/\r?\n/)[0] || 'grok';
  } catch {
    grokCmd = 'grok';
  }
  return grokCmd;
}

// Same availability gate as bridge/lib/runners/grok-cli.js available(): the
// binary must be present AND a SuperGrok login (refresh_token) on disk. The
// access token itself may be stale — a real run refreshes it.
const AUTH = path.join(os.homedir(), '.grok', 'auth.json');
function grokAvailable() {
  try {
    if (!execSync('where grok', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) return false;
    const a = JSON.parse(fs.readFileSync(AUTH, 'utf8'));
    return Object.values(a).some((v) => v && typeof v === 'object' && v.refresh_token);
  } catch {
    return false;
  }
}

const MODEL_RE = /^grok[a-zA-Z0-9._-]{0,60}$/i;
let tmpDir = null;
function neutralTmp() {
  if (tmpDir) return tmpDir;
  const dir = path.join(os.tmpdir(), 'ms-forever-grok-sub-cwd');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best-effort */ }
  tmpDir = dir;
  return dir;
}

export function makeGrokSubAdapter({ model = null, timeoutMs = 120_000 } = {}) {
  if (model && !MODEL_RE.test(model)) throw new Error('grok-sub: invalid model');
  return {
    name: `grok-sub${model ? `:${model}` : ''}`,
    available: grokAvailable,
    async chat(messages, opts = {}) {
      const role = (opts && opts.role) || 'assistant';
      const prompt = `${roleInstruction(role)}\n\n${flattenMessages(messages)}`;

      return new Promise((resolve, reject) => {
        // Private per-call dir (mkdtemp = unpredictable name, created 0700
        // where the OS honors modes) instead of a guessable shared tmp path.
        const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-forever-grok-'));
        const promptFile = path.join(runDir, 'prompt.txt');
        fs.writeFileSync(promptFile, prompt, 'utf8');
        const cleanup = () => { try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* already gone */ } };

        // NO --permission-mode bypassPermissions here (unlike grok-cli.js,
        // whose sessions exist to use tools): this lane is chat-only, and the
        // CLI has no flag to strip its tool catalog. With the default
        // permission mode and no interactive stdin, any tool attempt stalls
        // at an unanswerable prompt and the call fails — fail-closed beats
        // silently executing side effects from a context-assembly lane.
        let cmdline =
          `"${resolveGrok()}" --prompt-file "${promptFile}" --output-format streaming-json`
          + ' --no-memory';
        if (model) cmdline += ` --model ${model}`;

        const child = spawn(cmdline, { shell: true, cwd: neutralTmp(), windowsHide: true });

        let text = '';
        let sawError = null;
        let lineBuf = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { execSync(`taskkill /pid ${child.pid} /t /f`, { stdio: 'ignore' }); } catch { /* already gone */ }
          cleanup();
          reject(new Error('grok-sub: timed out waiting for a reply'));
        }, timeoutMs);

        child.stdout.on('data', (chunk) => {
          lineBuf += chunk.toString('utf8');
          let idx;
          while ((idx = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, idx).trim();
            lineBuf = lineBuf.slice(idx + 1);
            if (!line) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev.type === 'text' && typeof ev.data === 'string') text += ev.data;
            else if (ev.type === 'error') sawError = String(ev.message || ev.data || 'grok error');
          }
        });

        child.on('close', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          const blob = `${text}\n${sawError || ''}`;
          if (WALL_RE.test(blob)) {
            reject(new WallError(`grok-sub wall: ${blob.slice(0, 300)}`));
            return;
          }
          if (sawError) {
            reject(new Error(`grok-sub: ${sawError}`));
            return;
          }
          if (!text.trim()) {
            reject(new Error('grok-sub: empty output'));
            return;
          }
          resolve({ text: text.trim() });
        });
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          reject(new Error(`grok-sub: spawn failed: ${err.message}`));
        });
      });
    },
  };
}
