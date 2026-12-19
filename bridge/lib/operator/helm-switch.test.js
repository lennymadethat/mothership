'use strict';
// Synthetic children, meters, logins and native records only. No model turns.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const brainLib = require('./brain');
const codexTurn = require('./codex-turn');
const continuity = require('./helm-continuity');
const selfcheck = require('./selfcheck');
const CID = '00000000-0000-4000-8000-000000000001';
const XID = '00000000-0000-4000-8000-000000000002';
const EXE = 'C:\\fake\\codex.exe', CEXE = 'C:\\fake\\claude.exe';
const stamp = p => ({ path: p, size: 10, mtimeMs: 20 });
const tick = () => new Promise(r => setImmediate(r));
async function until(fn) { for (let n = 0; n < 60 && !fn(); n++) await tick(); assert.ok(fn(), 'the simulated transition should finish'); }

function rig(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'carl-switch-'));
  const dataDir = path.join(root, 'data'), cwd = path.join(root, 'desk');
  fs.mkdirSync(dataDir); fs.mkdirSync(cwd);
  let now = Date.UTC(2026, 9, 9), off = false, cp = 10, xp = 10, meterError = null, clockAge = 0;
  const frames = [], launches = [], seams = [], timers = new Map(); let timerId = 0, seq = 0;
  const meter = pct => ({ pct5h: null, pct7d: pct, capped: pct >= 100, checkedAt: now - clockAge, error: meterError });
  const brain = brainLib.createBrain({ dataDir, operatorDir: cwd, codexHome: path.join(root, 'auth'),
    cfg: { operator: { enabled: true, maxPct: 97 } }, log: () => {}, send: f => frames.push(f), now: () => now,
    bridgeToken: cb => cb({ il: 'High', elevated: true }), fileExists: () => true,
    resolveClaude: () => CEXE, resolveCodex: () => EXE, cliVersion: () => '2.1.296', cliStamp: () => stamp(CEXE),
    statFile: () => ({ ...stamp(EXE), isFile: () => true }),
    readTextFile: f => path.basename(f) === 'auth.json' ? JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } }) : fs.readFileSync(f, 'utf8'),
    usageMeter: () => meter(cp), codexMeter: () => meter(xp), refreshUsage: async () => {}, refreshCodexUsage: async () => {},
    claudeSubOff: () => off, helmHeadroom: async () => ({ verdict: 'go' }),
    dispatch: async () => ({ ok: true, peers: [] }),
    readCodexRecord: ({ threadId }) => ({ ok: true, threadId, cliVersion: '0.162.0-alpha.2', provider: 'openai', model: 'gpt-6-astra',
      cwd, approvalPolicy: 'never', sandbox: 'danger-full-access', turnId: 'fixture' }),
    setTimer: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimer: id => timers.delete(id),
    createSeam: opts => { const s = { opts, start: async () => { opts.onState({ state: 'connected' }); return { ok: true }; }, stop: () => {}, status: () => ({state:'connected'}) }; seams.push(s); return s; },
    launchHeld: async args => {
      const child = new EventEmitter(); child.pid = 4100 + launches.length; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.written = [];
      child.stdin = new Writable({ write(chunk, enc, done) { child.written.push(String(chunk)); done(); } });
      const row = { args, child, killed: 0, helm: args.exe === EXE ? 'codex' : 'claude' }; launches.push(row);
      return { ok: true, child, receipt: { childPid: 4200 + launches.length, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited' }, kill: () => { row.killed++; if (!row.delayExit) child.emit('exit',0); } };
    }, ...options.deps,
  });
  const L = brain.composeLaunch({ resume: true, sessionId: CID });
  const xhash = codexTurn.launchHash({ model: 'gpt-6-astra', effort: 'medium', nodeExe: process.execPath, serverPath: path.join(__dirname,'mcp-server.mjs'), cwd });
  const state = { helm: 'claude', helmReason: 'home', sessionId: CID, model: 'sonnet',
    lastSelfCheck: { ok: true, at: now - 1000, sessionId: CID, cliVersion: '2.1.296', cliStamp: stamp(CEXE), launchHash: brainLib.launchHashOf(L.settingsInline, L.mcpResolved, L.args) },
    helms: { codex: { model: 'gpt-6-astra', threadId: XID, selfCheck: { ok: true, at: now - 1000, threadId: XID, cliVersion: '0.162.0-alpha.2', cliStamp: stamp(EXE), launchHash: xhash } } }, ...options.state };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state));
  fs.writeFileSync(path.join(dataDir,'codex-probe.json'), JSON.stringify({ ok: true, model: 'gpt-6-astra', cwd, env: { clean:true }, launch: { mediumLimited:true }, login: { mode:'chatgpt' }, door: { mounted:true }, exe:{ ...stamp(EXE), version:'codex-cli 0.162.0-alpha.2' } }));
  const current = () => launches.at(-1);
  const out = o => current().child.stdout.write(JSON.stringify(o) + '\n');
  const prompt = () => current().helm === 'codex' ? current().child.written.join('') : JSON.parse(current().child.written.at(-1)).message.content[0].text;
  function claudeResult(text = 'Claude answered.', error = false) {
    const input = prompt(); now++;
    out({type:'system',subtype:'init',session_id:CID,model:'claude-sonnet-5-5',tools:[...selfcheck.BUILDER,'SendMessage'],mcp_servers:[{name:'mothership',status:'connected'}],permissionMode:'bypassPermissions',apiKeySource:'none',claude_code_version:'2.1.296'});
    out({type:'user',isReplay:true,uuid:'echo-'+(++seq),session_id:CID,message:{role:'user',content:[{type:'text',text:input}]}});
    out({type:'stream_event',session_id:CID,event:{type:'message_start'}});
    out({type:'result',subtype:error?'error_during_execution':'success',uuid:'result-'+seq,session_id:CID,result:text,is_error:error,queued_turn_count:0});
  }
  async function codexResult(text = 'Codex answered.') {
    now++; out({type:'thread.started',thread_id:XID}); out({type:'turn.started'});
    out({type:'item.completed',item:{type:'agent_message',text}}); out({type:'turn.completed',usage:{}});
    current().child.emit('close',0); await tick();
  }
  t.after(() => { brain.stop(); const absolute = path.resolve(root); assert.ok(absolute.startsWith(path.resolve(os.tmpdir()) + path.sep)); fs.rmSync(absolute,{recursive:true,force:true}); });
  return { brain, frames, launches, seams, dataDir, cwd, prompt, out, claudeResult, codexResult, current,
    now: () => now, setOff: v => { off=v; }, claudePct: v => { cp=v; }, codexPct: v => { xp=v; }, stale: v => { clockAge=v; }, meterError: v => { meterError=v; }, advance: ms => { now+=ms; } };
}

