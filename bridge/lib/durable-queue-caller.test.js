'use strict';
// Execute the production RPC/drain functions against real disk persistence,
// replacing only the native runner/socket. No paid or operator turns.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { openQueue } = require('./durable-queue');
const source = fs.readFileSync(path.join(__dirname, '../bridge.js'), 'utf8');
const section = (a,b) => source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'queue-caller-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'jobs.json'), durableQueue=openQueue(file, options);
  const events=[],transcript=[],runs=[];
  const timers=[];
  const c={ durableQueue, queues:durableQueue.queues, sessions:{a:{},b:{}}, busy:false,
    isSessionBusy:()=>c.busy, reply:(_m,r)=>r, supercarl:null,
    loopPolicy:{reArmOnUserSend:()=>null},saveSessions(){},sessionList:()=>[],
    appendTranscript:(key,row)=>transcript.push({key,...row}),
    send:m=>{ if(m.ev?.kind==='user') assert.ok(JSON.parse(fs.readFileSync(file)).records.some(r=>r.id===m.ev.queueId)); events.push(m); },
    emitQueue(){},newQueueId:()=> 'generated-id',scheduleStart:(_k,_ms,_why,fn)=>fn(),
    clearSlotReserve(){},startRun:(key,prompt,opts)=>{ if(c.fail) throw Error('spawn denied'); runs.push({key,prompt,opts}); c.busy=true; return 'run-1'; },
    queuePreview:r=>r,wallsCleared:false,
    console,setInterval:(fn,ms)=>{timers.push({fn,ms});return {unref(){}};},
  };
  vm.createContext(c);
  vm.runInContext(section('function finishQueuedWork(', '// ── STUCK-QUEUE RECOVERY')+
    section('function runPrompt(msg)', '/* ---------------- scheduler')+
    `function rpc(msg) { switch(msg.type) { ${section("    case 'queue.list':",'    /* ---- native history')} } }`,c);
  return {c,file,events,transcript,runs,timers};
}
const request=(id,prompt='inspect the two supplied files')=>({sessionKey:'a',requestId:id,prompt});
test('actual send persists before receipt, deduplicates retry and runs one request',t=>{
 const {c,transcript,runs}=fixture(t);
 const r=c.runPrompt(request('request-001')); assert.equal(r.id,'request-001'); assert.equal(runs.length,1);
 assert.equal(c.runPrompt(request('request-001')).duplicate,true); assert.equal(runs.length,1); assert.equal(transcript.length,1);
 assert.match(c.runPrompt(request('request-001','different')).error,/different work/);
 c.busy=false; c.finishQueuedWork('a','completed');
 assert.equal(c.runPrompt(request('request-001')).state,'completed'); assert.equal(runs.length,1);
});
test('actual queued sends stay ordered and a held request never blocks the next one',t=>{
 const {c,runs}=fixture(t); c.busy=true;
 c.runPrompt(request('request-001','first')); c.runPrompt(request('request-002','second'));
 c.busy=false; c.drainQueue('a'); assert.equal(runs[0].prompt,'first');
 c.busy=false; c.finishQueuedWork('a','capacity','all capped'); c.drainQueue('a'); assert.equal(runs[1].prompt,'second');
 c.busy=false; c.finishQueuedWork('a','completed');
 const r=c.rpc({type:'queue.retry',key:'a',itemId:'request-001'}); assert.equal(r.ok,true); assert.equal(runs[2].prompt,'first');
});
test('actual queue edit, cancel and clear persist without deleting an active request',t=>{
 const {c,file}=fixture(t); c.runPrompt(request('request-001')); c.runPrompt(request('request-002','second'));
 assert.equal(c.rpc({type:'queue.edit',key:'a',itemId:'request-002',prompt:'edited'}).ok,true);
 assert.equal(JSON.parse(fs.readFileSync(file)).records[1].prompt,'edited');
 assert.match(c.rpc({type:'queue.cancel',key:'a',itemId:'request-001'}).error,/protected/);
 c.rpc({type:'queue.clear',key:'a'});
 assert.equal(c.durableQueue.active('a').id,'request-001'); assert.equal(c.durableQueue.get('a','request-002').state,'cancelled');
});
test('actual launch failure is recorded as final and deduplicates reconnect',t=>{
 const {c,file,runs}=fixture(t); c.fail=true;
 const r=c.runPrompt(request('request-001')); assert.equal(r.retained,false); assert.equal(r.failed,true); assert.equal(r.state,'failed');
 const q=openQueue(file); assert.equal(q.get('a','request-001').state,'failed');
 assert.equal(c.runPrompt(request('request-001')).duplicate,true); assert.equal(runs.length,0);
});

test('actual send waits for an independent conversation slot and the pump resumes it',t=>{
 const {c,runs,timers}=fixture(t,{maxActive:1});
 const busy=new Set();c.isSessionBusy=key=>busy.has(key);
 c.startRun=(key,prompt)=>{runs.push({key,prompt});busy.add(key);return key+'-run';};
 c.runPrompt(request('request-001','first'));
 const accepted=c.runPrompt({...request('request-002','second'),sessionKey:'b'});
 assert.equal(accepted.queued,true);assert.equal(runs.length,1);assert.equal(c.durableQueue.get('b','request-002').state,'waiting');
 timers.find(t=>t.ms===1000).fn();assert.equal(runs.length,1);
 busy.delete('a');c.finishQueuedWork('a','completed');
 timers.find(t=>t.ms===1000).fn();assert.equal(runs.length,2);assert.equal(runs[1].key,'b');
});

test('actual lost-run recovery holds uncertain work until the user reviews it',t=>{
 const {c}=fixture(t);c.runPrompt(request('request-001'));c.busy=false;
 c.drainQueue('a');assert.equal(c.durableQueue.get('a','request-001').state,'uncertain');
 assert.match(c.rpc({type:'queue.retry',key:'a',itemId:'request-001'}).error,/Review/);
});

test('noQueue refuses a full shared pool without accepting or publishing a second request',t=>{
 const {c,transcript,runs}=fixture(t,{maxActive:1});
 c.runPrompt(request('request-001'));c.busy=false;
 const answer=c.runPrompt({...request('request-002'),sessionKey:'b',noQueue:true});
 assert.equal(answer.busy,true);assert.equal(transcript.length,1);assert.equal(runs.length,1);
 assert.equal(c.durableQueue.get('b','request-002'),null);
});

test('queue refreshes shared routing at launch and Stop during that read prevents launch',async t=>{
 const {c,runs}=fixture(t);c.busy=true;c.sessions.a.sharedRouting=true;
 c.runPrompt(request('request-001'));c.busy=false;
 let release;c.reserveSlot=()=>{c.busy=true;};
 c.prepareSharedSession=()=>new Promise(resolve=>{release=resolve;});
 c.drainQueue('a');assert.equal(runs.length,0);assert.equal(c.busy,true);
 c.durableQueue.clear('a',{includeActive:true});c.busy=false;release();
 await new Promise(setImmediate);
 assert.equal(runs.length,0);assert.equal(c.durableQueue.get('a','request-001').state,'cancelled');
});
