'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('fs');const os=require('os');const path=require('path');
const {EventEmitter}=require('events');const {PassThrough,Writable}=require('stream');const agy=require('./agy-helm');const {createBrain}=require('./brain');
const SID='00000000-0000-4000-8000-000000000011',CID='00000000-0000-4000-8000-000000000012',EXE='C:\\fake\\agy.exe';
const RC={childPid:4242,sessionId:1,hostSessionId:1,integrity:'Medium',elevationType:'limited'},NOW=Date.UTC(2026,9,10,6);
const tick=()=>new Promise(r=>setImmediate(r));
const zero=(name,data)=>({conversation_id:'',status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0,total_tokens:0},command:{name,data}});
const quota=()=>zero('usage',{groups:[{buckets:[{id:'gemini-weekly',remaining_fraction:.79,reset_time:'2026-10-14T03:21:34Z'},{id:'gemini-5h',remaining_fraction:1,reset_time:'2026-10-10T10:09:18Z'}]}]});
function rig(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'carl-agy-')),cwd=path.join(root,'desk'),dataDir=path.join(root,'data'),home=path.join(root,'gemini'),houseRules=path.join(root,'CLAUDE.md');
  fs.mkdirSync(dataDir,{recursive:true});fs.mkdirSync(cwd,{recursive:true});fs.writeFileSync(houseRules,'# house');
  const loginPath=path.join(home,'antigravity-cli','antigravity-oauth-token');
  fs.mkdirSync(path.dirname(loginPath),{recursive:true});fs.writeFileSync(loginPath,'native-login-fixture');
  fs.writeFileSync(path.join(dataDir,'state.json'),JSON.stringify({sessionId:CID,model:'sonnet',helms:{codex:{threadId:CID},grok:{threadId:CID}}}));
  let cfg={},now=NOW,child;const launches=[],seams=[],frames=[],errors=[];
  const init=()=>({event:'init',conversation_id:cfg.wrongInit||SID,init:{cwd,model:cfg.model||agy.DEFAULT_MODEL,agent:agy.AGENT,tools:['run_command','view_file','call_mcp_tool'],permission_mode:cfg.permissions||'always-proceed'}});
  const brain=createBrain({cfg:{operator:{enabled:true}},operatorDir:cwd,dataDir,agyHome:home,houseRules,now:()=>now,log:x=>errors.push(x),send:f=>frames.push(f),
    bridgeToken:cb=>cb({il:'High',elevated:true}),resolveAgy:()=>EXE,statFile:p=>p===EXE?{isFile:()=>true,size:10,mtimeMs:20}:fs.statSync(p),
    agyMeter:()=>({pct5h:0,pct7d:cfg.capped?100:21,capped:!!cfg.capped,checkedAt:now,quotaGroup:cfg.group||'gemini'}),refreshAgyUsage:async()=>{},helmHeadroom:async()=>({verdict:'go'}),
    usageMeter:()=>({pct5h:100,pct7d:100,capped:true,checkedAt:now}),refreshUsage:async()=>{},
    createSeam:opts=>{const s={opts,start:async()=>{if(!cfg.noDoor)opts.onState({state:'connected'});return {ok:true};},stop(){this.stopped=true;},status:()=>({state:'connected'})};seams.push(s);return s;},dispatch:async verb=>verb==='fleet.list'&&cfg.fleetResult?cfg.fleetResult:{ok:true,status:'done'},
    launchHeld:async a=>{
      const c=new EventEmitter();child=c;c.stdout=new PassThrough();c.stderr=new PassThrough();c.requests=[];c.pid=4000;
      const l={ok:true,child:c,receipt:{...RC,...cfg.receipt},a,killed:0,kill(){this.killed++;setImmediate(()=>c.emit('close',0));}};launches.push(l);
      c.stdin=new Writable({write(b,e,cb){c.requests.push(JSON.parse(String(b)));cb();}});
      const args=a.args;
      setImmediate(()=>{
        if(args.includes('--input-format')){if(!cfg.holdInit)c.stdout.write(JSON.stringify(init())+'\n');if(!a.env.MOTHERSHIP_OP_TOKEN)c.emit('close',0);return;}
        let out;
        if(args.includes('--version'))out=cfg.version||'1.3.3';
        else if(args.includes('--print=/config'))out=JSON.stringify(zero('config',{config:{modelProvider:'',useG1Credits:!!cfg.credits,customModelsConfig:null,gcp:null}}));
        else if(args.includes('--print=/usage'))out=JSON.stringify(quota());
        else if(args.includes('--print=/plugin list'))out=JSON.stringify(zero('plugin',{plugins:[{name:agy.AGENT,enabled:true,path:path.join(cwd,'.agents','plugins',agy.AGENT)}]}));
        else if(args.includes('--print=/agents'))out=JSON.stringify(zero('agents',{agents:[agy.AGENT]}));
        else out='PROBE-OK\nMOTHERSHIP_BRIDGE=1\nPATH=fixture';
        c.stdout.write(out);c.emit('close',0);
      });return l;
    }});
  const event=e=>child.stdout.write(JSON.stringify(e)+'\n');
  async function complete({calls=true,status='SUCCESS',error,foreign=false,activity=true,context=true,rules=true}={}){
    if(calls)for(const verb of ['op.status','fleet.list'])await seams.at(-1).opts.dispatch(verb,{});
    if(activity)event({event:'step_update',step_update:{conversation_id:SID,step_index:1,state:'DONE',step_type:'agent_response',text_delta:'Actual answer.'}});
    event({event:'result',result:{conversation_id:foreign?CID:SID,status,response:'Actual answer.'+(context?'\nCARL_CONTEXT: '+agy.CONTEXT_RECEIPT:'')+(rules?'\nCARL_RULES: '+agy.RULES_RECEIPT:''),error,num_turns:1,usage:{total_tokens:1}}});await tick();
  }
  t.after(()=>{brain.stop();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  return {brain,root,cwd,home,houseRules,loginPath,dataDir,launches,seams,frames,errors,event,complete,setup:x=>{cfg=x;},advance:m=>{now+=m;},get child(){return child;},init};
}
test('Antigravity setup is zero-turn, does not switch CARL, and explicitly does not prove the door',async t=>{
  const r=rig(t),p=await r.brain.start({helm:'antigravity',probe:true});assert.equal(p.ok,true,p.reason);assert.equal(p.probe.turns,0);assert.equal(p.probe.resume.ok,true);assert.equal(p.probe.door.verified,false);assert.equal(r.brain.status().helm,'claude');
  assert.ok(r.launches.every(l=>l.killed===1&&l.child.requests.length===0));assert.equal(r.seams.length,0);
});
test('Antigravity 1.5.9 keyring login: no token file needed; the probe proves login via its /config + /usage receipts',async t=>{
  const r=rig(t);fs.unlinkSync(r.loginPath);fs.mkdirSync(path.join(r.home,'config'),{recursive:true});
  fs.writeFileSync(path.join(r.home,'config','antigravity-oauth-token'),'wrong-location-fixture');
  const p=await r.brain.start({helm:'antigravity',probe:true});assert.equal(p.ok,true,p.reason);assert.equal(p.probe.auth.mode,'native-subscription-config');
  assert.equal((await r.brain.start({helm:'antigravity'})).ok,true);
});
test('Antigravity old CLI, credits and non-Medium launches fail before any user prompt',async t=>{
  for(const cfg of [{version:'1.3.2'},{credits:true},{receipt:{integrity:'High',elevationType:'full'}}]){const r=rig(t);r.setup(cfg);assert.equal((await r.brain.start({helm:'antigravity',probe:true})).ok,false);assert.ok(r.launches.every(l=>l.child.requests.length===0));}
});
test('Antigravity real-call self-check passes, keeps other native threads and carries only matching evidence',async t=>{
  const r=rig(t);assert.equal((await r.brain.start({helm:'antigravity',probe:true})).ok,true);
  assert.equal((await r.brain.start({helm:'antigravity'})).ok,true);assert.equal((await r.brain.say({text:'unproved work',clientMsgId:'before'})).ok,false);
  assert.equal((await r.brain.say({selfCheck:true,clientMsgId:'check'})).ok,true);await r.complete();
  assert.equal(r.brain.status().selfCheck.ok,true,JSON.stringify(r.brain._verdict()));assert.equal(r.brain.status().state,'idle');assert.equal(r.brain._state().sessionId,CID);assert.equal(r.brain._state().helms.codex.threadId,CID);assert.equal(r.brain._state().helms.grok.threadId,CID);
  const said=await r.brain.say({text:'/usage is literal user text now',clientMsgId:'work'});assert.equal(said.ok,true,said.reason);assert.ok(r.launches.at(-1).a.args.includes('--disable-slash-commands'));assert.ok(r.launches.at(-1).a.args.includes('--conversation'));
  r.event({event:'step_update',step_update:{conversation_id:SID,step_index:0,step_type:'user_input',state:'DONE'}});assert.equal(r.brain.desk({}).states[said.saidId],'sent');
  await r.complete();assert.equal(r.brain.desk({}).states[said.saidId],'done',JSON.stringify({frames:r.frames.slice(-10),errors:r.errors}));assert.equal(r.brain.desk({}).turns.find(x=>x.kind==='reply'&&x.saidId===said.saidId).footer.helm,'antigravity');
  assert.deepEqual(r.brain.pids(),[]);r.brain.stop();const n=r.launches.length;assert.equal((await r.brain.start({helm:'antigravity',resume:true})).selfCheckCarriedOver,true);assert.equal(r.launches.length,n);
  r.brain.stop();fs.appendFileSync(r.houseRules,'\nchanged');assert.equal((await r.brain.start({helm:'antigravity',resume:true})).ok,false);
});
test('Antigravity missing verified door or missing required calls cannot pass a self-check',async t=>{
  for(const noDoor of [false,true]){const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});r.setup({noDoor});await r.brain.say({selfCheck:true,clientMsgId:'check'});await r.complete({calls:noDoor});assert.equal(r.brain.status().selfCheck.ok,false);assert.equal(r.brain.status().state,'stopped-by-selfcheck');}
});

