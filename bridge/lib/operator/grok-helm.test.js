'use strict';
// Faked ACP only: these tests never launch a vendor CLI or read a real login.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const { createBrain } = require('./brain');
const grok = require('./grok-helm');
const codex = require('./codex-turn');
const { createGrokHeld } = require('./grok-held');
const SID = '01a117eb-6b62-7463-8c6a-cbc639e7badb';
const CID = '00000000-0000-4000-8000-000000000001';
const XID = '00000000-0000-4000-8000-000000000002';
const EXE = 'C:\\fake\\grok.exe', XEXE = 'C:\\fake\\codex.exe';
const RC = { childPid: 4242, sessionId: 1, hostSessionId: 1, integrity: 'Medium', elevationType: 'limited' };
const NOW = Date.UTC(2026,9,9,22);
const tick = () => new Promise(r => setImmediate(r));
const catalog = () => ({ result: { sessionMcpResolved: true, servers: [{ name:'mothership', session: { status:'ready', tools:['helm_status','fleet_list','fleet_peek'].map(name=>({name,enabled:true})) } }] } });

function rig(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'carl-grok-'));
  const dataDir = path.join(root,'data'), cwd = path.join(root,'desk'), home = path.join(root,'grok');
  for (const d of [dataDir,cwd,home,path.join(cwd,'.grok')]) fs.mkdirSync(d,{recursive:true});
  const config = grok.projectConfig([{name:'unrelated'}]), configPath = path.join(cwd,'.grok','config.toml');
  fs.writeFileSync(configPath,config);
  const hash = grok.launchHash({ model:grok.DEFAULT_MODEL,cwd,home,nodeExe:process.execPath,serverPath:path.join(__dirname,'mcp-server.mjs'),config });
  const probe = { ok:true,at:NOW,turns:0,cwd,model:grok.DEFAULT_MODEL,exe:{path:EXE,size:10,mtimeMs:20},cliVersion:'1.0.46',launchHash:hash,env:{clean:true},launch:{mediumLimited:true},door:{verified:true},resume:{ok:true} };
  const probeFile = path.join(dataDir,'grok-probe.json'); fs.writeFileSync(probeFile,JSON.stringify(probe));
  fs.writeFileSync(path.join(dataDir,'codex-probe.json'),JSON.stringify({ok:true,cwd,model:'gpt-6-astra',exe:{path:XEXE,size:10,mtimeMs:20,version:'codex-cli 0.162.0-alpha.2'},env:{clean:true},launch:{mediumLimited:true},login:{mode:'chatgpt'},door:{mounted:true}}));
  const legacy = { sessionId:CID,model:'sonnet',lastSelfCheck:{ok:true,at:111,sessionId:CID},helms:{grok:{threadId:SID},codex:{threadId:XID,model:'gpt-6-astra'}} };
  fs.writeFileSync(path.join(dataDir,'state.json'),JSON.stringify(legacy));
  let settings = {}, now = NOW, xp = 8, refreshes = [], child, nativeReads = 0;
  const launches=[], seams=[], frames=[];
  const brain = createBrain({ dataDir,operatorDir:cwd,grokHome:home,codexHome:path.join(root,'codex'),cfg:{operator:{enabled:true}},log:()=>{},now:()=>now,send:f=>frames.push(f),
    bridgeToken:cb=>cb({il:'High',elevated:true}),resolveGrok:()=>EXE,resolveCodex:()=>XEXE,statFile:()=>({isFile:()=>true,size:10,mtimeMs:20}),
    readTextFile:f=>path.basename(f)==='auth.json' ? f.includes('codex') ? JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'fixture'}}) : JSON.stringify({default:{refresh_token:'fixture-private'}})
      : path.basename(f)==='prompt_context.json' ? JSON.stringify({memory_enabled:false,memory_v2_enabled:!!settings.memory,agents_md_files:settings.noInstructions?[]:[{source:'project',file_path:path.join(cwd,'CLAUDE.md')}]})
      : path.basename(f)==='summary.json' ? JSON.stringify({current_model_id:settings.delayedNative && nativeReads++ < 2 ? 'grok-4.6' : settings.nativeModel||grok.DEFAULT_MODEL}) : fs.readFileSync(f,'utf8'),
    usageMeter:()=>({pct5h:100,pct7d:100,capped:true,checkedAt:now}),refreshUsage:async vendor=>refreshes.push(vendor),
    codexMeter:()=>({pct7d:xp,capped:xp>=97,checkedAt:now}),refreshCodexUsage:async()=>refreshes.push('codex'),helmHeadroom:async()=>({verdict:'tight'}),
    createSeam:opts=>{ const s={opts,stopped:false,start:async()=>{if(!settings.noDoor)opts.onState({state:'connected'});return {ok:true};},stop:()=>{s.stopped=true;},status:()=>({state:s.stopped?'stopped':'connected'})}; seams.push(s);return s;},
    dispatch:async()=>({ok:true,status:'done',peers:[]}),
    launchHeld:async a=>{
      child=new EventEmitter();child.pid=4141;child.stdout=new PassThrough();child.stderr=new PassThrough();child.requests=[];
      const c=child, l={ok:true,args:a,child:c,receipt:{...RC,...settings.receipt},killed:0,kill(){this.killed++;}};
      launches.push(l);
      const reply=(id,result)=>c.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
      c.stdin=new Writable({write(b,e,cb){
        if(a.exe===XEXE){c.prompt=(c.prompt||'')+String(b);cb();return;}
        const q=JSON.parse(String(b));c.requests.push(q);
        const results={initialize:{protocolVersion:1,agentCapabilities:{loadSession:true},_meta:{agentVersion:settings.version||'1.0.46'}},authenticate:{_meta:{auth_mode:'Oidc',backend_billed:settings.billed||false}},
          'session/new':{sessionId:SID,models:{currentModelId:settings.model||grok.DEFAULT_MODEL}},'session/load':{models:{currentModelId:settings.model||grok.DEFAULT_MODEL}},
          'session/set_config_option':{configOptions:[{id:'model',currentValue:settings.selectedModel||grok.DEFAULT_MODEL}]},'_x.ai/mcp/list':settings.catalog||catalog()};
        if(q.method==='session/load') c.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OLD REPLAY'}}}})+'\n');
        cb(); if(q.method in results && !(settings.holdAuth && q.method==='authenticate')) setImmediate(()=>reply(q.id,results[q.method]));
      }});
      if (!a.args.includes('stdio') && a.exe !== XEXE) setImmediate(()=>{
        c.stdout.write(a.args.includes('inspect') ? JSON.stringify({plugins:[{name:'unrelated'}]}) : a.args.includes('--version') ? 'grok 1.0.46' : 'PROBE-OK\nMOTHERSHIP_BRIDGE=1\nPATH=fixture');c.emit('close',0);
      });
      return l;
    },...options.deps });
  const out=v=>child.stdout.write(JSON.stringify(v)+'\n');
  const extension=(update,sessionId=SID)=>out({jsonrpc:'2.0',method:'_x.ai/session/update',params:{sessionId,update}});
  const activity=(text='An actual answer.')=>out({jsonrpc:'2.0',method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
  async function complete({calls=true,stopReason='end_turn',error,active=true}={}){
    if(calls)for(const v of ['op.status','fleet.list'])await seams.at(-1).opts.dispatch(v,{});
    if(active)activity(); const q=child.requests.find(x=>x.method==='session/prompt');
    out(error?{jsonrpc:'2.0',id:q.id,error:{code:-1,message:error}}:{jsonrpc:'2.0',id:q.id,result:{stopReason}});await tick();
  }
  function proveGrok(){brain._state().helms.grok.selfCheck={ok:true,at:NOW,threadId:SID,launchHash:hash,cliVersion:'1.0.46',cliStamp:probe.exe};}
  function proveCodex(){brain._state().helms.codex.selfCheck={ok:true,at:NOW,threadId:XID,launchHash:codex.launchHash({cwd,model:'gpt-6-astra',effort:'medium',nodeExe:process.execPath,serverPath:path.join(__dirname,'mcp-server.mjs')}),cliVersion:'0.162.0-alpha.2',cliStamp:{path:XEXE,size:10,mtimeMs:20}};}
  t.after(()=>{brain.stop();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  return {brain,root,cwd,home,configPath,probe,probeFile,legacy,frames,seams,launches,activity,extension,complete,proveGrok,proveCodex,refreshes,
    setup:s=>{settings=s;},xp:p=>{xp=p;},advance:ms=>{now+=ms;},get child(){return child;}};
}

test('Grok: probe creates and reloads a verified subscription session without a prompt or changing the current helm',async t=>{
  const r=rig(t);const result=await r.brain.start({helm:'grok',probe:true});assert.equal(result.ok,true,result.reason);
  assert.equal(result.probe.turns,0);assert.equal(result.probe.resume.ok,true);assert.equal(result.probe.door.verified,true);
  assert.equal(r.brain.status().helm,'claude');assert.equal(r.launches.length,5);
  assert.ok(r.launches.every(l=>l.killed===1));assert.ok(r.launches.every(l=>!l.child.requests.some(q=>q.method==='session/prompt')));
  assert.equal(JSON.stringify(result).includes('fixture-private'),false);assert.deepEqual(r.refreshes,[]);
});

test('Grok: one checked turn preserves other conversations; subsequent requests load the native session without replaying its history',async t=>{
  const r=rig(t);const s=await r.brain.start({helm:'grok'});assert.equal(s.ok,true,s.reason);assert.equal(s.turns,0);assert.equal(r.launches.length,0);
  assert.equal((await r.brain.say({text:'work',clientMsgId:'blocked'})).ok,false);
  assert.equal((await r.brain.say({selfCheck:true,clientMsgId:'check'})).ok,true);await r.complete();
  assert.equal(r.brain.status().selfCheck.ok,true,JSON.stringify(r.brain._verdict()));assert.equal(r.brain.status().state,'idle');assert.deepEqual(r.brain.pids(),[]);
  assert.equal(r.brain._state().sessionId,CID);assert.deepEqual(r.brain._state().lastSelfCheck,r.legacy.lastSelfCheck);assert.equal(r.brain._state().helms.codex.threadId,XID);
  const said=await r.brain.say({text:'next',clientMsgId:'next'});assert.equal(said.ok,true,said.reason);
  assert.ok(r.child.requests.some(q=>q.method==='session/load'&&q.params.sessionId===SID));assert.equal(r.frames.some(f=>f.delta==='OLD REPLAY'),false);
  assert.equal(r.brain.desk({}).states[said.saidId],'sent');r.activity();assert.equal(r.brain.desk({}).states[said.saidId],'replying');
  await r.complete();assert.equal(r.brain.desk({}).states[said.saidId],'done');
  const rows=r.brain.desk({}).turns;assert.ok(rows.some(x=>x.state==='started'&&x.receiptBasis==='grok-agent-activity'));assert.equal(rows.some(x=>x.echoUuid),false);
  assert.equal(rows.find(x=>x.kind==='reply'&&x.saidId===said.saidId).footer.helm,'grok');
  assert.equal(r.brain.status().usage.source,'unread');assert.deepEqual(r.refreshes,[]);assert.equal(r.brain.status().lastInit.tools,null);
});

test('Grok: billing, model, extra tools, version and launch failures never receive a prompt',async t=>{
  for(const bad of [{billed:true},{selectedModel:'wrong'},{nativeModel:'wrong'},{catalog:{result:{sessionMcpResolved:true,servers:[...catalog().result.servers,{name:'unrelated'}]}}},{version:'changed'},{receipt:{elevationType:'default'}},{memory:true},{noInstructions:true}])await t.test(JSON.stringify(bad),async t=>{
    const r=rig(t);await r.brain.start({helm:'grok'});r.setup(bad);assert.equal((await r.brain.say({selfCheck:true})).ok,false);
    assert.equal(r.child.requests.some(q=>q.method==='session/prompt'),false);assert.ok(r.launches.every(l=>l.killed===1));
  });
});

test('Grok: a different startup default is explicitly selected before prompting and confirmed in its native record',async t=>{
  const r=rig(t);r.setup({model:'grok-4.6',delayedNative:true});await r.brain.start({helm:'grok'});
  assert.equal((await r.brain.say({selfCheck:true})).ok,true);
  const requests=r.child.requests, select=requests.findIndex(q=>q.method==='session/set_config_option'), prompt=requests.findIndex(q=>q.method==='session/prompt');
  assert.ok(select>=0&&prompt>select);assert.equal(requests[select].params.value,'grok-4.7');await r.complete();assert.equal(r.brain.status().selfCheck.ok,true);
});

test('Grok: self-check requires actual successful door calls and a completed turn',async t=>{
  for(const bad of [{calls:false},{stopReason:'cancelled'},{error:'request failed'}])await t.test(JSON.stringify(bad),async t=>{
    const r=rig(t);await r.brain.start({helm:'grok'});await r.brain.say({selfCheck:true});await r.complete(bad);
    assert.equal(r.brain.status().selfCheck.ok,false);assert.equal(r.brain.status().state,'stopped-by-selfcheck');
    assert.equal((await r.brain.say({text:'work',clientMsgId:'refused'})).ok,false);
  });
});

test('Grok: busy queues a second message, Stop owns its process, and resume carries only an unchanged check',async t=>{
  const r=rig(t);r.proveGrok();assert.equal((await r.brain.start({helm:'grok',resume:true})).selfCheckCarriedOver,true);
  const a=await r.brain.say({text:'work',clientMsgId:'a'});r.activity();const b=await r.brain.say({text:'other',clientMsgId:'b'});assert.equal(b.queued,true);
  assert.equal(r.brain.desk({}).states[b.saidId],'queued');assert.equal((await r.brain.interrupt({})).acked,false);
  assert.equal(r.brain.stop().how,'kill-own-turn');assert.equal(r.launches[0].killed,1);assert.equal(r.brain.desk({}).states[a.saidId],'stopped');
  assert.equal(r.brain.desk({}).states[b.saidId],'stopped');
  r.activity('late');assert.equal(r.brain.status().state,'off');assert.equal((await r.brain.start({resume:true})).selfCheckCarriedOver,true);
  r.brain.stop();fs.appendFileSync(r.configPath,'# changed\n');assert.equal((await r.brain.start({resume:true})).ok,false);
});

test('Grok: the native 402 extension survives a generic RPC error without inventing activity or retrying the check',async t=>{
  const r=rig(t);await r.brain.start({helm:'grok'});await r.brain.say({selfCheck:true});
  const reason='API error (status 402 Payment Required): Grok Build usage balance exhausted';
  r.extension({sessionUpdate:'retry_state',type:'failed',error_type:'api',message:reason});
  r.extension({sessionUpdate:'turn_completed',stop_reason:'error',agent_result:reason});
  await r.complete({calls:false,active:false,error:'Internal error'});
  const done=r.frames.find(f=>f.kind==='done');
  assert.equal(done.terminalReason,reason);assert.equal(done.turnError.kind,'stale-balance');
  assert.equal(done.text,'');assert.equal(r.frames.some(f=>f.kind==='started'),false);
  assert.equal(r.brain.status().state,'stopped-by-selfcheck');assert.equal(r.launches.length,1);
  const saved=JSON.parse(fs.readFileSync(path.join(r.root,'data','grok-selfcheck.json'),'utf8'));
  assert.equal(saved.ok,false);assert.ok(saved.failures.some(f=>f.detail.includes(reason)));
});

test('Grok: only matching failed extension events can explain an error, and a recovered retry leaves success intact',async t=>{
  for(const mode of ['wrong-session','retry-only','specific-rpc','recovered','terminal-over-retry','terminal-over-success'])await t.test(mode,async t=>{
    const r=rig(t);await r.brain.start({helm:'grok'});await r.brain.say({selfCheck:true});
    r.extension({sessionUpdate:'retry_state',type:'failed',message:'temporary failure'},mode==='wrong-session'?XID:SID);
    if(mode.startsWith('terminal'))r.extension({sessionUpdate:'turn_completed',stop_reason:'error',agent_result:'provider refused Bearer private-fixture-token'});
    await r.complete({error:mode==='specific-rpc'?'Grok process exited 1':['wrong-session','retry-only','terminal-over-retry'].includes(mode)?'Internal error':undefined});
    const done=r.frames.find(f=>f.kind==='done');
    if(mode==='recovered'){assert.equal(done.isError,false);assert.equal(r.brain.status().selfCheck.ok,true);}
    else {assert.equal(done.isError,true);assert.equal(done.terminalReason,mode==='wrong-session'?'Internal error':mode==='retry-only'?'temporary failure':mode==='specific-rpc'?'Grok process exited 1':'provider refused Bearer ***');assert.equal(JSON.stringify(done).includes('private-fixture-token'),false);}
  });
});

test('Grok: an unproven backup is skipped; a proved backup catches a Codex cap, and manual pinning prevents walk-up',async t=>{
  const r=rig(t);r.proveCodex();r.xp(100);
  const no=await r.brain.start({helm:'codex',resume:true});assert.equal(no.ok,false);assert.equal(r.launches.length,0);
  r.proveGrok();const yes=await r.brain.start({helm:'codex',resume:true});assert.equal(yes.ok,true,yes.reason);assert.equal(r.brain.status().helm,'grok');assert.equal(r.brain.status().helmReason,'cap');assert.equal(r.launches.length,0);
  for(const caller of ['operator','telegram']) assert.equal((await r.brain.start({helm:'codex',caller})).ok,false);
  r.brain.stop();await r.brain.start({helm:'grok',resume:true});r.xp(8);
  assert.equal((await r.brain.say({text:'keep Grok',clientMsgId:'pin'})).ok,true);assert.equal(r.brain.status().helm,'grok');await r.complete();
});

test('Grok: Stop ends its owned process even while authentication is pending, before a prompt',async t=>{
  const r=rig(t);await r.brain.start({helm:'grok'});r.setup({holdAuth:true});
  const pending=r.brain.say({selfCheck:true});
  for(let i=0;i<100&&!r.child?.requests.some(q=>q.method==='authenticate');i++)await tick();
  assert.ok(r.child.requests.some(q=>q.method==='authenticate'));assert.deepEqual(r.brain.pids(),[4242,4141]);
  r.brain.stop();assert.equal((await pending).ok,false);assert.equal(r.launches[0].killed,1);
  assert.equal(r.child.requests.some(q=>q.method==='session/prompt'),false);assert.deepEqual(r.brain.pids(),[]);
  assert.equal(r.brain._held.status().state,'off');
});

test('Grok: replay cannot start a message and fast live activity stays after the stdin receipt',async()=>{
  const events=[];let notify,finish,kill=0;
  const h=createGrokHeld({onEvent:(n,p)=>events.push([n,p]),verifyTurn:()=>({ok:true}),launchTurn:async({onUpdate})=>{
    notify=onUpdate;onUpdate('session/update',{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'replay'}}});
    onUpdate('_x.ai/session/update',{sessionId:SID,update:{sessionUpdate:'turn_completed',stop_reason:'error',agent_result:'old replay failure'}});
    return {ok:true,session:{sessionId:SID,model:'grok-4.7'},kill:()=>kill++,rpc:{close(){},call(method,p,ms,onSent){notify('session/update',{sessionId:SID,update:{sessionUpdate:'agent_thought_chunk'}});onSent();return new Promise(r=>{finish=r;});}}};
  }});
  h.start({model:'grok-4.7',sessionId:SID});assert.equal((await h.write('said','hello')).sent,true);
  assert.ok(events.findIndex(([n])=>n==='op.sent')<events.findIndex(([n])=>n==='op.started'));assert.equal(events.some(([,p])=>p.delta==='replay'),false);
  finish({stopReason:'end_turn'});await tick();assert.equal(kill,1);assert.equal(h.status().state,'idle');
  assert.equal(events.find(([n])=>n==='op.done')[1].isError,false);
  notify('_x.ai/session/update',{sessionId:SID,update:{sessionUpdate:'turn_completed',stop_reason:'error',agent_result:'late failure'}});
  assert.equal(events.filter(([n])=>n==='op.done').length,1);
});

test('Grok: automatic fallback walks back to proved Codex when Claude remains unavailable',async t=>{
  const r=rig(t);r.proveCodex();r.proveGrok();r.xp(100);
  assert.equal((await r.brain.start({helm:'codex',resume:true})).ok,true);assert.equal(r.brain.status().helm,'grok');
  r.xp(8);const a=await r.brain.say({text:'back to the preferred available helm',clientMsgId:'back'});
  assert.equal(a.ok,true,a.reason);assert.equal(r.brain.status().helm,'codex');assert.equal(r.brain.status().helmReason,'walk-up');
  assert.match(r.child.prompt,/back to the preferred available helm/);assert.equal(r.launches.length,1);
});

test('Grok: an actual Codex cap replays the same message once on the proved backup',async t=>{
  const r=rig(t);r.proveCodex();r.proveGrok();await r.brain.start({helm:'codex',resume:true});
  const a=await r.brain.say({text:'preserve this request',clientMsgId:'cap'});r.xp(100);
  const c=r.child;c.stdout.write(JSON.stringify({type:'thread.started',thread_id:XID})+'\n');
  c.stdout.write(JSON.stringify({type:'turn.failed',error:{message:"You've hit your limit"}})+'\n');c.emit('close',1);
  for(let i=0;i<100&&!r.child.requests.some(q=>q.method==='session/prompt');i++)await tick();
  assert.equal(r.brain.status().helm,'grok');assert.ok(r.child.requests.some(q=>q.method==='session/prompt'));
  assert.equal(r.brain.desk({}).turns.filter(x=>x.kind==='said').length,1);assert.equal(r.brain.desk({}).states[a.saidId],'sent');
  await r.complete();assert.equal(r.brain.desk({}).states[a.saidId],'done');assert.equal(r.brain._state().recoveryQueue.length,0);
  assert.equal(r.frames.some(f=>f.kind==='failed'||(f.helm==='grok'&&f.state==='dead')),false);
});

test('Grok: environment, auth and protocol helpers fail closed without exposing values',async()=>{
  const e=grok.envFor({PATH:'x',XAI_API_KEY:'secret',GROK_API_KEY:'secret',GROK_HOME:'other',MOTHERSHIP_OP_TOKEN:'old'},'C:\\grok','ephemeral');
  assert.equal(e.XAI_API_KEY,undefined);assert.equal(e.GROK_API_KEY,undefined);assert.equal(e.GROK_HOME,'C:\\grok');assert.equal(e.MOTHERSHIP_OP_TOKEN,'ephemeral');
  assert.deepEqual(grok.authProof('fake',()=>'{"api_key":"secret"}'),{ok:false});assert.throws(()=>grok.argsFor('not a model'));
  const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.stdin=new Writable({write(b,e,cb){cb();}});
  const rpc=grok.createRpc(c), pending=rpc.call('initialize',{});c.stdout.write('invalid\n');await assert.rejects(pending,/invalid protocol JSON/);assert.equal(rpc.closed,true);
});
