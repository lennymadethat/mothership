'use strict';
// Slice 9.1 — codex-helm.js against fakes only. Nothing here spawns codex,
// runs operator-launch.exe or kills a pid: every launch is an injected fake
// child (EventEmitters), every clock a counter, every pid impossible. The
// fixtures are the shapes MEASURED read-only on codex-cli 0.162.0-alpha.2
// (2026-10-09) — `mcp list --json`, the refused mangled array, `login status`
// on stderr, the `features list` rows, the `debug prompt-input` items.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const helm = require('./codex-helm.js');

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const DOOR = 'C:\\Users\\operator\\Documents\\mothership-access-hub\\bridge\\lib\\operator\\mcp-server.mjs';
const CODEX = 'C:\\Users\\operator\\AppData\\Local\\OpenAI\\Codex\\bin\\9691020b546a15b2\\codex.exe';
const FAKE_VAULT_KEY = 'FAKEVAULTKEY0123456789abcdefFAKE';

// `codex mcp list --json` with the door overrides, his real home (measured:
// six servers; the door entry verbatim; the others stand in by name, the vault
// one with a URL that carries a key — a fake one here).
const doorEntry = (over = {}) => ({
  name: 'mothership', enabled: true, disabled_reason: null,
  transport: { type: 'stdio', command: NODE, args: [DOOR], env: null, env_vars: ['MOTHERSHIP_OP_TOKEN'], cwd: null, ...(over.transport || {}) },
  startup_timeout_sec: 20, tool_timeout_sec: null, auth_status: null, ...(over.top || {}),
});
const otherServers = [
  { name: 'code-review', enabled: true, transport: { type: 'stdio', command: 'node', args: ['x.mjs'], env: null, env_vars: [], cwd: null } },
  { name: 'vault', enabled: true, transport: { type: 'streamable_http', url: `https://vault-mcp.example/mcp?key=${FAKE_VAULT_KEY}`, bearer_token_env_var: null } },
];
const MCP_GOOD = JSON.stringify([...otherServers, doorEntry()]);
// The measured refusal of a mangled array (`args=[C:\…]` without quotes is not TOML → a raw string).
const MCP_MANGLED_STDERR = [
  'Error: failed to load bootstrap configuration',
  'Caused by:',
  `    invalid type: string "[${DOOR.replace(/\\/g, '\\\\')}]", expected a sequence`,
  '    in `mcp_servers.mothership.args`',
].join('\n');
const FEATURES = [
  'daemon_auto_start                        stable             true',
  'goals                                    stable             true',
  'in_app_local_automation                  stable             true',
  'computer_use                             stable             true',
  'browser_use                              stable             true',
  'sleep_tool                               stable             true',
  'memories                                 stable             false',
  'guardianv2.thread_context                removed            false',
  'agent_message_board                      under development  false',
].join('\r\n');
const DESK_MARKER = '# CARL — the desk operator';
const AGENTS_MARKER = 'Every substantive response ends with a plain-English';
const promptItems = ({ desk = true, agents = true } = {}) => JSON.stringify([
  { type: 'message', id: null, role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions> ## Skills A skill is a set of local instructions…' }] },
  { type: 'message', id: null, role: 'developer', content: [{ type: 'input_text', text: '<multi_agent_role>You are `/root`, the primary agent…' }] },
  { type: 'message', id: null, role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for C:\\Users\\operator\\mothership-operator\n\n<INSTRUCTIONS>\n${agents ? `${AGENTS_MARKER} summary block.\n` : ''}${desk ? `${DESK_MARKER}\n\nYou are CARL…\n` : ''}</INSTRUCTIONS>` }] },
  { type: 'message', id: null, role: 'user', content: [{ type: 'input_text', text: '<environment_context> <cwd>C:\\Users\\operator\\mothership-operator</cwd> </environment_context>' }] },
]);

test('the door overrides: TOML single-quoted strings, exactly the map\'s six, no token value anywhere', () => {
  assert.deepEqual(helm.doorOverrides({ nodeExe: NODE, serverPath: DOOR }), [
    '-c', 'forced_login_method="chatgpt"',
    '-c', 'model_provider="openai"',
    '-c', `mcp_servers.mothership.command='${NODE}'`,
    '-c', `mcp_servers.mothership.args=['${DOOR}']`,
    '-c', "mcp_servers.mothership.env_vars=['MOTHERSHIP_OP_TOKEN']",
    '-c', 'mcp_servers.mothership.startup_timeout_sec=20',
  ]);
  assert.deepEqual(helm.turnOverrides({ model: 'gpt-6-astra' }), ['-c', "model='gpt-6-astra'", '-c', "project_doc_fallback_filenames=['CLAUDE.md']"]);
  // A ' (or a control char) cannot sit in a TOML literal string: a basic string with escapes instead.
  assert.equal(helm.tomlString("C:\\it's\\x"), '"C:\\\\it\'s\\\\x"');
  assert.equal(helm.tomlString('a\nb'), '"a\\u000ab"');
  // Never the exec-only flags on these four commands (measured: exit 2, "unexpected argument").
  const steps = helm.probeSteps({ codexExe: CODEX, cmdExe: 'C:\\Windows\\System32\\cmd.exe', nodeExe: NODE, serverPath: DOOR, model: 'gpt-6-astra' });
  assert.deepEqual(steps.map((s) => s.id), ['env', 'version', 'login', 'mcp', 'features', 'prompt']);
  for (const s of steps) for (const f of helm.EXEC_ONLY_FLAGS) assert.equal(s.args.includes(f), false, `${s.id} never carries ${f}`);
  assert.deepEqual(steps[1].args, ['--version']);
  assert.deepEqual(steps[2].args, ['login', 'status', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"']);
  assert.deepEqual(steps[3].args.slice(0, 3), ['mcp', 'list', '--json']);
  assert.deepEqual(steps[5].args.slice(0, 2), ['debug', 'prompt-input']);
  assert.ok(steps[5].args.includes("project_doc_fallback_filenames=['CLAUDE.md']"), 'the desk CLAUDE.md is the project doc');
  for (const s of steps.slice(1)) assert.equal(s.exe, CODEX);
  assert.ok(!JSON.stringify(steps).includes('MOTHERSHIP_OP_TOKEN='), 'the token is named, never valued');
});

test('checkExe: only an absolute, existing codex.exe passes, with its stamp — the bare "codex" PATH lookup, another exe or a moved one is refused by name', () => {
  const stat = (p) => { if (p === CODEX) return { size: 333357008, mtimeMs: 1791954808119, isFile: () => true }; throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
  assert.deepEqual(helm.checkExe(CODEX, { statFile: stat }), { ok: true, path: CODEX, size: 333357008, mtimeMs: 1791954808119, binDir: '9691020b546a15b2' });
  assert.match(helm.checkExe('codex', { statFile: stat }).reason, /not an absolute path to codex\.exe: the probe never launches a PATH lookup/);
  assert.match(helm.checkExe(null, { statFile: stat }).reason, /returned null/);
  assert.match(helm.checkExe('C:\\Windows\\System32\\cmd.exe', { statFile: stat }).reason, /which is not codex\.exe/);
  assert.match(helm.checkExe(CODEX.replace('9691020b546a15b2', '8aaf1547deadbeef'), { statFile: stat }).reason, /codex\.exe is not at .*8aaf1547deadbeef.*ENOENT.*moved it on update/);
  assert.match(helm.checkExe(CODEX, { statFile: () => ({ size: 1, mtimeMs: 1, isFile: () => false }) }).reason, /is not a file/);
});

test('parseDoor: the measured listing is MOUNTED; his other servers are kept by NAME only — the vault URL and its key never leave', () => {
  const d = helm.parseDoor({ stdout: MCP_GOOD, stderr: '', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR });
  assert.equal(d.mounted, true, d.reasons.join('; '));
  assert.deepEqual(d.reasons, []);
  assert.deepEqual(d.otherServers, ['code-review', 'vault']);
  assert.deepEqual(d.entry, { name: 'mothership', enabled: true, transport: { type: 'stdio', command: NODE, args: [DOOR], envKeys: null, env_vars: ['MOTHERSHIP_OP_TOKEN'], cwd: null }, startup_timeout_sec: 20 });
  assert.ok(!JSON.stringify(d).includes(FAKE_VAULT_KEY), 'the vault key is not in the result');
  assert.ok(!JSON.stringify(d).includes('vault-mcp.example'), 'nor its URL');
});

test('a MANGLED -c array (raw string) is "door NOT mounted", never passed off as mounted — the measured refusal (exit 1) and a silently accepted raw string alike', () => {
  // 0.162 refuses the raw string for an array field (measured): exit 1, no JSON.
  const refused = helm.parseDoor({ stdout: '', stderr: MCP_MANGLED_STDERR, exitCode: 1 }, { nodeExe: NODE, serverPath: DOOR });
  assert.equal(refused.mounted, false);
  assert.match(refused.reasons.join(' '), /codex mcp list exited 1: Error: failed to load bootstrap configuration Caused by: invalid type: string .*expected a sequence in `mcp_servers\.mothership\.args`/);
  // A CLI that took the raw string silently (the trap the map met once) lists args as a STRING.
  const silent = JSON.stringify([doorEntry({ transport: { args: `[${DOOR}]` } })]);
  const s = helm.parseDoor({ stdout: silent, stderr: '', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR });
  assert.equal(s.mounted, false, 'exit 0 and a "mothership" entry are not enough');
  assert.match(s.reasons.join(' '), /its args are a string, not an array \(the raw-string fallback: the -c value was not TOML\)/);
  // A string field takes the raw text: a quote that survived the shell is caught by the exact compare.
  const cmd = helm.parseDoor({ stdout: JSON.stringify([doorEntry({ transport: { command: `'${NODE}` } })]), stderr: '', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR });
  assert.equal(cmd.mounted, false);
  assert.match(cmd.reasons.join(' '), /its command is .*not .*node\.exe/);
  // env_vars wrong, a literal env (its VALUE never echoed), wrong timeout, sse, disabled, absent.
  const lit = helm.parseDoor({ stdout: JSON.stringify([doorEntry({ transport: { env: { MOTHERSHIP_OP_TOKEN: 'a-literal-token-value-1234567890abcdef' }, env_vars: ['OTHER'] } })]), stderr: '', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR });
  assert.equal(lit.mounted, false);
  assert.match(lit.reasons.join(' '), /env_vars are \["OTHER"\], not \["MOTHERSHIP_OP_TOKEN"\]/);
  assert.match(lit.reasons.join(' '), /carries a literal env \(MOTHERSHIP_OP_TOKEN\): the token goes by env_vars only/);
  assert.ok(!JSON.stringify(lit).includes('a-literal-token-value'), 'a literal env value is never kept');
  assert.deepEqual(lit.entry.transport.envKeys, ['MOTHERSHIP_OP_TOKEN']);
  const t = helm.parseDoor({ stdout: JSON.stringify([doorEntry({ top: { startup_timeout_sec: 10 }, transport: { type: 'sse' } })]), stderr: '', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR });
  assert.match(t.reasons.join(' '), /transport is "sse", not stdio/);
  assert.match(t.reasons.join(' '), /startup_timeout_sec is 10, not 20/);
  assert.match(helm.parseDoor({ stdout: JSON.stringify([doorEntry({ top: { enabled: false, disabled_reason: 'policy' } })]), exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR }).reasons[0], /the door is disabled \(policy\)/);
  assert.match(helm.parseDoor({ stdout: JSON.stringify(otherServers), exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR }).reasons[0], /no "mothership" server in the list/);
  assert.match(helm.parseDoor({ stdout: 'not json', exitCode: 0 }, { nodeExe: NODE, serverPath: DOOR }).reasons[0], /did not print JSON/);
});

test('parseLogin reads stderr (where codex answers): ChatGPT passes; an API key, no login, or silence do not', () => {
  assert.deepEqual(helm.parseLogin('', 'Logged in using ChatGPT\n'), { mode: 'chatgpt', line: 'Logged in using ChatGPT' });
  assert.equal(helm.parseLogin('', 'Logged in using an API key - sk-proj-abcdefghijklmnopqrstuvwx\n').mode, 'api-key');
  assert.ok(!helm.parseLogin('', 'Logged in using an API key - sk-proj-abcdefghijklmnopqrstuvwx').line.includes('abcdefghijklmnop'), 'a key on the status line is masked');
  assert.equal(helm.parseLogin('', 'Not logged in\n').mode, 'none');
  assert.deepEqual(helm.parseLogin('', ''), { mode: 'unknown', line: null });
});

test('parseFeatures: the measured rows — daemon_auto_start and the sequencing class, multi-word stages, a missing row is null', () => {
  const f = helm.parseFeatures(FEATURES);
  assert.equal(f.count, 9);
  assert.deepEqual(f.watched.daemon_auto_start, { stage: 'stable', on: true });
  assert.deepEqual(f.sequencingOn, ['goals', 'sleep_tool', 'in_app_local_automation', 'computer_use', 'browser_use']);
  assert.equal(helm.parseFeatures('goals  stable  true').watched.computer_use, null);
  assert.deepEqual(helm.parseFeatures('agent_message_board   under development  false').count, 1);
});

test('parsePrompt: the items (type, role, size, a masked head) and which instruction sources are in it', () => {
  const p = helm.parsePrompt(promptItems(), { deskMarker: DESK_MARKER, userAgentsMarker: AGENTS_MARKER });
  assert.equal(p.ok, true);
  assert.deepEqual(p.items.map((i) => [i.type, i.role]), [['message', 'developer'], ['message', 'developer'], ['message', 'user'], ['message', 'user']]);
  assert.equal(p.deskClaudeMd, true);
  assert.equal(p.userAgentsMd, true);
  const without = helm.parsePrompt(promptItems({ desk: false }), { deskMarker: DESK_MARKER, userAgentsMarker: null });
  assert.deepEqual([without.deskClaudeMd, without.userAgentsMd], [false, null]);
  assert.deepEqual(helm.parsePrompt('{"not":"a list"}'), { ok: false, reason: 'codex debug prompt-input printed no input list' });
});

test('parseEnvReadBack: key NAMES only — every vendor key is named, MOTHERSHIP_BRIDGE=1 and PROBE-OK are required', () => {
  const forbidden = (k) => /^CLAUDE/i.test(k) || ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'].includes(String(k).toUpperCase());
  const clean = helm.parseEnvReadBack('PROBE-OK \r\nPATH=C:\\Windows\r\nMOTHERSHIP_BRIDGE=1\r\n', forbidden);
  assert.deepEqual(clean, { marker: true, dirtyKeys: [], bridgeMark: true, keys: 2, clean: true });
  const dirty = helm.parseEnvReadBack('PROBE-OK\r\nOpenAI_Api_Key=sk-x\r\nXAI_API_KEY=x\r\nGOOGLE_API_KEY=y\r\nMOTHERSHIP_BRIDGE=1\r\n', forbidden);
  assert.deepEqual([dirty.clean, dirty.dirtyKeys], [false, ['OpenAI_Api_Key', 'XAI_API_KEY', 'GOOGLE_API_KEY']]);
  assert.ok(!JSON.stringify(dirty).includes('sk-x'), 'never a value');
});

/* ------------------------------------------------- runStep / runProbe ---- */

// A fake operator-launch child: stdout/stderr emitters, stdin.end(), exit+close.
function fakeLaunchChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdout.resume = () => {};
  c.stderr.resume = () => {};
  c.stdinEnded = 0;
  c.stdin = { end: () => { c.stdinEnded += 1; } };
  return c;
}
const RECEIPT = (n) => ({ route: 'b3', childPid: 99999900 + n, parentPid: 99999899, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited', launchMs: 190 + n });

function fakeClock() {
  let now = 5_000;
  let id = 0;
  const timers = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => { const t = { id: ++id, at: now + ms, fn }; timers.push(t); return t.id; },
    clearTimer: (tid) => { const i = timers.findIndex((t) => t.id === tid); if (i >= 0) timers.splice(i, 1); },
    fire: () => { const ts = timers.splice(0); for (const t of ts) { now = Math.max(now, t.at); t.fn(); } },
    timers,
  };
}

test('runStep: closes stdin, reads stdout AND stderr, ends on close, and always ends through the launch\'s own kill; a launch refusal is a step that never ran', async () => {
  const clock = fakeClock();
  let kills = 0;
  let child = null;
  const launch = async () => { child = fakeLaunchChild(); setImmediate(() => { child.stderr.emit('data', Buffer.from('Logged in using ChatGPT\n')); child.emit('exit', 0); child.emit('close', 0); }); return { ok: true, child, receipt: RECEIPT(1), kill: () => { kills += 1; } }; };
  const r = await helm.runStep({ id: 'login', exe: CODEX, args: ['login', 'status'] }, { launch, cwd: 'C:\\x', env: {}, envFile: 'C:\\x\\e.json', ...clock });
  assert.deepEqual([r.launched, r.exitCode, r.how, r.stderr, r.stdout], [true, 0, 'exit', 'Logged in using ChatGPT\n', '']);
  assert.equal(child.stdinEnded, 1, 'stdin closed at once: nothing here reads a prompt');
  assert.equal(kills, 1, 'the launch\'s own kill, never a pid');
  assert.deepEqual(r.launch, { route: 'b3', childPid: 99999901, integrity: 'Medium', elevationType: 'limited', sessionId: 1, hostSessionId: 1, launchMs: 191 });
  // No exit: the step times out and is killed the same way.
  const hang = async () => ({ ok: true, child: fakeLaunchChild(), receipt: RECEIPT(2), kill: () => { kills += 1; } });
  const pending = helm.runStep({ id: 'prompt', exe: CODEX, args: [] }, { launch: hang, ...clock });
  await new Promise((res) => setImmediate(res));
  clock.fire();
  const t = await pending;
  assert.deepEqual([t.how, t.exitCode, kills], ['timeout', null, 2]);
  // A refused launch never ran.
  const no = await helm.runStep({ id: 'mcp', exe: CODEX, args: [] }, { launch: async () => ({ ok: false, status: 'refused', reason: 'the launch receipt failed the de-elevation gate (integrity=High)' }), ...clock });
  assert.deepEqual([no.launched, no.reason], [false, 'the launch receipt failed the de-elevation gate (integrity=High)']);
});