test('Antigravity self-check supplies current MCP schemas and executable empty-argument calls without witness answers',async t=>{
  const {TOOLS}=await import('./mcp-server.mjs');
  const expected=['helm_status','fleet_list'].map(name=>{
    const {description,inputSchema}=TOOLS.find(tool=>tool.name===name);return {name,description,inputSchema};
  });
  assert.deepEqual(agy.SELF_CHECK_TOOLS,expected,'an MCP schema change must update the supplied definitions');
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});
  await r.brain.say({selfCheck:true,clientMsgId:'schema-check'});
  const prompt=r.child.requests[0].message.content;
  assert.ok(prompt.includes(JSON.stringify(expected)));
  const calls=prompt.split('\n').filter(line=>line.startsWith('{"ServerName":')).map(line=>JSON.parse(line));
  assert.deepEqual(calls,expected.map(tool=>({ServerName:'carl-mothership_mothership',ToolName:tool.name,Arguments:{}})));
  for(const tool of expected)assert.equal(tool.inputSchema.required?.length||0,0,'empty arguments must remain valid');
  for(const code of [agy.CONTEXT_RECEIPT,agy.RULES_RECEIPT])assert.ok(!prompt.includes(code));
  assert.match(prompt,/including reading tool schemas, generated output files or instructions/);
  await r.complete();assert.equal(r.brain.status().selfCheck.ok,true);
});

