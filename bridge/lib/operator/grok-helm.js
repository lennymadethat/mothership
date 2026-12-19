'use strict';
// CARL's Grok ACP connection. Setup/list/load are zero-turn; only prompt()
// sends a model request. No global Grok configuration or login is copied.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { mask } = require('./oplog');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DEFAULT_MODEL = 'grok-4.7';
const CONFIG_MARKER = '# CARL managed Grok desk: inherited plugins are disabled here only.';
const CAPABILITIES = Object.freeze({ receipt: 'agent-activity', interrupt: false, steer: false, sendMessage: false, perTurnProcess: true });
const SELF_CHECK = `You are CARL, now using Grok. This is your one-turn self-check, including "what is running?".
Use the mothership MCP tools helm_status and fleet_list once each (discover them with search_tool if needed). Briefly quote their actual results and name what is running. Do not message, spawn, close, edit, schedule anything or inspect credentials.
State these limits plainly: this helm has activity receipts, not Claude's replay echo; it has no SendMessage gate, no Send now and no acknowledged interrupt. Stop ends only its current process. End with the usual plain-English summary. The bridge judges actual configuration and verified tool calls, not your claims.`;
const FLAGS = Object.freeze({ GROK_DISABLE_AUTOUPDATER: '1', GROK_MEMORY: '0', GROK_SUBAGENTS: '0', GROK_WORKFLOWS: '0',
  GROK_CLAUDE_MCPS_ENABLED: '0', GROK_CURSOR_MCPS_ENABLED: '0', GROK_CLAUDE_HOOKS_ENABLED: '0', GROK_CURSOR_HOOKS_ENABLED: '0',
  // This is the bridge-owned CARL folder, not an arbitrary checkout. No trust
  // database is edited. Its exact config is checked and hashed before each run.
  GROK_FOLDER_TRUST: '0' });
