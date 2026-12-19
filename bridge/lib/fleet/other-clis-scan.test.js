const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const scan = require('./other-clis-scan.js');

/* What these stand for (the reach build, 2026-10-20):
 *  - discovery reads each CLI's OWN store, read-only, from a home folder the TEST built in a
 *    temp dir: never the real ~/.codex, ~/.grok, opencode, agy or muse stores
 *  - a store that is missing is "absent" (that CLI was never used here), not a fault; a store
 *    that is there and unreadable is an error named for that CLI alone
 *  - sub-agent rows, automated folders and a crowd from one folder never push Lenny's real
 *    sessions off the board
 *  - a peek returns user and assistant text only, oldest first, capped, as plain data */

const NOW = Date.parse('2026-10-20T20:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const U = (n) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`.slice(-36);

function homeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'oclis-')); }
const mk = (p) => fs.mkdirSync(p, { recursive: true });
const write = (p, t) => { mk(path.dirname(p)); fs.writeFileSync(p, t); };
const jl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
function db(file, sqls) { mk(path.dirname(file)); const d = new DatabaseSync(file); for (const s of sqls) d.exec(s); d.close(); }

function buildCodex(home) {
  const thr = 'create table threads (id text primary key, cwd text, title text, name text, updated_at integer, updated_at_ms integer, source text, model text, agent_role text, agent_nickname text, archived integer, originator text)';
  const ins = (id, o) => `insert into threads values ('${id}', '${(o.cwd || 'C:\\Users\\operator\\Documents\\app').replace(/'/g, "''")}', '${o.title || 't'}', ${o.name ? `'${o.name}'` : 'null'}, ${Math.floor((NOW - o.ago) / 1000)}, ${NOW - o.ago}, '${o.source || 'vscode'}', '${o.model || 'gpt-6-astra'}', ${o.role ? `'${o.role}'` : 'null'}, ${o.nick ? `'${o.nick}'` : 'null'}, ${o.archived ? 1 : 0}, 'Codex Desktop')`;
  db(path.join(home, '.codex', 'state_5.sqlite'), [thr,
    ins(U(1), { ago: 5 * MIN, title: 'Fix the login', cwd: '\\\\?\\C:\\Users\\operator\\Documents\\app' }),
    ins(U(2), { ago: 6 * MIN, title: 'guardian helper', role: 'guardian' }),
    ins(U(3), { ago: 7 * MIN, title: 'sub', nick: 'Euler' }),
    ins(U(4), { ago: 8 * MIN, title: 'archived', archived: true }),
    ins(U(5), { ago: 20 * DAY, title: 'too old' })]);
  db(path.join(home, '.codex', 'thread_history_1.sqlite'), [
    'create table thread_turns (thread_id text, turn_id text, rollout_ordinal integer, status text)',
    'create table thread_items (thread_id text, turn_id text, item_id text, rollout_ordinal integer, created_at_ms integer, item_json text, item_type text)',
    `insert into thread_turns values ('${U(1)}', 't1', 1, 'completed')`,
    `insert into thread_turns values ('${U(1)}', 't2', 2, 'inProgress')`,
    `insert into thread_items values ('${U(1)}', 't1', 'a', 1, ${NOW - 9 * MIN}, '${JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: 'fix it' }] })}', 'userMessage')`,
    `insert into thread_items values ('${U(1)}', 't1', 'b', 2, ${NOW - 8 * MIN}, '${JSON.stringify({ type: 'agentMessage', text: 'done, see the diff' })}', 'agentMessage')`,
    `insert into thread_items values ('${U(1)}', 't1', 'c', 3, ${NOW - 7 * MIN}, '${JSON.stringify({ type: 'reasoning', text: 'secret thoughts' })}', 'reasoning')`]);
}