test('Antigravity bounds only the self-check inventory and still requires actual door calls',async t=>{
  const r=rig(t);const full={ok:true,status:'done',peers:[{name:'real peer',pid:7,status:'idle',lastMessage:{text:'x'.repeat(20000)}}],cards:[],unregistered:[],counts:{peers:1,idle:1}};
  r.setup({fleetResult:full});await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});
  await r.brain.say({selfCheck:true,clientMsgId:'bounded-check'});
  await r.seams.at(-1).opts.dispatch('op.status',{});
  const answer=await r.seams.at(-1).opts.dispatch('fleet.list',{});
  assert.ok(JSON.stringify(answer).length<4500);assert.equal(answer.peers[0].name,'real peer');assert.ok(answer.selfCheckSummary);
  await r.complete({calls:false});assert.equal(r.brain.status().selfCheck.ok,true);
  await r.brain.say({text:'ordinary inventory',clientMsgId:'ordinary'});
  assert.equal(await r.seams.at(-1).opts.dispatch('fleet.list',{}),full,'ordinary work retains the original complete result');
  await r.complete();
});

test('Antigravity refuses old or untracked native definitions before any prompt and preserves them on a fresh start',async t=>{
  for(const agentHash of [undefined,'old-definition']){
    const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});
    const old={threadId:SID,model:agy.DEFAULT_MODEL,agentHash,selfCheck:{ok:false,at:NOW,failures:[{check:'door'}]}};
    r.brain._state().helms.antigravity=old;const count=r.launches.length;
    const resume=await r.brain.start({helm:'antigravity',resume:true});assert.equal(resume.ok,false);assert.match(resume.reason,/older or untracked agent definition/);
    assert.equal(r.launches.length,count);assert.equal(r.brain._state().helms.antigravity.threadId,SID);
    const fresh=await r.brain.start({helm:'antigravity'});assert.equal(fresh.ok,true);assert.equal(fresh.turns,0);assert.equal(fresh.selfCheckCarriedOver,false);
    const saved=r.brain._state().helms.antigravity;assert.equal(saved.threadId,null);assert.equal(saved.selfCheck,null);assert.match(saved.agentHash,/^[a-f0-9]{64}$/);
    assert.deepEqual(saved.priorConversations,[{threadId:SID,model:agy.DEFAULT_MODEL,agentHash:agentHash||null,selfCheck:old.selfCheck,replacedAt:NOW}]);
    assert.equal(r.launches.length,count);assert.equal(r.brain._state().helms.codex.threadId,CID);assert.equal(r.brain._state().sessionId,CID);
  }
});

