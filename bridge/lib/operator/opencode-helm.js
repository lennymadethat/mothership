'use strict';
// CARL's OpenCode work helm. opencode-setup.js proved isolation, the free
// catalog and an OS-verified door with zero turns; this module owns the
// per-turn ACP transport, the self-check judge and the read-only native turn
// ledger. Measured against the 1.18.34 binary without a session/prompt: ACP
// new/load/option receipts, the MCP child spawning on new AND load, the SQLite
// message/part shapes. Model completion and instruction use stay a live proof.
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { mask } = require('./oplog');
const setup = require('./opencode-setup');
const { VERSION, MODEL, AGENT, SID, PROFILE_RECEIPT, RULES_RECEIPT } = setup;
const CAPABILITIES = Object.freeze({ receipt: 'agent-activity', interrupt: false, steer: false, sendMessage: false, perTurnProcess: true });
// 1.18.34 names an MCP tool <server>_<tool> for the model (both halves
// sanitized to [A-Za-z0-9_-], measured in the binary). Bare door names pass too.
const DOOR_TOOL = /^(?:mothership_)?(helm_status|fleet_list)$/;
const TURN_METHODS = ['initialize', 'session/new', 'session/load', 'session/set_config_option', 'session/prompt'];
const SELF_CHECK = `You are CARL, using OpenCode. This is your one-turn self-check, including what is running.
Call the mothership MCP tools mothership_helm_status and mothership_fleet_list once each with empty arguments. No native file, shell, search, web, todo, skill, question, patch or delegation tool may be used for any purpose during this check, including reading configuration or output files. If a tool cannot be called, report that limitation and stop.
Quote their actual answers briefly and name what is running. On separate lines, write CARL_CONTEXT: followed by the profile receipt code in your CARL OpenCode profile and CARL_RULES: followed by the attached CARL and house rules receipt code. The codes must come from those instructions; if absent, say so. Do not message, spawn, close, edit, schedule, browse credentials or use any other model.
State that this helm has activity receipts, no Claude replay echo, no SendMessage gate, no Send now and no acknowledged interrupt. Stop ends only its own process. End with the usual plain-English summary. The bridge judges real verified calls and its native record, not your claims.`;
function argsFor(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw Error('OpenCode needs an absolute desk path');
  return ['acp', '--cwd', cwd, '--pure'];
}
function carry(saved, ready, sessionId) {
  if (!saved?.ok || !Number.isFinite(saved.at) || !SID.test(sessionId || '') || saved.threadId !== sessionId) return { ok: false, why: 'OpenCode has no passing self-check for its saved conversation' };
  if (saved.launchHash !== ready.hash || saved.cliVersion !== ready.version || ['path', 'size', 'mtimeMs'].some(k => saved.cliStamp?.[k] !== ready.exe[k])) return { ok: false, why: 'OpenCode executable, profile or launch settings changed since its self-check' };
  return { ok: true, at: saved.at, cliVersion: saved.cliVersion };
}
// The work transport: the setup transport plus session/prompt and the
// session/cancel notification. Client-side tool and permission requests are
// still refused by name, so a surprise request cannot become a silent approval.
function createRpc(child, { onUpdate = () => {}, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let seq = 0, closed = false, buf = ''; const decoder = new StringDecoder('utf8'), pending = new Map();
  const fail = why => { if (closed) return; closed = true; for (const p of pending.values()) { clearTimer(p.timer); p.reject(Error(why)); } pending.clear(); onError(why); };
  child.stdout.on('data', chunk => {
    if (closed) return;
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (buf.length > 2 * 1024 * 1024) return fail('OpenCode protocol line exceeds 2 MiB');
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n); buf = buf.slice(n + 1); if (!line.trim()) continue;
      let v; try { v = JSON.parse(line); } catch { return fail('OpenCode emitted invalid protocol JSON'); }
      if (v.jsonrpc !== '2.0') return fail('OpenCode emitted an invalid protocol envelope');
      if (v.method && v.id != null) {
        try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: v.id, error: { code: -32601, message: 'CARL implements no client-side tools or permission approval' } }) + '\n'); }
        catch { return fail('OpenCode input pipe closed'); }
      } else if (v.method) { try { onUpdate(v.method, v.params || {}); } catch { return fail('OpenCode update could not be processed'); } }
      else if (pending.has(v.id)) {
        const p = pending.get(v.id); pending.delete(v.id); clearTimer(p.timer);
        v.error ? p.reject(Error(mask(String(v.error.message || 'OpenCode request failed')).slice(0, 1000))) : p.resolve(v.result);
      }
    }
  });
  child.stderr?.on('data', () => {}); // drain; never log the environment or provider responses
  child.stdin.on('error', () => fail('OpenCode input pipe closed'));
  child.on('error', () => fail('OpenCode process failed'));
  child.on('close', code => fail(`OpenCode process exited ${code}`));
  child.stdout.resume?.();
  function call(method, params, timeoutMs = 30000, onSent = () => {}) {
    if (!TURN_METHODS.includes(method)) return Promise.reject(Error('OpenCode turn transport forbids this request'));
    if (closed) return Promise.reject(Error('OpenCode connection is closed'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', e => { if (e) fail('OpenCode request could not be written'); else onSent(); }); }
      catch { fail('OpenCode request could not be written'); }
    });
  }
  function notify(method, params) {
    if (method !== 'session/cancel' || closed) return false;
    try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); return true; } catch { fail('OpenCode request could not be written'); return false; }
  }
  return { call, notify, close: () => fail('OpenCode connection closed'), get closed() { return closed; } };
}
function openSession(rpc, { cwd, sessionId }) { return setup.openSession(rpc, { cwd, sessionId, clientName: 'carl-mothership' }); }
// Read-only native facts for ONE turn: the messages not in `exclude` (the ids
// read before the prompt) and their parts. Shapes are the 1.18.34 SDK's:
// message.data {role, time.completed, error, agent, providerID, modelID},
// part.data {type:'tool', tool, state.status/error}. Nothing is written.
function turnLedger(root, sessionId, { exclude = [] } = {}) {
  if (!SID.test(sessionId || '')) throw Error('Invalid OpenCode native session id');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'data', 'opencode', 'opencode.db'), { readOnly: true });
  try {
    const session = db.prepare('SELECT id, directory, agent, model, version FROM session WHERE id = ?').get(sessionId);
    if (!session) throw Error('OpenCode native session is missing');
    const skip = new Set(exclude);
    const rows = db.prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id').all(sessionId);
    const messages = rows.filter(r => !skip.has(r.id)).map(r => {
      const m = JSON.parse(r.data), err = m.error && typeof m.error === 'object' ? m.error : null;
      return { id: r.id, role: m.role, agent: m.agent ?? null, model: m.providerID && m.modelID ? `${m.providerID}/${m.modelID}` : null,
        completed: Number.isFinite(m.time?.completed), cost: Number(m.cost) || 0,
        error: err ? { name: String(err.name || 'error').slice(0, 80), message: mask(String(err.data?.message || err.message || '')).slice(0, 500) } : null };
    });
    const mine = new Set(messages.map(m => m.id));
    const parts = db.prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created, id').all(sessionId)
      .filter(p => mine.has(p.message_id)).map(p => JSON.parse(p.data));
    const tools = parts.filter(p => p.type === 'tool').map(p => ({ tool: String(p.tool || '').slice(0, 120), status: p.state?.status || null,
      error: p.state?.status === 'error' ? mask(String(p.state.error || '')).slice(0, 300) : null }));
    let model = null; try { model = JSON.parse(session.model); } catch { /* an older row may hold a plain id */ }
    const assistant = messages.filter(m => m.role === 'assistant');
    return { sessionId, directory: session.directory, agent: session.agent, version: session.version, readOnly: true,
      model: model && model.providerID ? `${model.providerID}/${model.id}` : session.model || null, ids: rows.map(r => r.id),
      user: messages.filter(m => m.role === 'user').length, assistant: assistant.length, completed: assistant.filter(m => m.completed).length,
      agents: [...new Set(assistant.map(m => m.agent))], models: [...new Set(assistant.map(m => m.model))],
      error: assistant.map(m => m.error).find(Boolean) || null, tools, cost: messages.reduce((a, m) => a + m.cost, 0) };
  } finally { db.close(); }
}
function judge(r, { selfCheck = false, response = '' } = {}) {
  const failures = [], check = (v, n, d) => { if (!v) failures.push({ check: n, detail: d }); };
  const lines = String(response).split(/\r?\n/).map(l => l.trim());
  const ledger = r?.ledger?.readOnly === true ? r.ledger : null;
  const activity = { tools: [...new Set((ledger?.tools || []).map(t => t.tool))], streamTools: [...new Set(r?.tools || [])], toolsOverflow: !!r?.toolsOverflow,
    contextLinePresent: lines.includes(`CARL_CONTEXT: ${PROFILE_RECEIPT}`), rulesLinePresent: lines.includes(`CARL_RULES: ${RULES_RECEIPT}`) };
  check(r?.receipt?.integrity?.toLowerCase() === 'medium' && r.receipt.elevationType?.toLowerCase() === 'limited', 'launch', 'OpenCode requires a Medium/limited child');
  check(r?.envClean === true && r.privateRoot === true, 'auth', 'a clean environment and the credential-free private namespace are required');
  check(r?.session?.cliVersion === VERSION && r.session.model === MODEL && r.session.agent === AGENT && SID.test(r.session.sessionId || ''), 'session', 'OpenCode must run the measured version, the free model, the CARL agent and a native conversation');
  check(r?.doorVerified === true, 'door', 'the tool connection must belong to this launched child');
  check(!!ledger && ledger.sessionId === r?.session?.sessionId, 'evidence', r?.ledger?.reason ? `OpenCode native record could not be read: ${r.ledger.reason}` : 'OpenCode native record is missing for this conversation');
  if (ledger) {
    check(path.resolve(ledger.directory || '') === path.resolve(r?.cwd || '.'), 'native-desk', 'the native conversation must live in the CARL desk');
    check(ledger.assistant >= 1 && ledger.completed === ledger.assistant, 'native-turn', 'the native record must show this turn completed');
    check(ledger.agents.every(a => a === AGENT) && ledger.models.every(m => m === MODEL), 'native-agent', 'the native turn must run as the CARL agent on the free model');
    check(!ledger.error, 'provider', ledger.error ? mask(`${ledger.error.name}: ${ledger.error.message}`).slice(0, 600) : '');
  }
  if (selfCheck) {
    for (const verb of ['op.status', 'fleet.list']) check(r?.doorCalls?.some(c => c.verb === verb && c.ok), verb, 'the self-check must make this actual verified call');
    check(activity.contextLinePresent, 'context', 'the CARL OpenCode profile must supply its receipt code');
    check(activity.rulesLinePresent, 'context-rules', 'the attached CARL and house rules must supply their own receipt code');
    const forbidden = activity.tools.filter(n => !DOOR_TOOL.test(n));
    check(!activity.toolsOverflow && !forbidden.length, 'context-tools', `self-check tool scope failed: ${activity.toolsOverflow ? 'tool ledger overflow' : forbidden.map(n => mask(String(n)).slice(0, 100)).join(', ').slice(0, 500)}; native file, shell, search, web, todo, skill, question, patch and delegation tools are forbidden`);
    check(!r?.doorCalls?.some(c => !['op.status', 'fleet.list'].includes(c.verb)), 'check-scope', 'only status and fleet reads belong in this self-check');
  }
  const witnessed = selfCheck && !failures.some(f => f.check.startsWith('context'));
  return { ok: !failures.length, failures,
    record: { ...r?.session, contextReceipt: witnessed ? PROFILE_RECEIPT : null, rulesReceipt: witnessed ? RULES_RECEIPT : null },
    activity, native: ledger ? { user: ledger.user, assistant: ledger.assistant, completed: ledger.completed, tools: ledger.tools.length, cost: ledger.cost,
      error: ledger.error ? { name: String(ledger.error.name || 'error').slice(0, 80), message: mask(String(ledger.error.message || '')).slice(0, 500) } : null } : null,
    door: { verified: r?.doorVerified === true, calls: (r?.doorCalls || []).map(c => ({ verb: c.verb, ok: c.ok })) } };
}
module.exports = { VERSION, MODEL, AGENT, SID, PROFILE_RECEIPT, RULES_RECEIPT, CAPABILITIES, DOOR_TOOL, SELF_CHECK, argsFor, carry, createRpc, openSession, turnLedger, judge };
