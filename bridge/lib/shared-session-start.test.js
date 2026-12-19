'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../bridge.js'),'utf8');
const fn=source.slice(source.indexOf('async function prepareSharedSession('),source.indexOf('function runPrompt(msg)'))
 +source.slice(source.indexOf('function withCreditsRung('),source.indexOf('setTimeout(()=>syncSharedDefaults()'));
const usage=require('./usage-check');
function setup(session,plan,{walled=[],unavailable=['anthropiccredits'],busy=false,meter={checkedAt:Date.now(),capped:false,extraUsage:false,pct5h:5},credits={checkedAt:Date.now(),capped:false,extraUsage:false,pct5h:null,pct7d:null},killed=[]}={}){
 const switches=[],queries=[],sent=[],meters=[];
 const c={sessions:{a:session},sharedPolicyClient:{resolve:async q=>{queries.push(q);return plan;}},gatePolicyClient:{resolve:async q=>{queries.push(q);return plan;}},
  claude:{PROVIDERS:{anthropic:{},anthropiccredits:{},codex:{},muse:{}},meta:p=>({available:!unavailable.includes(p)}),
   usageCheck:{lastFor:p=>p==='anthropiccredits'?credits:meter,check:async p=>{meters.push(p);return p==='anthropiccredits'?credits:meter;},refresh:async()=>credits,canUseClaudeSubscription:usage.canUseClaudeSubscription}},
  providerPolicy:{isKilled:p=>killed.includes(p)},usageCheckOpts:()=>({}),
  isAutoForbidden:p=>p==='anthropic'||killed.includes(p),providerWalled:p=>walled.includes(p),preferredWallFresh:s=>!!s._preferredWallAt,
  isSessionBusy:()=>busy,switchProvider:(_key,p)=>{switches.push(p);session.provider=p;},
  runPrompt:msg=>{sent.push(msg);return {ok:true};},reply:(_m,r)=>r,
  // bridge.js defines gateSession() at module top level; the source slices
  // eval'd here don't include that definition, so the harness supplies the
  // UNGOVERNED surface (no session enrolled => every gate hook is a no-op).
  // These tests exercise the ungoverned policy path; governed behaviour is
  // covered by gate-session's own suite.
  gateSession:()=>({isGoverned:()=>false,enrolKey:()=>false,openSession:async()=>null,poolForProvider:()=>null,wrapReceipt:()=>{},secondOpinionReceipt:()=>{},checkpoint:async()=>null,sessionPosition:async()=>null})};

 vm.createContext(c);vm.runInContext(fn,c);return {c,switches,queries,sent,meters};
}
const rungs=[{provider:'anthropic',model:'sonnet'},{provider:'codex',model:'astra'},{provider:'muse',model:'wonder'}];
test('a healthy shared backup stays selected without becoming a manual override',async()=>{
 const s={provider:'codex',preferred:'anthropic',sharedDefaults:true,_preferredWallAt:1};
 const f=setup(s,{rungs},{walled:['anthropic']});await f.c.runPromptWithPolicy({sessionKey:'a'});
 assert.deepEqual(f.switches,[]);assert.equal(s.sharedDefaults,true);assert.equal(s.preferredManual,undefined);assert.equal(f.queries[0].startProvider,undefined);
 assert.equal(f.meters.length,0,'healthy backup must not probe Claude');
});
test('healthy Claude stays first only with fresh subscription capacity and extra usage off',async()=>{
 const f=setup({provider:'anthropic',sharedDefaults:true},{rungs});await f.c.runPromptWithPolicy({sessionKey:'a'});
 assert.deepEqual(f.switches,[]);assert.equal(f.c.sessions.a._sharedRoutingBlocked,null);
 for(const patch of [{capped:true},{extraUsage:true},{extraUsage:null},{checkedAt:Date.now()-61000},{error:'meter offline'}]){
  const bad=setup({provider:'anthropic',sharedDefaults:true},{rungs},{meter:{checkedAt:Date.now(),capped:false,extraUsage:false,pct5h:5,...patch}});
  await bad.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(bad.switches,['codex']);
 }
});
test('a killed Claude subscription is not revived by the capacity exemption',async()=>{
 const f=setup({provider:'anthropic',sharedDefaults:true},{rungs},{killed:['anthropic']});await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['codex']);
});
test('policy outages keep the request on the retention path and block model launch',async()=>{
 const f=setup({provider:'codex',sharedDefaults:true},{rungs});f.c.gatePolicyClient.resolve=async()=>{throw Error('offline');};
 await f.c.runPromptWithPolicy({sessionKey:'a'});assert.equal(f.sent.length,1);assert.match(f.c.sessions.a._sharedRoutingBlocked,/offline/);
});
test('a preferred-provider wall does not exclude all backups',async()=>{
 const s={provider:'anthropic',preferred:'anthropic',sharedDefaults:true,_preferredWallAt:1};
 const f=setup(s,{rungs});await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['codex']);assert.equal(s.preferred,'anthropic');
});
test('an explicit policy pin applies when eligible, while busy sessions keep their running provider',async()=>{
 for(const busy of [false,true]){const f=setup({provider:'codex',sharedDefaults:true},{rungs,pin:'muse'},{busy});await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,busy?[]:['muse']);}
});
test('removed or unavailable providers move to the first healthy allowed rung',async()=>{
 const f=setup({provider:'muse',sharedDefaults:true},{rungs:rungs.slice(0,2)},{walled:['anthropic']});await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['codex']);
});
test('no eligible provider is invented; accepted work still reaches durable retention',async()=>{
 const f=setup({provider:'codex',sharedDefaults:true},{rungs},{walled:['anthropic','codex','muse']});await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,[]);assert.equal(f.sent.length,1);
});

// Lenny 2026-10-27: the prepaid credits lane is an automatic rung behind Claude.
const apiOrg={checkedAt:Date.now(),error:'Claude login is an API organization',apiOrg:true};
test('an API-org Claude login hands the card to the credits lane, not the next vendor',async()=>{
 const f=setup({provider:'codex',sharedDefaults:true},{rungs},{unavailable:[],meter:apiOrg,walled:['codex']});
 await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['anthropiccredits']);
 assert.equal(f.c.sessions.a.sharedPolicy.rungs[1].provider,'anthropiccredits');assert.equal(f.c.sessions.a.sharedPolicy.rungs[1].model,'sonnet');
});
test('a pin to the credits lane is honoured although the hub plan has no rung for it',async()=>{
 const f=setup({provider:'muse',sharedDefaults:true},{rungs,pin:'anthropiccredits'},{unavailable:[],meter:apiOrg});
 await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['anthropiccredits']);
});
test('the credits lane is refused when walled, unreadable or extra usage is on',async()=>{
 for(const opt of [{walled:['anthropiccredits']},{credits:{checkedAt:Date.now(),error:'profile HTTP 500'}},{credits:{checkedAt:Date.now(),capped:true,extraUsage:true}}]){
  const f=setup({provider:'codex',sharedDefaults:true},{rungs},{unavailable:[],meter:apiOrg,...opt,walled:['codex',...(opt.walled||[])]});
  await f.c.runPromptWithPolicy({sessionKey:'a'});assert.deepEqual(f.switches,['muse']);
 }
});
