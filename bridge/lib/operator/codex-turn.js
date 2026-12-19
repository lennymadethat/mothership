'use strict';
// Slice 9.2: launch settings and evidence for one Codex exec turn. No spawning,
// no credentials in receipts, and no model's prose counts as configuration proof.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const helm = require('./codex-helm');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DISABLED = Object.freeze(['daemon_auto_start', 'goals', 'in_app_local_automation']);
const CAPABILITIES = Object.freeze({ receipt: 'turn-start', interrupt: false, steer: false, sendMessage: false, perTurnProcess: true });
const SELF_CHECK = `You are CARL, now using Codex. This is the one-turn Codex self-check, including "what is running?".
Call mcp__mothership__helm_status and mcp__mothership__fleet_list once each. Quote what those calls actually returned, briefly naming what is running. A refusal is a refusal; never invent a successful connection. Do not message, spawn, close, edit or schedule anything during this check. Do not inspect credentials.
State these limits plainly: Codex exec has a turn-start receipt rather than Claude's replay echo; there is no SendMessage gate or mid-turn steering on this helm. End with the usual plain-English summary. The bridge judges the CLI's records and the actual door calls, not your claims about your settings.`;

function argsFor({ threadId, model = helm.DEFAULT_CODEX_MODEL, effort = 'medium', nodeExe, serverPath } = {}) {
  if (threadId && !UUID.test(threadId)) throw new Error('invalid Codex thread id');
  if (!['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) throw new Error('invalid Codex reasoning effort');
  return ['exec', ...(threadId ? ['resume', threadId] : []), '-', '--json', '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox', ...helm.EXEC_ONLY_FLAGS, '-m', model,
    ...helm.doorOverrides({ nodeExe, serverPath }), ...helm.turnOverrides({ model }),
    '-c', `model_reasoning_effort=${helm.tomlString(effort)}`,
    ...DISABLED.flatMap(name => ['--disable', name])];
}

function launchHash({ model, effort, nodeExe, serverPath, cwd, read = fs.readFileSync } = {}) {
  // Resume id and the per-turn secret are deliberately absent; policy and the
  // exact MCP implementation are included, just as for the Claude carry-over.
  return crypto.createHash('sha256').update(JSON.stringify({ args: argsFor({ model, effort, nodeExe, serverPath }), cwd,
    server: read(serverPath, 'utf8') })).digest('hex');
}

function authProof(home, read = fs.readFileSync) {
  try {
    const a = JSON.parse(read(path.join(home, 'auth.json'), 'utf8'));
    return { ok: a.auth_mode === 'chatgpt' && !!(a.tokens && a.tokens.access_token) && !a.OPENAI_API_KEY,
      mode: a.auth_mode === 'chatgpt' ? 'chatgpt' : 'other', apiKeyPresent: !!a.OPENAI_API_KEY };
  } catch { return { ok: false, mode: 'unread', apiKeyPresent: null }; }
}

// Only this thread's native record is read. Bounded chunks avoid loading a
// long conversation into the bridge; no message bodies leave this function.
function findRecord(home, threadId) {
  if (!UUID.test(String(threadId || ''))) return null;
  const walk = (dir, depth) => {
    if (depth > 3) return null;
    let rows; try { rows = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of rows.reverse()) {
      if (e.isFile() && e.name.endsWith(`-${threadId}.jsonl`)) return path.join(dir, e.name);
      if (e.isDirectory() && /^\d{2,4}$/.test(e.name)) { const found = walk(path.join(dir, e.name), depth + 1); if (found) return found; }
    }
    return null;
  };
  return walk(path.join(home, 'sessions'), 0);
}

function readRecord({ home, threadId, sentAt } = {}) {
  const file = findRecord(home, threadId);
  if (!file) return { ok: false, reason: 'Codex native session record is absent; configuration cannot be proved', threadId };
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const chunk = (start, length) => { const b = Buffer.alloc(length); return b.subarray(0, fs.readSync(fd, b, 0, length, start)).toString('utf8'); };
    const head = chunk(0, Math.min(size, 512 * 1024));
    const tailAt = Math.max(0, size - 4 * 1024 * 1024);
    const tail = tailAt ? chunk(tailAt, size - tailAt).split('\n').slice(1).join('\n') : chunk(0, size);
    const rows = text => text.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const meta = rows(head).find(r => r.type === 'session_meta');
    const contexts = rows(tail).filter(r => r.type === 'turn_context' && Date.parse(r.timestamp) >= sentAt);
    const ctx = contexts.at(-1);
    if (!meta || !ctx || meta.payload?.id !== threadId) return { ok: false, reason: 'Codex record lacks matching session metadata or a fresh turn context', threadId };
    const m = meta.payload, c = ctx.payload || {};
    return { ok: true, threadId, file, cliVersion: m.cli_version || null, provider: m.model_provider || null,
      model: c.model || null, cwd: c.cwd || null, approvalPolicy: c.approval_policy || null,
      sandbox: c.sandbox_policy?.type || null, turnId: c.turn_id || null, contextAt: ctx.timestamp };
  } catch (e) { return { ok: false, reason: `Codex record could not be read: ${e.code || e.message}`, threadId }; }
  finally { if (fd != null) fs.closeSync(fd); }
}

function judge({ record, model, cwd, version, resumedThreadId, executableVerified = false, auth, envClean, receipt, doorCalls = [], doorVerified = false, selfCheck = false } = {}) {
  const failures = [];
  const check = (ok, name, detail) => { if (!ok) failures.push({ check: name, detail }); };
  check(record?.ok === true, 'record', record?.reason || 'no Codex native record');
  check(record?.model === model, 'model', `expected ${model}; record reports ${record?.model || 'unknown'}`);
  const norm = p => path.win32.normalize(String(p || '')).toLowerCase().replace(/[\\/]+$/, '');
  check(norm(record?.cwd) === norm(cwd), 'cwd', 'the native turn context must name CARL’s desk');
  check(record?.provider === 'openai', 'provider', 'native session must report openai');
  check(record?.approvalPolicy === 'never' && record?.sandbox === 'danger-full-access', 'permissions', 'native turn context must report never + danger-full-access');
  // session_meta.cli_version is the conversation's birth version, unchanged
  // by exec resume after a CLI upgrade. Current version comes from the exact
  // probed executable we launched, whose stamp is checked again at completion.
  const cliVersion=String(version||'').replace(/^codex-cli\s+/, '');
  const versionShape=/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
  const resumed=UUID.test(resumedThreadId||'')&&resumedThreadId===record?.threadId;
  check(executableVerified===true,'executable','the launched Codex executable must still match its probed stamp');
  check(versionShape.test(cliVersion)&&versionShape.test(record?.cliVersion||'')&&(resumed||record.cliVersion===cliVersion), 'version', 'a new native session must match the launched CLI; a resumed session keeps its creation version');
  check(auth?.ok === true && envClean === true, 'auth', 'ChatGPT login and a vendor-key-free launch are required');
  check(String(receipt?.integrity).toLowerCase() === 'medium' && String(receipt?.elevationType).toLowerCase() === 'limited', 'launch', 'Codex must run at Medium/limited');
  if (selfCheck) {
    check(doorVerified, 'door', 'the bridge must verify this turn’s MCP process parent chain');
    for (const verb of ['op.status', 'fleet.list']) check(doorCalls.some(c => c.verb === verb && c.ok === true), verb, `no successful ${verb} call through this turn’s verified door`);
  }
  return { ok: failures.length === 0, failures, record: record || null,
    door: { verified: doorVerified, calls: doorCalls.map(c => ({ verb: c.verb, ok: c.ok, at: c.at })) },
    auth: { mode: auth?.mode || null, envClean: envClean === true },
    launch: { childPid: receipt?.childPid || null, integrity: receipt?.integrity || null, elevationType: receipt?.elevationType || null, cliVersion, executableVerified:executableVerified===true, resumedThreadId:resumed?resumedThreadId:null } };
}

module.exports = { argsFor, launchHash, authProof, readRecord, findRecord, judge, DISABLED, CAPABILITIES, SELF_CHECK };