function buildOpencode(home) {
  db(path.join(home, '.local', 'share', 'opencode', 'opencode.db'), [
    'create table session (id text primary key, directory text, title text, time_updated integer, time_created integer, parent_id text)',
    'create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text)',
    'create table part (id text primary key, message_id text, session_id text, time_created integer, time_updated integer, data text)',
    `insert into session values ('ses_AbCdEfGhIjKl1', 'C:/Users/operator/Documents/app', 'Add a button', ${NOW - 4 * MIN}, ${NOW - 9 * MIN}, null)`,
    `insert into session values ('ses_childchildchild2', 'C:/Users/operator/Documents/app', 'sub task', ${NOW - 3 * MIN}, ${NOW - 9 * MIN}, 'ses_AbCdEfGhIjKl1')`,
    `insert into message values ('m1', 'ses_AbCdEfGhIjKl1', ${NOW - 6 * MIN}, ${NOW - 6 * MIN}, '${JSON.stringify({ role: 'user', time: { created: NOW - 6 * MIN } })}')`,
    `insert into message values ('m2', 'ses_AbCdEfGhIjKl1', ${NOW - 5 * MIN}, ${NOW - 5 * MIN}, '${JSON.stringify({ role: 'assistant', modelID: 'big-pickle', providerID: 'opencode', time: { created: NOW - 5 * MIN } })}')`,
    `insert into part values ('p1', 'm1', 'ses_AbCdEfGhIjKl1', ${NOW - 6 * MIN}, ${NOW - 6 * MIN}, '${JSON.stringify({ type: 'text', text: 'add a button please' })}')`,
    `insert into part values ('p2', 'm2', 'ses_AbCdEfGhIjKl1', ${NOW - 5 * MIN}, ${NOW - 5 * MIN}, '${JSON.stringify({ type: 'text', text: 'added it' })}')`,
    `insert into part values ('p3', 'm2', 'ses_AbCdEfGhIjKl1', ${NOW - 5 * MIN}, ${NOW - 5 * MIN}, '${JSON.stringify({ type: 'tool', tool: 'bash' })}')`]);
}

function buildAgy(home) {
  db(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'), [
    'create table conversation_summaries (conversation_id text, title text, preview text, step_count integer, last_modified_time text, workspace_uris text, status text, source text, project_id text, agent_name text, parent_conversation_id text, nesting_depth integer, battle_id text, winning_conversation_id text, not_fully_idle integer, killed integer, last_user_input_time text, last_user_input_step_index integer, app_data_dir text, raw_summary text, group_id text)',
    `insert into conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, status, killed, parent_conversation_id) values ('${U(7)}', 'Poster', 6, '${new Date(NOW - 2 * MIN).toISOString().replace('T', ' ').replace('Z', '0000+00:00')}', '["file:///C:/Users/operator/Documents/app"]', 'CASCADE_RUN_STATUS_RUNNING', 0, '')`,
    `insert into conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, status, killed, parent_conversation_id) values ('${U(8)}', 'Namer', 2, '${new Date(NOW - 3 * MIN).toISOString().replace('T', ' ').replace('Z', '0000+00:00')}', '["file:///C:/Users/operator/Documents/shelf/data/name-cache"]', 'CASCADE_RUN_STATUS_IDLE', 0, '')`,
    `insert into conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, status, killed, parent_conversation_id) values ('${U(9)}', 'child', 2, '${new Date(NOW - 3 * MIN).toISOString().replace('T', ' ').replace('Z', '0000+00:00')}', '["file:///C:/Users/operator/Documents/app"]', 'CASCADE_RUN_STATUS_IDLE', 0, '${U(7)}')`]);
  write(path.join(home, '.gemini', 'antigravity-cli', 'brain', U(7), '.system_generated', 'logs', 'transcript.jsonl'), jl([
    { type: 'USER_INPUT', content: '<USER_REQUEST>\nmake a poster\n</USER_REQUEST>', created_at: new Date(NOW - 3 * MIN).toISOString() },
    { type: 'GENERIC', content: 'noise' },
    { type: 'PLANNER_RESPONSE', content: 'poster made', created_at: new Date(NOW - 2 * MIN).toISOString() }]));
}

function buildGrok(home) {
  const bucket = path.join(home, '.grok', 'sessions', 'C%3A%5CUsers%5Clenny%5CDocuments%5Capp');
  const sid = U(10);
  write(path.join(bucket, sid, 'summary.json'), JSON.stringify({ info: { id: sid, cwd: 'C:/Users/operator/Documents/app' }, updated_at: new Date(NOW - 9 * MIN).toISOString(), generated_title: 'Tidy the repo', current_model_id: 'grok-4.7' }));
  write(path.join(bucket, sid, 'events.jsonl'), jl([{ type: 'turn_started' }, { type: 'turn_ended' }, { type: 'turn_started' }]));
  write(path.join(bucket, sid, 'chat_history.jsonl'), jl([
    { type: 'system', content: 'system prompt' }, { type: 'user', content: 'tidy the repo' },
    { type: 'assistant', content: [{ type: 'text', text: 'tidied' }] }, { type: 'tool', content: 'ls' }]));
  const temp = path.join(home, '.grok', 'sessions', 'C%3A%5CUsers%5Clenny%5CAppData%5CLocal%5CTemp%5Cgrok-image-1');
  const tid = U(11);
  write(path.join(temp, tid, 'summary.json'), JSON.stringify({ info: { id: tid, cwd: 'C:\\Users\\operator\\AppData\\Local\\Temp\\grok-image-1' }, updated_at: new Date(NOW - MIN).toISOString(), generated_title: 'one-shot' }));
}