test('9.3: gate switches once in house order, same request reaches Codex, quiet return resumes Claude with missed exchanges', async t => {
  const r=rig(t); assert.equal((await r.brain.start({resume:true})).ok,true);
  const first=await r.brain.say({text:'Remember the blue rocket.',clientMsgId:'first'}); r.claudeResult('I remember the blue rocket.');
  assert.equal(r.brain.desk({}).states[first.saidId],'done');
  r.setOff(true); r.frames.length=0;
  const next=await r.brain.say({text:'Now check the red rocket.',clientMsgId:'second',caller:'telegram'});
  assert.equal(next.ok,true,next.reason); assert.equal(r.brain.status().helm,'codex'); assert.equal(r.brain.status().helmReason,'subswitch-off');
  assert.equal(r.brain.status().selfCheck.carriedOver,true); assert.match(r.prompt(),/blue rocket/); assert.match(r.prompt(),/red rocket/);
  assert.equal(r.launches[0].killed,1); assert.equal(r.frames.some(f=>['off','dead'].includes(f.state)),false);
  await r.codexResult('The red rocket is ready.');
  r.setOff(false); r.claudePct(93); // still above the five-point return margin
  await r.brain.say({text:'Wait here.',clientMsgId:'third'}); assert.equal(r.brain.status().helm,'codex'); await r.codexResult('Waiting here.');
  r.claudePct(91);
  const back=await r.brain.say({text:'Back to the blue rocket.',clientMsgId:'fourth'});
  assert.equal(back.ok,true,back.reason); assert.equal(r.brain.status().helm,'claude'); assert.equal(r.brain.status().helmReason,'walk-up');
  assert.equal(r.brain.status().selfCheck.carriedOver,true);
  assert.equal(r.current().args.args[r.current().args.args.indexOf('--resume')+1],CID);
  assert.match(r.prompt(),/The red rocket is ready/); assert.match(r.prompt(),/Waiting here/);
  assert.equal(r.brain._state().helms.codex.threadId,XID); r.claudeResult();
});

