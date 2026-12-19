'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const os=require('os');
const path=require('path');
const {EventEmitter}=require('events');
const {PassThrough,Writable}=require('stream');
const oc=require('./opencode-setup');
const {createBrain}=require('./brain');
const SID='ses_ed86b6baeffeEutpL1xv04r6qG',EXE='C:\\fixture\\opencode.exe';
const RC={childPid:4242,sessionId:1,hostSessionId:1,integrity:'Medium',elevationType:'limited'};
const model=()=>({id:'space-bunny-free',providerID:'opencode',status:'active',api:{url:'https://opencode.ai/zen/v1'},capabilities:{toolcall:true},cost:{input:0,output:0,cache:{read:0,write:0}}});
const listed=m=>oc.MODEL+'\n'+JSON.stringify(m,null,2)+'\n';
const tick=()=>new Promise(r=>setImmediate(r));
function rig(t,settings={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'carl-oc-')),dataDir=path.join(root,'data'),cwd=path.join(root,'desk'),houseRules=path.join(root,'house.md');
  fs.mkdirSync(dataDir);fs.mkdirSync(cwd);fs.writeFileSync(houseRules,'House rules fixture.');
  const original={sessionId:'00000000-0000-4000-8000-000000000001',helm:'codex',helmReason:'pinned',helms:{codex:{threadId:'00000000-0000-4000-8000-000000000002',model:'gpt-6-astra'},antigravity:{threadId:'00000000-0000-4000-8000-000000000003',selfCheck:{ok:true}}}};
  fs.writeFileSync(path.join(dataDir,'state.json'),JSON.stringify(original));
  const launches=[],seams=[];let heldInit,brain,heldDoor,lateDoorReady;
  brain=createBrain({dataDir,operatorDir:cwd,houseRules,cfg:{operator:{enabled:true}},log:()=>{},send:()=>{},now:()=>Date.now(),
    bridgeToken:cb=>cb({il:'High',elevated:true}),resolveOpencode:()=>EXE,statFile:()=>({isFile:()=>true,size:10,mtimeMs:20}),
    readOpencodeEmpty:()=>({sessionId:SID,directory:cwd,messages:settings.nonempty?1:0,parts:0,readOnly:true}),
    readOpencodeCatalogFresh:(dir,since)=>oc.catalogFresh(dir,since,Date.now(),()=>({isFile:()=>true,size:123,mtimeMs:settings.staleCatalog?since-1:since})),
    createSeam:opts=>{const index=seams.length;let connected=false,release;const s={opts,start:async()=>{
      if(settings.holdDoor){heldDoor=true;return new Promise(r=>release=r);}
      if(settings.lateModelActivity)await new Promise(r=>lateDoorReady=r);
      else if(settings.slowDoor)await new Promise(r=>setTimeout(r,15));
      connected=!settings.noDoor&&!(settings.noResumeDoor&&index===1);
      if(connected)opts.onState({state:'connected'});if(settings.toolAttempt)await opts.dispatch('op.status',{});
      return {ok:connected,pid:4243};
    },stop(){this.stopped=true;connected=false;release?.({ok:false});},status:()=>({state:connected?'connected':'dialling'})};seams.push(s);return s;},
    launchHeld:async a=>{
      const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.requests=[];
      const l={ok:true,child:c,receipt:{...RC,...(settings.high?{integrity:'High',elevationType:'full'}:{})},args:a,killed:0,kill(){this.killed++;c.emit('close',0);}};launches.push(l);
      const cfg=JSON.parse(a.env.OPENCODE_CONFIG_CONTENT),options=[{id:'model',currentValue:settings.badModel?'opencode/paid':oc.MODEL},{id:'mode',currentValue:oc.AGENT}];
      const reply=(id,result)=>c.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
      c.stdin=new Writable({write(b,e,cb){const q=JSON.parse(String(b));c.requests.push(q);cb();
        const responses={initialize:{protocolVersion:1,agentCapabilities:{loadSession:true},agentInfo:{version:oc.VERSION}},'session/new':{sessionId:SID,configOptions:options},'session/load':{configOptions:options},'session/set_config_option':{configOptions:options}};
        if(settings.holdInit&&q.method==='initialize'){heldInit=()=>reply(q.id,responses.initialize);return;}
        if(settings.modelActivity&&q.method==='session/new')setImmediate(()=>c.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'unexpected'}}}})+'\n'));
        if(settings.lateModelActivity&&q.method==='session/set_config_option'&&q.params.configId==='mode')setImmediate(()=>setImmediate(()=>{
          c.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:SID,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'unexpected'}}}})+'\n');lateDoorReady?.();
        }));
        setImmediate(()=>reply(q.id,responses[q.method]||{}));
      }});
      if(!a.args.includes('acp'))setImmediate(()=>{
        let out='';
        if(a.exe.toLowerCase().endsWith('cmd.exe'))out='PROBE-OK\nMOTHERSHIP_BRIDGE=1\nPATH=fixture'+(settings.secret?'\nOPENAI_API_KEY=fixture-never-return':'');
        else if(a.args.includes('--version'))out=settings.old?'1.18.3':oc.VERSION;
        else if(a.args.includes('paths'))out=['home '+a.env.OPENCODE_TEST_HOME,...['config','data','cache','state'].map(k=>`${k} ${path.join(a.env['XDG_'+k.toUpperCase()+'_HOME'],'opencode')}`)].join('\n');
        else if(a.args.includes('config'))out=JSON.stringify({...cfg,...(settings.extraConfig?{instructions:['unwanted.md']}:{})});
        else if(a.args.includes('agent'))out=JSON.stringify({name:oc.AGENT,mode:'primary',prompt:cfg.agent[oc.AGENT].prompt,tools:{read:true,bash:true,edit:true,write:true,task:!!settings.task}});
        else if(a.args.includes('models')){const m=model();if(settings.paid)m.cost.output=1;out=listed(m);}
        else if(a.args.includes('mcp'))out='mothership connected';
        c.stdout.write(out);c.emit('close',settings.modelExit&&a.args.includes('models')?7:0);
      });
      return l;
    }});
  t.after(()=>{brain.stop();assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});});
  return {brain,root,dataDir,cwd,original,launches,seams,release:()=>heldInit?.(),get waiting(){return !!heldInit;},get waitingDoor(){return !!heldDoor;}};
}
test('OpenCode setup proves isolated free configuration, MCP ancestry and empty resume without changing the selected helm',async t=>{
  const r=rig(t),before=r.brain.status();const out=await r.brain.start({helm:'opencode',probe:true});assert.equal(out.ok,true,out.reason);
  assert.equal(out.probe.turns,0);assert.equal(out.probe.setupOnly,true);assert.equal(out.probe.native.messages,0);assert.equal(out.probe.resume.sessionId,SID);
  assert.equal(out.probe.door.setupConnectionVerified,true);assert.equal(out.probe.door.executionVerified,false);assert.equal(out.probe.context.instructionsVerified,false);
  assert.equal(r.brain.status().helm,before.helm);assert.equal(r.brain.status().sessionId,before.sessionId);assert.deepEqual(r.brain._state().helms,r.original.helms);
  assert.equal(r.launches.length,8);assert.ok(r.launches.every(l=>l.killed===1));assert.ok(r.seams.every(s=>s.stopped));
  assert.ok(r.launches.every(l=>!l.child.requests.some(q=>q.method==='session/prompt')));
  assert.equal(r.brain.status().helms.opencode.probe.setupOnly,true);
  assert.equal(r.brain.status().helms.opencode.built,true);assert.equal(r.brain.status().helms.opencode.usage.source,'unverified');
  assert.equal(JSON.stringify(out).includes('MOTHERSHIP_OP_TOKEN'),false);
});
for(const [name,settings,pattern] of [
  ['CLI semantics changed',{old:true},/measured zero-turn version/],['paid model',{paid:true},/free tool-capable/],['stale catalog despite CLI success',{staleCatalog:true},/did not write a fresh catalog/],
  ['inherited config',{extraConfig:true},/resolved configuration/],['native delegation',{task:true},/delegation/],
  ['unclean launch',{secret:true},/not clean/],['elevated child',{high:true},/de-elevation gate/],
  ['unverified MCP process',{noDoor:true},/OS-verified/],['unverified resumed MCP process',{noResumeDoor:true},/OS-verified/],['tool invocation during setup',{toolAttempt:true},/without invoking/],
  ['model changed during ACP',{badModel:true},/model selection/],['model activity',{modelActivity:true},/unexpected activity/],
  ['model activity while verifying the door',{lateModelActivity:true,slowDoor:true},/connection failed before MCP verification/],
  ['nonempty native conversation',{nonempty:true},/not empty/],
])test('OpenCode refuses '+name+' and releases every owned child',async t=>{
  const r=rig(t,settings),out=await r.brain.start({helm:'opencode',probe:true});assert.equal(out.ok,false);assert.match(out.reason,pattern);
  assert.ok(r.launches.every(l=>l.killed===1));assert.ok(r.seams.every(s=>s.stopped));assert.equal(out.probe.turns,0);
  assert.equal(JSON.stringify(out).includes('fixture-never-return'),false);
});