function buildMuse(home) {
  const dir = path.join(home, '.local', 'share', 'muse', 'sessions', '2026', '10', '20', U(12));
  const rec = (seq, payload_type, payload, extra = {}) => ({ schema_version: 1, sequence: seq, payload_type, payload, recorded_at: (NOW - 20 * MIN + seq * 1000) * 1000, ...extra });
  write(path.join(dir, 'session.jsonl'), jl([
    rec(1, 'runtime.session.metadata', { kind: 'metadata', record: { workspace_root: '\\\\?\\C:\\Users\\operator\\Documents\\app', model_id: 'muse-wonder-full-1.0' } }),
    rec(2, 'runtime.session', { kind: 'run', run_id: 'r', event: { kind: 'started', prompt: 'say hi' } }),
    rec(3, 'runtime.session', { kind: 'run', run_id: 'r', event: { kind: 'assistant_message_committed', text: 'hi' } }),
    rec(4, 'runtime.session', { kind: 'run', run_id: 'r', event: { kind: 'terminal', terminal: 'completed' } }),
    rec(5, 'session.end', { kind: 'session_end', record: {} })]));
  fs.utimesSync(path.join(dir, 'session.jsonl'), new Date(NOW - 15 * MIN), new Date(NOW - 15 * MIN));
}

const ctxOpts = (home) => ({ home, now: NOW });