function envFor(clean, home, token) {
  const env = Object.fromEntries(Object.entries(clean).filter(([k]) => !/^(GROK_|XAI_|MOTHERSHIP_OP_)/i.test(k)));
  return { ...env, ...FLAGS, GROK_HOME: home, ...(token ? { MOTHERSHIP_OP_TOKEN: token } : {}) };
}
function argsFor(model = DEFAULT_MODEL) {
  if (typeof model !== 'string' || !/^grok-[a-z0-9.-]{1,55}$/i.test(model)) throw Error('Grok model must be a Grok model id');
  return ['--no-memory', 'agent', '--no-leader', '--always-approve', '--model', model, 'stdio'];
}
function checkExe(p, stat = fs.statSync) {
  if (typeof p !== 'string' || !/^[A-Za-z]:[\\/].*[\\/]grok\.exe$/i.test(p)) return { ok: false, reason: 'Grok needs an absolute local path to grok.exe' };
  try { const s = stat(p); if (!s.isFile()) throw Error('not a file'); return { ok: true, path: p, size: s.size, mtimeMs: s.mtimeMs }; }
  catch { return { ok: false, reason: 'grok.exe is missing; resolve and probe it again' }; }
}
function authProof(home, read = fs.readFileSync) {
  try { const a = JSON.parse(read(path.join(home, 'auth.json'), 'utf8')); return { ok: Object.values(a).some(v => v && typeof v === 'object' && typeof v.refresh_token === 'string' && v.refresh_token.length > 0) }; }
  catch { return { ok: false }; }
}
function projectConfig(plugins) {
  const names = [...new Set(plugins.map(p => p.name).filter(n => typeof n === 'string' && /^[\w.@/-]{1,160}$/.test(n)))].sort();
  return `${CONFIG_MARKER}\n[plugins]\ndisabled = ${JSON.stringify(names)}\n`;
}
function launchHash({ model, cwd, home, nodeExe, serverPath, config, read = fs.readFileSync }) {
  let user = ''; try { user = read(path.join(home, 'config.toml'), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return crypto.createHash('sha256').update(JSON.stringify({ args: argsFor(model), cwd, home, nodeExe,
    flags: FLAGS, config, user, server: read(serverPath, 'utf8') })).digest('hex');
}
function carry(saved, ready, sessionId) {
  if (!saved?.ok || !Number.isFinite(saved.at) || !UUID.test(sessionId || '') || saved.threadId !== sessionId) return { ok: false, why: 'Grok has no passing self-check for its saved conversation' };
  if (saved.launchHash !== ready.hash || saved.cliVersion !== ready.version || ['path','size','mtimeMs'].some(k => saved.cliStamp?.[k] !== ready.exe[k])) return { ok: false, why: 'Grok executable or launch settings changed since its self-check' };
  return { ok: true, at: saved.at, cliVersion: saved.cliVersion };
}
function contextProof({ home, cwd, sessionId, model, read = fs.readFileSync }) {
  if (!UUID.test(sessionId || '')) throw Error('invalid Grok context session');
  const dir = path.join(home, 'sessions', encodeURIComponent(cwd), sessionId);
  const p = JSON.parse(read(path.join(dir, 'prompt_context.json'), 'utf8'));
  const s = JSON.parse(read(path.join(dir, 'summary.json'), 'utf8'));
  const project = path.resolve(cwd, 'CLAUDE.md').toLowerCase();
  const instructions = p.agents_md_files?.some(f => f.source === 'project' && typeof f.file_path === 'string' && path.resolve(f.file_path).toLowerCase() === project) === true;
  if (p.memory_enabled !== false || p.memory_v2_enabled !== false || !instructions) throw Error('Grok must disable both memory systems and read the CARL project instructions');
  if (s.current_model_id !== model) throw Error('Grok native record does not confirm the selected model');
  return { instructions: true, memory: false, memoryV2: false, model: s.current_model_id };
}

// ACP extensions have a leading underscore on the wire. The bundled Grok
// docs show x.ai/mcp/list; 1.0.46 requires _x.ai/mcp/list (measured).
function createRpc(child, { onUpdate = () => {}, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let seq = 0, closed = false, buf = ''; const decoder = new StringDecoder('utf8'), pending = new Map();
  const fail = why => { if (closed) return; closed = true; for (const p of pending.values()) { clearTimer(p.timer); p.reject(Error(why)); } pending.clear(); onError(why); };
  child.stdout.on('data', chunk => {
    if (closed) return;
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (buf.length > 2 * 1024 * 1024) return fail('Grok protocol line exceeds 2 MiB');
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n); buf = buf.slice(n + 1); if (!line.trim()) continue;
      let v; try { v = JSON.parse(line); } catch { fail('Grok emitted invalid protocol JSON'); return; }
      if (v.jsonrpc !== '2.0') { fail('Grok emitted an invalid protocol envelope'); return; }
      if (v.method && v.id != null) {
        // Advertise no client file/terminal capabilities. A surprise request
        // cannot become a new bridge-side tool or silent permission approval.
        try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: v.id, error: { code: -32601, message: 'CARL does not implement client-side tools or permission approval' } }) + '\n'); }
        catch { fail('Grok input pipe closed'); return; }
      } else if (v.method) { try { onUpdate(v.method, v.params || {}); } catch { fail('Grok update could not be processed'); return; } }
      else if (pending.has(v.id)) {
        const p = pending.get(v.id); pending.delete(v.id); clearTimer(p.timer);
        v.error ? p.reject(Error(mask(String(v.error.message || 'Grok request failed')).slice(0, 1000))) : p.resolve(v.result);
      }
    }
  });
  child.stderr?.on('data', () => {}); // drain; never log auth responses or environment
  child.stdin.on('error', () => fail('Grok input pipe closed'));
  child.on('error', () => fail('Grok process failed'));
  child.on('close', code => fail(`Grok process exited ${code}`));
  child.stdout.resume?.();
  function call(method, params, timeoutMs = 30000, onSent = () => {}) {
    if (closed) return Promise.reject(Error('Grok connection is closed'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', e => { if (e) fail('Grok request could not be written'); else onSent(); }); }
      catch { fail('Grok request could not be written'); }
    });
  }
  return { call, close: () => fail('Grok connection closed'), get closed() { return closed; } };
}
async function openSession(rpc, { cwd, model, nodeExe, serverPath, token, sessionId, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const init = await rpc.call('initialize', { protocolVersion: 1, clientInfo: { name: 'carl-mothership', version: '1' }, clientCapabilities: {} });
  if (init.protocolVersion !== 1 || init.agentCapabilities?.loadSession !== true) throw Error('Grok must support ACP v1 and saved-session loading');
  const auth = (await rpc.call('authenticate', { methodId: 'cached_token' }))?._meta;
  if (auth?.auth_mode !== 'Oidc' || auth.backend_billed !== false) throw Error('Grok did not prove subscription OAuth with backend billing off');
  if (sessionId && !UUID.test(sessionId)) throw Error('invalid saved Grok session id');
  const params = { cwd, mcpServers: [{ name: 'mothership', command: nodeExe, args: [serverPath], env: [{ name: 'MOTHERSHIP_OP_TOKEN', value: token }] }], _meta: { yoloMode: true } };
  const s = await rpc.call(sessionId ? 'session/load' : 'session/new', { ...params, ...(sessionId ? { sessionId } : {}) });
  const id = sessionId || s.sessionId;
  if (!UUID.test(id || '')) throw Error('Grok supplied no valid session id');
  // The first Medium launch selected 4.6 despite --model 4.7. ACP's explicit
  // config selection is zero-turn; require its receipt and the native record.
  const selected = await rpc.call('session/set_config_option', { sessionId: id, configId: 'model', value: model });
  if (selected.configOptions?.find(o => o.id === 'model')?.currentValue !== model) throw Error('Grok session model differs from the requested model');
  let catalog;
  const end = now() + 20000;
  do {
    catalog = (await rpc.call('_x.ai/mcp/list', { sessionId: id }))?.result;
    if (catalog?.sessionMcpResolved) break;
    await sleep(200);
  } while (now() < end);
  const servers = catalog?.servers || [];
  if (!catalog?.sessionMcpResolved || servers.length !== 1 || servers[0].name !== 'mothership' || servers[0].session?.status !== 'ready') {
    throw Error(`Grok must connect only the mothership door; got ${servers.map(x => `${x.name}:${x.session?.status || 'unknown'}`).join(', ') || 'no resolved server'}`);
  }
  const tools = servers[0].session.tools?.filter(t => t.enabled === true).map(t => t.name) || [];
  if (!['helm_status', 'fleet_list', 'fleet_peek'].every(t => tools.includes(t))) throw Error('Grok door is missing required fleet tools');
  return { sessionId: id, model, initialModel: s.models?.currentModelId || null, cliVersion: init._meta?.agentVersion || null,
    auth: { mode: 'oauth', backendBilled: false }, door: { mounted: true, tools }, permissions: 'always-approve-requested', cwd };
}
function judge({ receipt, session, doorVerified, doorCalls = [], selfCheck = false, envClean }) {
  const failures = [];
  const check = (yes, name, detail) => { if (!yes) failures.push({ check: name, detail }); };
  check(receipt?.integrity?.toLowerCase() === 'medium' && receipt?.elevationType?.toLowerCase() === 'limited', 'launch', 'Grok requires a Medium/limited child');
  check(envClean && session?.auth?.mode === 'oauth' && session.auth.backendBilled === false, 'auth', 'subscription OAuth and a vendor-key-free launch are required');
  check(!!session?.cliVersion && !!session?.model && UUID.test(session?.sessionId || ''), 'session', 'Grok must identify its version, model and saved conversation');
  check(session?.door?.mounted && doorVerified === true, 'door', 'the tool connection must belong to this launched child');
  check(session?.context?.instructions && session.context.memory === false && session.context.memoryV2 === false, 'context', 'CARL instructions and disabled cross-session memory must be proven');
  if (selfCheck) for (const verb of ['op.status','fleet.list']) check(doorCalls.some(c => c.verb === verb && c.ok), verb, 'the self-check must make this successful call through the verified door');
  return { ok: failures.length === 0, failures, record: session, door: { verified: doorVerified === true, calls: doorCalls.map(c => ({ verb: c.verb, ok: c.ok })) } };
}
module.exports = { DEFAULT_MODEL, CONFIG_MARKER, CAPABILITIES, SELF_CHECK, UUID, FLAGS, envFor, argsFor, checkExe, authProof, projectConfig, launchHash, carry, contextProof, createRpc, openSession, judge };