test('9.3: a capped Claude start falls to a previously proved Codex without a model turn', async t=>{
  const r=rig(t); r.claudePct(99);
  const s=await r.brain.start({resume:true}); assert.equal(s.ok,true,s.reason); assert.equal(s.turns,0);
  assert.equal(r.brain.status().helm,'codex'); assert.equal(r.launches.length,0); assert.equal(r.brain.status().selfCheck.carriedOver,true);
});

test('busy Send: FIFO, durable receipts, duplicate retries and separate native turns', async t => {
  const r = rig(t);
  await r.brain.start({ helm: 'codex', resume: true });
  const first = await r.brain.say({ text: 'First task', clientMsgId: 'busy-first' });
  const second = await r.brain.say({ text: 'Second task with attachment C:/uploads/proof.png', clientMsgId: 'busy-second' });
  const third = await r.brain.say({ text: 'Third task', clientMsgId: 'busy-third' });
  assert.equal(second.queued, true); assert.equal(second.sent, false);
  assert.equal(third.queued, true); assert.equal(r.launches.length, 1);
  assert.equal(r.brain.desk({}).states[second.saidId], 'queued');
  const retry = await r.brain.say({ text: 'Second task with attachment C:/uploads/proof.png', clientMsgId: 'busy-second' });
  assert.equal(retry.saidId, second.saidId); assert.equal(r.launches.length, 1);
  const restored = require('./said').createDesk({ dataDir: r.dataDir });
  assert.deepEqual(restored.queued().map(x => x.saidId), [second.saidId, third.saidId]); restored.close();
  await r.codexResult('First answer'); await until(() => r.launches.length === 2);
  assert.match(r.prompt(), /Second task with attachment C:\/uploads\/proof.png/);
  assert.doesNotMatch(r.prompt(), /Third task|preceding helm ended at a usage limit/);
  assert.equal(r.brain.desk({}).states[first.saidId], 'done');
  await r.codexResult('Second answer'); await until(() => r.launches.length === 3);
  assert.match(r.prompt(), /Third task/);
  await r.codexResult('Third answer'); await tick(); await tick();
  assert.equal(r.launches.length, 3);
  for (const id of [first.saidId, second.saidId, third.saidId]) {
    assert.equal(r.brain.desk({}).states[id], 'done');
    assert.equal(r.brain.desk({}).turns.filter(x => x.kind === 'reply' && x.saidId === id).length, 1);
  }
  await r.brain.say({ text: 'retry after answer', clientMsgId: 'busy-second' });
  assert.equal(r.launches.length, 3);
});

test('busy Send: Stop cancels queued work and singleAttempt cannot silently queue', async t => {
  const r = rig(t); await r.brain.start({ helm: 'codex', resume: true });
  await r.brain.say({ text: 'First task', clientMsgId: 'stop-first' });
  const queued = await r.brain.say({ text: 'Must not run after Stop', clientMsgId: 'stop-next' });
  const bounded = await r.brain.say({ text: 'One attempt only', clientMsgId: 'bounded', singleAttempt: true });
  assert.equal(bounded.ok, false);
  r.brain.stop(); await tick();
  assert.equal(r.brain.desk({}).states[queued.saidId], 'stopped');
  assert.equal(r.launches.length, 1);
});

test('busy Send: a cold start restores queued work, but never replays an ambiguous dispatch', async t => {
  const r = rig(t);
  const ledger = require('./said').createDesk({ dataDir: r.dataDir, now: r.now });
  const door = ledger.claimClientDoor();
  const ambiguous = door.say({ text: 'Already dispatched before crash', clientMsgId: 'claimed' });
  ledger.mark(ambiguous.saidId, 'queued'); ledger.mark(ambiguous.saidId, 'sent');
  const waiting = door.say({ text: 'Still queued before crash', clientMsgId: 'waiting' });
  ledger.mark(waiting.saidId, 'queued'); ledger.close();
  await r.brain.start({ helm: 'codex', resume: true });
  await until(() => r.launches.length === 1 && r.current().child.written.length > 0);
  assert.match(r.prompt(), /Still queued before crash/);
  await r.codexResult('Restored answer'); await tick();
  assert.equal(r.launches.length, 1);
  assert.equal(r.brain.desk({}).states[waiting.saidId], 'done');
  assert.equal(r.brain.desk({}).states[ambiguous.saidId], 'sent');
});