test('a home with none of the five stores: every CLI is "absent", none is an error, nothing is thrown', () => {
  const home = homeDir();
  const r = scan.scan({ ...ctxOpts(home), procs: [] });
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.errors, {});
  assert.deepEqual([...r.absent].sort(), ['antigravity', 'codex', 'grok', 'muse', 'opencode']);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a store that exists but cannot be read is that CLI\'s error alone; the others still answer', () => {
  const home = homeDir();
  buildOpencode(home);
  write(path.join(home, '.codex', 'state_5.sqlite'), 'this is not a sqlite file at all, just text');
  const r = scan.scan({ ...ctxOpts(home), procs: [] });
  assert.match(r.errors.codex, /Codex threads unreadable/);
  assert.equal(r.rows.filter((x) => x.cli === 'opencode').length, 1);
  assert.ok(!r.absent.includes('codex'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('codex: recent top-level threads only (guardian, sub-agent, archived and old rows are skipped), cwd cleaned, newest turn status read', () => {
  const home = homeDir(); buildCodex(home);
  const r = scan.scan({ ...ctxOpts(home), clis: ['codex'], procs: [] });
  assert.equal(r.rows.length, 1);
  const x = r.rows[0];
  assert.equal(x.sessionId, U(1));
  assert.equal(x.cwd, 'C:\\Users\\operator\\Documents\\app', 'the \\\\?\\ prefix is gone');
  assert.equal(x.title, 'Fix the login');
  assert.equal(x.model, 'gpt-6-astra');
  assert.equal(x.lastActiveMs, NOW - 5 * MIN);
  assert.equal(x.storeBusy, true, 'the newest turn is inProgress');
  fs.rmSync(home, { recursive: true, force: true });
});

test('opencode: sub-sessions are skipped; the model and a busy assistant message are read', () => {
  const home = homeDir(); buildOpencode(home);
  const r = scan.scan({ ...ctxOpts(home), clis: ['opencode'], procs: [] });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].sessionId, 'ses_AbCdEfGhIjKl1');
  assert.equal(r.rows[0].model, 'opencode/big-pickle');
  assert.equal(r.rows[0].storeBusy, true, 'the assistant message has no completed time');
  fs.rmSync(home, { recursive: true, force: true });
});

test('antigravity: parent rows only, cwd from the file uri, RUNNING status is busy evidence, the Shelf namer folder is dropped as automated', () => {
  const home = homeDir(); buildAgy(home);
  const r = scan.scan({ ...ctxOpts(home), clis: ['antigravity'], procs: [] });
  assert.deepEqual(r.rows.map((x) => x.sessionId), [U(7)]);
  assert.equal(r.rows[0].cwd, 'C:\\Users\\operator\\Documents\\app');
  assert.equal(r.rows[0].storeBusy, true);
  assert.equal(r.rows[0].lastActiveMs, NOW - 2 * MIN);
  assert.equal(r.skipped.antigravity, 1, 'the automated namer row is counted, not shown');
  fs.rmSync(home, { recursive: true, force: true });
});

test('grok: the newest folders are read by uuid order, a turn_started with no turn_ended is busy evidence, temp-folder one-shots are dropped', () => {
  const home = homeDir(); buildGrok(home);
  const r = scan.scan({ ...ctxOpts(home), clis: ['grok'], procs: [] });
  assert.deepEqual(r.rows.map((x) => x.sessionId), [U(10)]);
  assert.equal(r.rows[0].title, 'Tidy the repo');
  assert.equal(r.rows[0].storeBusy, true);
  assert.equal(r.rows[0].model, 'grok-4.7');
  fs.rmSync(home, { recursive: true, force: true });
});

test('muse: the folder is the id, the workspace comes from the metadata record, a session.end means closed', () => {
  const home = homeDir(); buildMuse(home);
  const r = scan.scan({ ...ctxOpts(home), clis: ['muse'], procs: [] });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].sessionId, U(12));
  assert.equal(r.rows[0].cwd, 'C:\\Users\\operator\\Documents\\app');
  assert.equal(r.rows[0].model, 'muse-wonder-full-1.0');
  assert.equal(r.rows[0].storeBusy, false);
  assert.equal(r.rows[0].ended, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('diversify: at most two per folder, newest first, automated folders counted and dropped', () => {
  const rows = [
    { cwd: 'C:\\a', lastActiveMs: 9 }, { cwd: 'C:\\a', lastActiveMs: 8 }, { cwd: 'C:\\a', lastActiveMs: 7 },
    { cwd: 'C:\\b', lastActiveMs: 6 }, { cwd: 'C:\\Users\\x\\AppData\\Local\\Temp\\y', lastActiveMs: 5 },
  ];
  const d = scan.diversify(rows, 10);
  assert.deepEqual(d.rows.map((r) => r.lastActiveMs), [9, 8, 6]);
  assert.equal(d.crowded, 1);
  assert.equal(d.automated, 1);
  assert.equal(scan.diversify(rows, 1).rows.length, 1);
});

test('lookup finds one session of any age by its exact id; an unknown id is null, never a guess; a bad id is refused', () => {
  const home = homeDir(); buildCodex(home); buildOpencode(home);
  const old = scan.lookup({ ...ctxOpts(home), cli: 'codex', sessionId: U(5) });
  assert.equal(old.row.title, 'too old', 'the 20-day-old thread is still found by id');
  assert.equal(scan.lookup({ ...ctxOpts(home), cli: 'agy', sessionId: U(99) }).row, null);
  assert.equal(scan.lookup({ ...ctxOpts(home), cli: 'opencode', sessionId: 'ses_AbCdEfGhIjKl1' }).row.cli, 'opencode');
  assert.match(scan.lookup({ ...ctxOpts(home), cli: 'codex', sessionId: '../etc' }).error, /not a session id/);
  assert.match(scan.lookup({ ...ctxOpts(home), cli: 'bash', sessionId: U(1) }).error, /unknown CLI/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('peek: user and assistant text only (no reasoning, tool or system rows), oldest first, for all five CLIs', () => {
  const home = homeDir(); buildCodex(home); buildOpencode(home); buildAgy(home); buildGrok(home); buildMuse(home);
  const roles = (r) => r.turns.map((t) => `${t.role}:${t.text}`);
  assert.deepEqual(roles(scan.peek({ ...ctxOpts(home), cli: 'codex', sessionId: U(1) })), ['user:fix it', 'assistant:done, see the diff']);
  assert.deepEqual(roles(scan.peek({ ...ctxOpts(home), cli: 'opencode', sessionId: 'ses_AbCdEfGhIjKl1' })), ['user:add a button please', 'assistant:added it']);
  assert.deepEqual(roles(scan.peek({ ...ctxOpts(home), cli: 'antigravity', sessionId: U(7) })), ['user:make a poster', 'assistant:poster made']);
  assert.deepEqual(roles(scan.peek({ ...ctxOpts(home), cli: 'grok', sessionId: U(10) })), ['user:tidy the repo', 'assistant:tidied']);
  assert.deepEqual(roles(scan.peek({ ...ctxOpts(home), cli: 'muse', sessionId: U(12) })), ['user:say hi', 'assistant:hi']);
  assert.equal(scan.peek({ ...ctxOpts(home), cli: 'muse', sessionId: U(12) }).lastMessage.text, 'hi');
  const last = scan.peek({ ...ctxOpts(home), cli: 'codex', sessionId: U(1), lines: 1 });
  assert.equal(last.turns.length, 1, 'lines bounds the answer');
  assert.equal(scan.peek({ ...ctxOpts(home), cli: 'codex', sessionId: U(77) }).turns.length, 0, 'an unknown thread is an empty read, not a throw');
  assert.equal(scan.peek({ ...ctxOpts(home), cli: 'grok', sessionId: U(77) }).ok, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test('peek caps one long message and says it was cut', () => {
  const home = homeDir();
  const sid = U(10);
  const bucket = path.join(home, '.grok', 'sessions', 'b');
  write(path.join(bucket, sid, 'chat_history.jsonl'), jl([{ type: 'assistant', content: 'x'.repeat(9000) }]));
  const r = scan.peek({ ...ctxOpts(home), cli: 'grok', sessionId: sid });
  assert.equal(r.turns[0].text.length, scan.DEFAULTS.textCap);
  assert.equal(r.turns[0].truncated, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('condenseProcs: only the five CLIs, agent.exe only inside ~/.grok, ids pulled from the command line, helpers and one-shots marked headless', () => {
  const procs = scan.condenseProcs([
    { pid: 1, ppid: 9, name: 'codex.exe', exe: 'C:\\x\\codex.exe', cmd: `codex.exe exec resume ${U(1)} -` },
    { pid: 2, ppid: 9, name: 'codex.exe', exe: 'C:\\x\\codex.exe', cmd: 'codex.exe app-server' },
    { pid: 3, ppid: 9, name: 'codex.exe', exe: 'C:\\x\\codex.exe', cmd: 'codex.exe' },
    { pid: 4, ppid: 9, name: 'agent.exe', exe: 'C:\\Users\\operator\\.grok\\bin\\agent.exe', cmd: 'agent.exe stdio' },
    { pid: 5, ppid: 9, name: 'agent.exe', exe: 'C:\\other\\agent.exe', cmd: 'agent.exe' },
    { pid: 6, ppid: 9, name: 'agy.exe', exe: 'C:\\a\\agy.exe', cmd: `agy.exe --conversation ${U(7).toUpperCase()}` },
    { pid: 7, ppid: 9, name: 'opencode.exe', exe: 'C:\\o\\opencode.exe', cmd: 'opencode.exe -s ses_AbCdEfGhIjKl1' },
    { pid: 8, ppid: 9, name: 'muse-bin-1.4.7-R6101.1.exe', exe: 'C:\\m\\muse-bin.exe', cmd: 'muse-bin exec --json' },
    { pid: 9, ppid: 9, name: 'node.exe', exe: 'C:\\n\\node.exe', cmd: 'node x' },
  ]);
  assert.deepEqual(procs.map((p) => p.pid), [1, 2, 3, 4, 6, 7, 8]);
  const by = Object.fromEntries(procs.map((p) => [p.pid, p]));
  assert.deepEqual(by[1].ids, [U(1)]);
  assert.equal(by[1].headless, true);
  assert.equal(by[2].headless, true, 'the desktop app\'s app-server is not a terminal');
  assert.equal(by[3].headless, false, 'a bare codex is a terminal');
  assert.equal(by[4].cli, 'grok');
  assert.equal(by[4].headless, true);
  assert.deepEqual(by[6].ids, [U(7)], 'ids are lower-cased');
  assert.equal(by[7].ids[0], 'ses_abcdefghijkl1');
  assert.equal(by[8].headless, true);
});

test('normCli maps the names people and tools use; a Claude session or a stranger is null', () => {
  assert.equal(scan.normCli('agy'), 'antigravity');
  assert.equal(scan.normCli('Grok-CLI'), 'grok');
  assert.equal(scan.normCli('codex'), 'codex');
  assert.equal(scan.normCli('claude'), null);
  assert.equal(scan.normCli(''), null);
  assert.equal(scan.normCli(undefined), null);
});

test('parseTs reads agy\'s 7-digit fractions, ISO strings and seconds/milliseconds numbers', () => {
  assert.equal(scan.parseTs('2026-10-20 23:30:15.8817994+00:00'), Date.parse('2026-10-20T23:30:15.881Z'));
  assert.equal(scan.parseTs('2026-10-20T23:30:15Z'), Date.parse('2026-10-20T23:30:15Z'));
  assert.equal(scan.parseTs(1792540894), 1792540894000);
  assert.equal(scan.parseTs(1792540894123), 1792540894123);
  assert.equal(scan.parseTs(''), 0);
});

test('a scanner that throws costs only its own CLI, named', () => {
  const home = homeDir(); buildOpencode(home);
  const open = (file) => { if (/opencode/.test(file)) return new DatabaseSync(file, { readOnly: true }); throw new Error('boom'); };
  const r = scan.scan({ ...ctxOpts(home), open, procs: [] });
  assert.equal(r.rows.filter((x) => x.cli === 'opencode').length, 1);
  fs.rmSync(home, { recursive: true, force: true });
});