test('Antigravity rechecks its tracked native definition before each prompt',async t=>{
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});
  r.brain._state().helms.antigravity.agentHash='changed';const count=r.launches.length;
  const send=await r.brain.say({selfCheck:true,clientMsgId:'stale-definition'});assert.equal(send.ok,false);assert.match(send.reason,/definition no longer matches/);assert.equal(r.launches.length,count);
});
test('Antigravity error, foreign result and result with no activity fail closed',async t=>{
  for(const completion of [{status:'ERROR',error:'provider refused'},{foreign:true},{activity:false},{context:false},{rules:false}]){const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});await r.brain.say({selfCheck:true,clientMsgId:'check'});await r.complete(completion);assert.equal(r.brain.status().selfCheck.ok,false);assert.equal(r.launches.at(-1).killed,1);}
});
test('Antigravity Windows agent resolves an exact plugin manifest and carries the full rules with a separate witness',async t=>{
  const r=rig(t),p=await r.brain.start({helm:'antigravity',probe:true});assert.equal(p.ok,true);
  const agent=path.join(r.cwd,'.agents','agents',agy.AGENT+'.md'),body=fs.readFileSync(agent,'utf8');
  const reference=/\nplugins:\n  - "([^"]+)"/.exec(body)?.[1];assert.ok(reference);assert.ok(!/^[A-Za-z]:|\\/.test(reference));
  const manifestPath=path.resolve(path.dirname(agent),reference),manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  assert.deepEqual(manifest.entries.map(x=>x.include_only),[[agy.AGENT]]);assert.equal(manifest.inherits,undefined);
  const root=path.resolve(r.cwd,manifest.entries[0].path),plugin=path.join(root,agy.AGENT);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plugin,'plugin.json'),'utf8')).name,agy.AGENT);
  const rules=fs.readFileSync(path.join(plugin,'rules','AGENTS.md'),'utf8');
  for(const source of [path.join(r.cwd,'CLAUDE.md'),r.houseRules])assert.ok(rules.includes(fs.readFileSync(source,'utf8')));
  assert.ok(rules.includes(agy.RULES_RECEIPT));assert.ok(!body.includes(agy.RULES_RECEIPT));assert.ok(!agy.SELF_CHECK.includes(agy.RULES_RECEIPT));
  assert.ok(Buffer.byteLength(rules)<=24000);
  // The receipt says how close the bundle is to agy's limit, from the exact bytes written.
  const headroom={bytes:Buffer.byteLength(rules),limit:agy.RULES_LIMIT,headroom:agy.RULES_LIMIT-Buffer.byteLength(rules)};
  assert.deepEqual(p.probe.rules,headroom);assert.deepEqual(agy.rulesHeadroom({cwd:r.cwd,houseRules:r.houseRules}),headroom);
  assert.equal(r.brain.status().helms.antigravity.probe.rulesHeadroom,headroom.headroom);assert.ok(headroom.headroom>0);
});
test('Antigravity splits a growing rulebook into native-sized files without losing any source or Unicode',async t=>{
  const r=rig(t),source='Keep every rule. 🐕\n'.repeat(4000);fs.writeFileSync(r.houseRules,source);
  fs.mkdirSync(r.cwd,{recursive:true});fs.writeFileSync(path.join(r.cwd,'CLAUDE.md'),'CARL fixture instructions.');
  const opts={cwd:r.cwd,houseRules:r.houseRules,nodeExe:'node.exe',serverPath:r.server};
  const files=[...agy.profile(opts)].filter(([p])=>p.includes(path.join('rules','AGENTS')));
  assert.ok(files.length>1);for(const [,text]of files)assert.ok(Buffer.byteLength(text,'utf8')<=24000);
  for(const [,text]of files.slice(1))assert.match(text,/^---\ntrigger: always_on\n---\n/,'extra rules must actually attach in the native CLI');
  const stitched=files.map(([,text])=>text.slice(text.indexOf('No source text has been omitted.\n\n')+'No source text has been omitted.\n\n'.length)).join('');
  assert.equal(stitched,agy.rulesText(opts));assert.ok(stitched.includes(source));
  assert.ok(r.launches.every(l=>l.child.requests.length===0));assert.equal(fs.existsSync(path.join(r.cwd,'.agents','agents',agy.AGENT+'.md')),false);
});
test('Antigravity wrong native model is refused before writing a prompt',async t=>{
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});r.setup({model:'gemini-wrong'});const x=await r.brain.say({selfCheck:true,clientMsgId:'bad'});assert.equal(x.ok,false);assert.equal(r.child.requests.length,0);assert.equal(r.launches.at(-1).killed,1);
});
test('Antigravity Stop owns only its turn, preserves thread, ignores late results and refuses interrupt',async t=>{
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});await r.brain.say({selfCheck:true,clientMsgId:'check'});await r.complete();const x=await r.brain.say({text:'work',clientMsgId:'stop'});assert.equal((await r.brain.interrupt()).acked,false);r.brain.stop();const n=r.frames.length;await r.complete();assert.equal(r.frames.length,n);assert.equal(r.launches.at(-1).killed,1);assert.equal(r.brain.desk({}).states[x.saidId],'stopped');assert.equal(r.brain._state().helms.antigravity.threadId,SID);
});
test('Antigravity cannot start via the MCP door or Telegram, or use a third-party quota reading',async t=>{
  const r=rig(t);for(const caller of ['operator','telegram'])assert.equal((await r.brain.start({helm:'antigravity',probe:true,caller})).ok,false);assert.equal(r.launches.length,0);
  await r.brain.start({helm:'antigravity',probe:true});r.setup({group:'3p'});assert.equal((await r.brain.start({helm:'antigravity'})).ok,false);
});
test('Antigravity setup alone cannot receive cap fallback; a matching passed check can, without another turn',async t=>{
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});const n=r.launches.length;
  assert.equal((await r.brain.start({helm:'claude',resume:true})).ok,false);assert.equal(r.launches.length,n);
  await r.brain.start({helm:'antigravity'});await r.brain.say({selfCheck:true,clientMsgId:'check'});await r.complete();r.brain.stop();
  const before=r.launches.length,x=await r.brain.start({helm:'claude',resume:true});assert.equal(x.ok,true,x.reason);assert.equal(x.selfCheckCarriedOver,true);assert.equal(r.brain.status().helm,'antigravity');assert.equal(r.brain.status().helmReason,'cap');assert.equal(r.launches.length,before);
});
test('Antigravity Stop during setup resolves the pending send without a prompt',async t=>{
  const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});r.setup({holdInit:true});
  const p=r.brain.say({selfCheck:true,clientMsgId:'check'});await tick();await tick();r.brain.stop();const x=await p;assert.equal(x.ok,false);assert.equal(r.child.requests.length,0);assert.equal(r.launches.at(-1).killed,1);
});
test('Antigravity stream decodes split Unicode, refuses malformed envelopes and ignores data after close',()=>{
  for(const bad of ['null\n','{"event":"unknown"}\n','broken\n']){
    const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.stdin=new PassThrough();const events=[],errors=[];
    const s=agy.createStream(c,{onEvent:e=>events.push(e),onError:e=>errors.push(e)});
    const b=Buffer.from(JSON.stringify({event:'step_update',step_update:{text_delta:'你好'}})+'\n');const idx=b.indexOf(Buffer.from('你'))+1;c.stdout.write(b.subarray(0,idx));c.stdout.write(b.subarray(idx));assert.equal(events[0].step_update.text_delta,'你好');
    c.stdout.write(bad);assert.equal(errors.length,1);s.close();c.stdout.write(b);assert.equal(events.length,1);
  }
});
test('Antigravity rejects a profile receipt fetched by tools or a self-check outside its two read verbs',async t=>{
  for(const outsideDoor of [false,true]){
    const r=rig(t);await r.brain.start({helm:'antigravity',probe:true});await r.brain.start({helm:'antigravity'});await r.brain.say({selfCheck:true,clientMsgId:'check'});
    if(outsideDoor)await r.seams.at(-1).opts.dispatch('fleet.peek',{});
    else r.event({event:'step_update',step_update:{conversation_id:SID,step_type:'tool',tool_name:'view_file',step_index:1,state:'DONE'}});
    await r.complete();assert.equal(r.brain.status().selfCheck.ok,false);assert.equal(r.brain.status().state,'stopped-by-selfcheck');
    const saved=JSON.parse(fs.readFileSync(path.join(r.dataDir,'antigravity-selfcheck.json'),'utf8'));
    assert.equal(saved.activity.contextLinePresent,true);assert.equal(saved.activity.rulesLinePresent,true);
    if(!outsideDoor){
      assert.deepEqual(saved.activity.tools,['view_file']);assert.equal(saved.record.contextReceipt,null);
      const detail=saved.failures.find(f=>f.check==='context-tools').detail;
      assert.match(detail,/view_file/);assert.match(detail,/schema and output-file reads/);
      assert.doesNotMatch(detail,/receipt cannot be fetched/,'do not claim why the model read a file');
    }
  }
});