test('9.3: stale or missing backup proof, cap, unread meter and stop headroom leave the current helm untouched', async t=>{
  for(const why of ['proof','exe','cap','stale','headroom']) await t.test(why,async t=>{
    const r=rig(t); await r.brain.start({resume:true});
    if(why==='proof') r.brain._state().helms.codex.selfCheck.ok=false;
    if(why==='exe') r.brain._state().helms.codex.selfCheck.cliStamp.size=11;
    if(why==='cap') r.codexPct(86);
    if(why==='stale') r.stale(11*60_000);
    if(why==='headroom') r.brain.configure({helmHeadroom:async()=>({verdict:'stop',sentence:'voice plant is down'})});
    r.setOff(true);
    const a=await r.brain.say({text:'must not disappear',clientMsgId:'blocked'});
    assert.equal(a.ok,false); assert.match(a.reason,/no ready helm/); assert.equal(r.launches.length,1); assert.equal(r.launches[0].killed,0);
    assert.equal(r.brain.desk({}).turns.some(x=>x.clientMsgId==='blocked'),false);
  });
});

test('9.3: a native cap holds and replays the same saidId exactly once; no false failure or stopped frame', async t=>{
  const r=rig(t); await r.brain.start({resume:true});
  const s=await r.brain.say({text:'Finish this existing request.',clientMsgId:'recover',caller:'telegram'});
  r.claudePct(100); r.frames.length=0; r.claudeResult("You've hit your limit · resets 3pm",true);
  assert.equal(r.brain.desk({}).states[s.saidId],'pending-hold');
  await until(()=>r.launches.length===2 && r.current().child.written.length>0);
  assert.equal(r.brain.status().helm,'codex'); assert.match(r.prompt(),/Inspect current state before acting/);
  assert.equal(r.brain.desk({}).turns.filter(x=>x.kind==='said').length,1);
  assert.equal(r.frames.some(f=>f.kind==='failed'||['off','dead'].includes(f.state)),false);
  await r.codexResult('Recovered answer.');
  assert.equal(r.brain.desk({}).states[s.saidId],'done');
  assert.equal(r.brain.desk({}).turns.filter(x=>x.kind==='reply'&&x.saidId===s.saidId).length,1);
  assert.equal(r.brain._state().recoveryQueue.length,0);
});

test('9.3: an unconfirmed cap does not spend an automatic retry',async t=>{
  const r=rig(t); await r.brain.start({resume:true}); const s=await r.brain.say({text:'test',clientMsgId:'noise'});
  r.claudeResult("You've hit your limit",true);
  await until(()=>!r.brain.status().switching);
  assert.equal(r.brain.status().helm,'claude'); assert.equal(r.launches.length,1); assert.equal(r.brain.busyCount(),0);
  assert.equal(r.brain.desk({}).states[s.saidId],'failed');
});

test('9.3: a manual Codex pin survives resume and prevents a quiet walk-up',async t=>{
  const r=rig(t); await r.brain.start({helm:'codex',resume:true});
  assert.equal(r.brain.status().helmReason,'pinned');
  await r.brain.say({text:'stay here',clientMsgId:'pin'}); assert.equal(r.brain.status().helm,'codex'); await r.codexResult();
  r.brain.stop(); await r.brain.start({resume:true});
  assert.equal(r.brain.status().helmReason,'pinned'); assert.equal(r.brain.status().selfCheck.carriedOver,true);
});

test('9.3: cold status names the saved Codex pin without claiming a process or a current check', t=>{
  const r=rig(t,{state:{helm:'codex',helmReason:'pinned'}});
  const st=r.brain.status();
  assert.equal(st.helm,'codex'); assert.equal(st.helmReason,'pinned'); assert.equal(st.state,'off');
  assert.equal(st.sessionId,XID); assert.equal(st.selfCheck,null); assert.equal(r.launches.length,0);
});