test('OpenCode keeps both empty ACP children alive until delayed OS verification completes',async t=>{
  const r=rig(t,{slowDoor:true}),out=await r.brain.start({helm:'opencode',probe:true});assert.equal(out.ok,true,out.reason);
  assert.equal(r.seams.length,2);assert.ok(out.probe.launch.steps.filter(s=>s.door).every(s=>s.door.verified));
  assert.ok(r.launches.every(l=>l.killed===1));
});

test('OpenCode Stop during pending door verification releases the wait and owned children',async t=>{
  const r=rig(t,{holdDoor:true}),pending=r.brain.start({helm:'opencode',probe:true});
  for(let i=0;i<100&&!r.waitingDoor;i++)await tick();assert.equal(r.waitingDoor,true);
  // Let native setup finish so Stop also covers the wait AFTER openSession.
  for(let i=0;i<8;i++)await tick();r.brain.stop();assert.equal((await pending).ok,false);
  assert.ok(r.launches.every(l=>l.killed===1));assert.ok(r.seams.every(s=>s.stopped));
});

test('OpenCode failed native steps retain exit facts without raw config or credentials',async t=>{
  const r=rig(t,{modelExit:true}),out=await r.brain.start({helm:'opencode',probe:true});assert.equal(out.ok,false);assert.match(out.reason,/models exited 7/);
  const step=out.probe.launch.steps.at(-1);assert.equal(step.id,'models');assert.equal(step.exitCode,7);assert.equal(step.how,'exit');
  assert.equal('stdout' in step,false);assert.equal('stderr' in step,false);assert.equal(JSON.stringify(out).includes('House rules fixture'),false);
});
test('OpenCode Stop during native setup closes only owned work; racing starts and sends stay blocked',async t=>{
  const r=rig(t,{holdInit:true}),pending=r.brain.start({helm:'opencode',probe:true});
  for(let i=0;i<100&&!r.waiting;i++)await tick();assert.equal(r.waiting,true);
  assert.equal(r.brain.busyCount(),1);assert.equal((await r.brain.start({helm:'codex'})).status,'busy');
  assert.equal((await r.brain.say({text:'do work',clientMsgId:'blocked-by-probe'})).status,'busy');
  r.brain.stop();const out=await pending;assert.equal(out.ok,false);assert.ok(r.launches.every(l=>l.killed===1));
  assert.equal(r.launches.some(l=>l.child.requests.some(q=>q.method==='session/prompt')),false);
});
test('OpenCode refuses work before its setup passes and is caller-gated; a passed setup selects the built helm with zero turns',async t=>{
  const r=rig(t);assert.match((await r.brain.start({helm:'opencode'})).reason,/needs its zero-turn setup first/);
  for(const caller of ['operator','telegram'])assert.match((await r.brain.start({helm:'opencode',probe:true,caller})).reason,/Lenny's own/);
  assert.equal(r.launches.length,0);
  assert.equal((await r.brain.start({helm:'opencode',probe:true,caller:'desktop'})).ok,true);
  const n=r.launches.length,s=await r.brain.start({helm:'opencode'});assert.equal(s.ok,true,s.reason);assert.equal(s.turns,0);assert.match(s.note,/required self-check/);
  assert.equal(r.launches.length,n);assert.equal(r.brain.status().helm,'opencode');assert.equal(r.brain.status().helms.opencode.built,true);
  assert.equal((await r.brain.say({text:'work before the check',clientMsgId:'blocked'})).ok,false);assert.equal(r.launches.length,n);
});
test('OpenCode environment drops all ambient provider/plugin overrides and never includes the private token in configuration',()=>{
  const env=oc.envFor({Path:'native',OPENAI_API_KEY:'key',OPENCODE_CONFIG:'foreign',OPENCODE_AUTO_SHARE:'true',XDG_DATA_HOME:'shared',OTEL_EXPORTER_OTLP_HEADERS:'secret',HTTP_PROXY:'proxy'},'C:\\CARL',{},'private');
  assert.equal(env.Path,'native');for(const k of ['OPENAI_API_KEY','OPENCODE_CONFIG','OPENCODE_AUTO_SHARE','OTEL_EXPORTER_OTLP_HEADERS','HTTP_PROXY'])assert.equal(env[k],undefined);
  assert.equal(env.OPENCODE_CONFIG_CONTENT,'{}');assert.equal(env.MOTHERSHIP_OP_TOKEN,'private');assert.notEqual(env.XDG_DATA_HOME,'shared');
  assert.equal(env.OPENCODE_DISABLE_MODELS_FETCH,'1');
});

test('OpenCode catalog refresh requires a new actual cache write and rejects missing, stale, empty or future files',()=>{
  const valid={isFile:()=>true,size:100,mtimeMs:2000};assert.equal(oc.catalogFresh('C:\\CARL',1500,2500,()=>valid).bytes,100);
  for(const patch of [{mtimeMs:1499},{mtimeMs:4000},{mtimeMs:NaN},{size:0},{isFile:()=>false}])assert.throws(()=>oc.catalogFresh('C:\\CARL',1500,2500,()=>({...valid,...patch})),/fresh catalog/);
  assert.throws(()=>oc.catalogFresh('C:\\CARL',1500,2500,()=>{throw Error('missing');}),/fresh catalog/);
});
test('OpenCode model pricing fails on missing, unknown, paid long-context or foreign provider facts',()=>{
  assert.equal(oc.modelProof(listed(model())).authenticated,false);
  for(const edit of [m=>delete m.cost.cache,m=>m.cost.long={input:2},m=>m.providerID='openai',m=>m.api.url='https://other.invalid',m=>m.capabilities.toolcall=false,m=>m.cost.future=null]){const m=model();edit(m);assert.throws(()=>oc.modelProof(listed(m)));}
});
test('OpenCode RPC cannot submit a prompt, and rejects client-side permission/tool requests',async()=>{
  const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();const writes=[];c.stdin=new Writable({write(b,e,cb){writes.push(JSON.parse(String(b)));cb();}});
  const rpc=oc.createRpc(c);await assert.rejects(rpc.call('session/prompt',{sessionId:SID}),/forbids model prompts/);assert.equal(writes.length,0);
  c.stdout.write(JSON.stringify({jsonrpc:'2.0',id:7,method:'session/request_permission',params:{}})+'\n');assert.equal(writes[0].error.code,-32601);rpc.close();
});
test('OpenCode isolated root refuses credentials and inherited home configuration',()=>{
  assert.throws(()=>oc.assertPrivateRoot('C:\\CARL',()=>'{"opencode":{"key":"do-not-print"}}',()=>true),/contains credentials/);
  assert.throws(()=>oc.assertPrivateRoot('C:\\CARL',()=>'{"unused":true}',p=>p.endsWith('.opencode')),/inherited/);
});