test('9.3: Stop wins while candidate headroom is awaiting an answer',async t=>{
  const r=rig(t); await r.brain.start({resume:true}); r.setOff(true);
  let release; r.brain.configure({helmHeadroom:()=>new Promise(resolve=>{release=resolve;})});
  const pending=r.brain.say({text:'waiting',clientMsgId:'stop'}); await until(()=>!!release);
  r.brain.stop(); release({verdict:'go'});
  assert.equal((await pending).ok,false); assert.equal(r.brain.status().state,'off'); assert.equal(r.launches.length,1);
  assert.equal(r.brain.desk({}).turns.some(x=>x.clientMsgId==='stop'),false);
});

test('9.3: Telegram queues a message during the real exit wait, then answers it once on Codex', async t => {
  const r = rig(t); await r.brain.start({ resume: true });
  const first = await r.brain.say({ text: 'The request already in flight.', clientMsgId: 'old' });
  const old = r.current(); old.delayExit = true; r.claudePct(100); r.claudeResult("You've hit your limit", true);
  await until(() => old.killed === 1);
  assert.equal(r.launches.length, 1, 'requesting a kill is not the exit receipt');
  const polls = [], sends = []; let msgId = 100;
  const statePath = path.join(r.dataDir, 'telegram-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ primed: true, offset: 1 }));
  const lane = require('./telegram').createTelegramLane({
    token: '987654321:AAFakeTokenForTestsOnly_0123456789xyz', chatId: '4242001', brain: r.brain, statePath,
    now: r.now, log: () => {}, fetch: async (url, init) => {
      const method = String(url).split('/').pop(), body = JSON.parse(init.body);
      if (method === 'sendMessage') sends.push(body.text);
      return { ok: true, status: 200, json: async () => ({ ok: true, result: method === 'getUpdates' ? (polls.shift() || [])
        : method === 'sendMessage' ? { message_id: ++msgId, chat: { id: 4242001 }, text: body.text } : true }) };
    },
  });
  t.after(() => lane.stop()); await lane.start({ poll: false });
  polls.push([{ update_id: 2, message: { message_id: 2, date: Math.floor(r.now()/1000), chat: {id:4242001,type:'private'}, from:{id:4242001,is_bot:false}, text: 'My message during the switch.' } }]);
  await lane.pollOnce(); await tick();
  assert.equal(JSON.parse(fs.readFileSync(statePath)).queue.length, 1);
  assert.equal(r.brain.desk({}).turns.filter(x=>x.kind==='said').length, 1);
  old.child.emit('exit',0);
  await until(()=>r.launches.length===2 && r.current().child.written.length>0);
  assert.match(r.prompt(), /The request already in flight/); await r.codexResult('The first request is complete.');
  await until(()=>r.launches.length===3 && r.current().child.written.length>0);
  assert.match(r.prompt(), /My message during the switch/); await r.codexResult('The queued Telegram question is answered.');
  await until(()=>sends.some(s=>s.includes('queued Telegram question is answered')));
  assert.equal(r.brain.desk({}).states[first.saidId],'done');
  assert.equal(r.brain.desk({}).turns.filter(x=>x.kind==='said').length,2);
  assert.equal(sends.filter(s=>s.includes('queued Telegram question is answered')).length,1);
  assert.equal(sends.some(s=>/stopped unexpectedly|not sent|didn.t reach CARL/.test(s)),false);
  assert.equal(JSON.parse(fs.readFileSync(statePath)).queue.length,0);
});

test('9.3: a stale Claude check or failed meter prevents walk-up; failed native Codex evidence revokes its pass',async t=>{
  const r=rig(t); r.setOff(true); await r.brain.start({resume:true}); r.setOff(false);
  r.brain._state().lastSelfCheck.launchHash='changed';
  await r.brain.say({text:'stay on the proven helm',clientMsgId:'changed'}); assert.equal(r.brain.status().helm,'codex'); await r.codexResult();
  r.meterError('meter read failed');
  const unread=await r.brain.say({text:'do not trust a failed reading',clientMsgId:'unread'});
  assert.equal(unread.ok,false); assert.match(unread.reason,/usage unread/);
  r.meterError(null); r.brain.configure({readCodexRecord:()=>({ok:false,reason:'native history unavailable'})});
  await r.brain.say({text:'verify before calling this done',clientMsgId:'invalid'}); await r.codexResult();
  assert.equal(r.brain.status().selfCheck.ok,false); assert.equal(r.brain._state().helms.codex.selfCheck.ok,false);
});

test('9.3: a stopped handover cannot resurrect from the departing child late exit',async t=>{
  const r=rig(t); await r.brain.start({resume:true});
  const old=r.current(); old.delayExit=true; r.setOff(true);
  const next=r.brain.say({text:'cancel while exiting',clientMsgId:'exit-stop'});
  await until(()=>old.killed===1); r.brain.stop(); old.child.emit('exit',0);
  assert.equal((await next).ok,false); assert.equal(r.launches.length,1); assert.equal(r.brain.status().state,'off');
});

test('9.3: recovered requests keep FIFO order when Claude had accepted more than one',async t=>{
  const r=rig(t); await r.brain.start({resume:true});
  const a=await r.brain.say({text:'First pending request.',clientMsgId:'q1'});
  const firstPrompt=r.prompt();
  const b=await r.brain.say({text:'Second pending request.',clientMsgId:'q2'});
  r.out({type:'user',isReplay:true,uuid:'q1-echo',session_id:CID,message:{role:'user',content:[{type:'text',text:firstPrompt}]}});
  r.out({type:'stream_event',session_id:CID,event:{type:'message_start'}});
  r.claudePct(100); r.out({type:'result',subtype:'error_during_execution',uuid:'cap-two',session_id:CID,result:"You've hit your limit",is_error:true,queued_turn_count:1});
  await until(()=>r.launches.length===2 && r.current().child.written.length>0);
  assert.match(r.prompt(),/First pending request/); assert.doesNotMatch(r.prompt(),/Second pending request/);
  await r.codexResult('First is done.');
  await until(()=>r.launches.length===3 && r.current().child.written.length>0);
  assert.match(r.prompt(),/Second pending request/); await r.codexResult('Second is done.');
  assert.equal(r.brain.desk({}).states[a.saidId],'done'); assert.equal(r.brain.desk({}).states[b.saidId],'done');
  assert.equal(r.brain._state().recoveryQueue.length,0);
});

test('9.3: a cold brain restores a persisted handover and its original request on the saved Codex thread',async t=>{
  for (const helm of ['claude','codex']) await t.test(helm,async t=>{
    const r=rig(t); const ledger=require('./said').createDesk({dataDir:r.dataDir,now:r.now});
    const door=ledger.claimClientDoor();
    const minted=door.say({text:'This question survived the bridge restart.',clientMsgId:'before-restart',caller:'telegram'});
    ledger.mark(minted.saidId,'sent',{sendId:'old-send'});
    ledger.mark(minted.saidId,'pending-hold',{reason:'helm-switch'}); ledger.close();
    const file=path.join(r.dataDir,'state.json'), saved=JSON.parse(fs.readFileSync(file,'utf8'));
    Object.assign(saved,{helm,helmReason:'cap',handover:{from:'claude',to:'codex',saidIds:[minted.saidId]}});
    fs.writeFileSync(file,JSON.stringify(saved)); r.claudePct(100);
    const start=await r.brain.start({resume:true,caller:'telegram'}); assert.equal(start.ok,true,start.reason);
    await until(()=>r.launches.length===1 && r.current().child.written.length>0);
    assert.equal(r.current().helm,'codex'); assert.match(r.prompt(),/This question survived the bridge restart/);
    assert.equal(r.brain.status().helmReason,'cap'); assert.ok(r.current().args.args.includes(XID));
    await r.codexResult('The saved question is answered.');
    assert.equal(r.brain.desk({}).states[minted.saidId],'done'); assert.equal(r.brain._state().recoveryQueue.length,0);
  });
});

test('9.3: catch-up is bounded, excludes the current request and checks every proof field',()=>{
  const rows=[{kind:'said',saidId:'a',text:'old question'},{kind:'reply',saidIds:['a'],resultId:'r',text:'old answer'},
    {kind:'reply',saidIds:[],resultId:'check',text:'private self-check'}, {kind:'said',saidId:'b',text:'current request'}];
  assert.equal(continuity.checkpoint(rows),'said:b');
  const text=continuity.catchUp(rows,'said:a',['b']); assert.match(text,/old answer/); assert.doesNotMatch(text,/old question|private self-check|current request"/);
  assert.ok(continuity.catchUp([{kind:'said',saidId:'x',text:'x'.repeat(100000)}],null).length<61000);
  assert.ok(continuity.catchUp([{kind:'said',saidId:'x',text:'"\\\n'.repeat(100000)}],null).length<61000);
  assert.equal(continuity.room({pct7d:5,ageMs:20,error:'unread'},85),false);
});

test('singleAttempt refuses a pre-send cap without switching or writing a prompt', async t => {
  const r = rig(t); await r.brain.start({ resume: true }); r.claudePct(100);
  const sent = await r.brain.say({ text: 'Only this helm once.', clientMsgId: 'guarded-gate', singleAttempt: true });
  assert.equal(sent.ok, false); assert.match(sent.reason, /usage gate|cap/i);
  assert.equal(r.brain.status().helm, 'claude'); assert.equal(r.launches.length, 1);
  assert.equal(r.current().child.written.length, 0);
  assert.equal(r.brain.desk({}).turns.some(x => x.clientMsgId === 'guarded-gate'), false);
  assert.equal(r.frames.some(f => f.reason === 'helm-switch'), false);
});

test('singleAttempt keeps a capped failure and never hands its request to the proven backup', async t => {
  const r = rig(t); await r.brain.start({ resume: true });
  const s = await r.brain.say({ text: 'Inspect once and stop on failure.', clientMsgId: 'guarded-cap', singleAttempt: true });
  assert.equal(s.ok, true, s.reason); assert.equal(s.singleAttempt, true);
  assert.equal(r.brain.desk({}).turns.find(x => x.saidId === s.saidId).singleAttempt, true);
  r.claudePct(100); r.claudeResult("You've hit your limit", true);
  for (let n = 0; n < 10; n++) await tick();
  assert.equal(r.brain.status().helm, 'claude'); assert.equal(r.brain.status().switching, null);
  assert.equal(r.launches.length, 1); assert.equal(r.current().child.written.length, 1);
  assert.equal(r.brain.desk({}).states[s.saidId], 'failed');
  assert.deepEqual(r.brain._state().recoveryQueue || [], []);
  const failure = r.frames.find(f => f.frame === 'op.done' && f.failedSaidIds?.includes(s.saidId));
  assert.ok(failure); assert.equal(failure.isError, true); assert.match(failure.text, /hit your limit/);
  const actions = fs.readFileSync(path.join(r.dataDir, 'actions.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const action = actions.find(x => x.kind === 'op' && x.verb === 'op.say' && x.args.singleAttempt === true);
  assert.ok(action); assert.equal(action.result.singleAttempt, true);
});

test('singleAttempt skips walk-up, remains idempotent and cannot be dropped when resending a saidId', async t => {
  const r = rig(t); r.setOff(true); await r.brain.start({ resume: true });
  assert.equal(r.brain.status().helm, 'codex'); r.setOff(false);
  const s = await r.brain.say({ text: 'Stay on the current helm for this request.', clientMsgId: 'guarded-current', singleAttempt: true });
  assert.equal(s.ok, true, s.reason); assert.equal(r.brain.status().helm, 'codex');
  await r.codexResult('Completed once.');
  const writes = r.launches.reduce((n, x) => n + x.child.written.length, 0);
  const duplicate = await r.brain.say({ text: 'Stay on the current helm for this request.', clientMsgId: 'guarded-current', singleAttempt: true });
  assert.equal(duplicate.ok, true);
  for (const singleAttempt of [undefined, false, true]) {
    const again = await r.brain.say({ text: 'Do not send again.', saidId: s.saidId, singleAttempt });
    assert.equal(again.ok, false); assert.match(again.reason, /single.?attempt|singleAttempt|fresh clientMsgId/i);
  }
  assert.equal(r.launches.reduce((n, x) => n + x.child.written.length, 0), writes);
  assert.equal(r.brain.status().helm, 'codex');
});

test('singleAttempt needs a fresh client message and refuses a busy Claude merge', async t => {
  const r = rig(t); await r.brain.start({ resume: true });
  for (const singleAttempt of [null, 'true', 'false', 0, 1, {}, []]) {
    const invalid = await r.brain.say({ text: 'Invalid policy.', clientMsgId: 'bad-policy-' + String(singleAttempt), singleAttempt });
    assert.equal(invalid.ok, false); assert.match(invalid.reason, /singleAttempt.*boolean/i);
  }
  const normal = await r.brain.say({ text: 'An ordinary request.', clientMsgId: 'ordinary-first' });
  const busy = await r.brain.say({ text: 'Must not merge.', clientMsgId: 'guarded-busy', singleAttempt: true });
  assert.equal(busy.ok, false); assert.equal(busy.status, 'busy');
  assert.equal(r.current().child.written.length, 1);
  assert.equal(r.brain.desk({}).turns.some(x => x.clientMsgId === 'guarded-busy'), false);
  r.claudeResult('The ordinary request is complete.');
  const existing = await r.brain.say({ text: 'Do not relabel the prior request.', saidId: normal.saidId, singleAttempt: true });
  assert.equal(existing.ok, false); assert.match(existing.reason, /fresh clientMsgId|singleAttempt.*clientMsgId/i);
  assert.equal(r.current().child.written.length, 1);
});

test('singleAttempt survives a restart and a restored recovery row fails without a prompt', async t => {
  for (const source of ['recoveryQueue', 'handover']) await t.test(source, async t => {
    const r = rig(t), ledger = require('./said').createDesk({ dataDir: r.dataDir, now: r.now });
    const row = ledger.claimClientDoor().say({ text: 'Never automatically replay this request.', clientMsgId: 'guarded-restart', singleAttempt: true });
    assert.equal(row.ok, true); ledger.mark(row.saidId, 'sent'); ledger.mark(row.saidId, 'pending-hold'); ledger.close();
    const file = path.join(r.dataDir, 'state.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(saved, { helm: 'codex', helmReason: 'cap' });
    if (source === 'handover') saved.handover = { from: 'claude', to: 'codex', saidIds: [row.saidId] };
    else saved.recoveryQueue = [row.saidId];
    fs.writeFileSync(file, JSON.stringify(saved));
    const started = await r.brain.start({ resume: true }); assert.equal(started.ok, true, started.reason);
    await until(() => r.brain.desk({}).states[row.saidId] === 'failed');
    assert.equal(r.launches.length, 0); assert.deepEqual(r.brain._state().recoveryQueue, []);
    assert.ok(r.frames.some(f => f.kind === 'failed' && f.saidId === row.saidId && /single.?attempt|singleAttempt/i.test(f.reason)));
  });
});

test('singleAttempt cannot reach stdin when its durable request row cannot be written', async t => {
  const r = rig(t); await r.brain.start({ resume: true });
  fs.mkdirSync(path.join(r.dataDir, 'desk.jsonl'));
  const sent = await r.brain.say({ text: 'Refuse if durable protection fails.', clientMsgId: 'guarded-disk-failure', singleAttempt: true });
  assert.equal(sent.ok, false); assert.match(sent.reason, /write failed/i);
  assert.equal(r.current().child.written.length, 0); assert.equal(r.brain.status().helm, 'claude');
});

test('singleAttempt duplicate clientMsgId keeps its policy before routing even when omitted or false', async t => {
  const r = rig(t); await r.brain.start({ resume: true });
  const first = await r.brain.say({ text: 'Exactly once.', clientMsgId: 'guarded-duplicate', singleAttempt: true });
  assert.equal(first.ok, true, first.reason); r.claudeResult('Completed once.'); r.claudePct(100);
  for (const singleAttempt of [undefined, false]) {
    const duplicate = await r.brain.say({ text: 'Exactly once.', clientMsgId: 'guarded-duplicate', singleAttempt });
    assert.equal(duplicate.ok, true, duplicate.reason); assert.equal(duplicate.repeat, true);
    assert.equal(duplicate.saidId, first.saidId); assert.equal(duplicate.singleAttempt, true);
  }
  assert.equal(r.brain.status().helm, 'claude'); assert.equal(r.launches.length, 1);
  assert.equal(r.current().child.written.length, 1); assert.deepEqual(r.brain._state().recoveryQueue || [], []);
});
