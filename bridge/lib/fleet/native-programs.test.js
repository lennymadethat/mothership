const {test}=require('node:test');const assert=require('node:assert/strict');
const {normalize,createReader}=require('./native-programs');
const s={program:'codex',nativeSessionId:'01a13ca8-db19-7890-9ba6-5c76630fa963',nativeRecordConfirmed:true,pid:42,nativeMetadata:{originator:'Codex Desktop'}};
test('native program rows require verified native records and preserve unknown activity',()=>{
 const rows=normalize({sessions:[s,s,{...s,nativeRecordConfirmed:false},{...s,program:'other'},{...s,nativeSessionId:'bad'}]},'machine');
 assert.equal(rows.length,1);assert.equal(rows[0].status,'unknown');assert.equal(rows[0].externalReadOnly,true);assert.equal(rows[0].machineId,'machine');assert.equal(rows[0].program,'codex');
});
test('reader shares pending reads, caches briefly and drops sessions on failed refresh',async()=>{
 let callback,calls=0,t=10000;
 const read=createReader({platform:'win32',now:()=>t,run:(exe,args,opts,cb)=>{calls++;callback=cb;assert.equal(opts.windowsHide,true);}});
 const a=read('m'),b=read('m');assert.equal(calls,1);callback(null,JSON.stringify({sessions:[s]}));
 assert.equal((await a).rows.length,1);await b;await read('m');assert.equal(calls,1);
 t+=2001;const failed=read('m');callback(new Error('denied'));assert.equal((await failed).rows.length,0);assert.equal((await read('m')).ok,false);
});
test('unsupported platforms never launch a helper',async()=>{const read=createReader({platform:'linux',run:()=>{throw Error('unexpected')}});assert.equal((await read('m')).supported,false);});

test('fleet caller retains native discoveries when Claude sources are unavailable',async()=>{
 const agents=require('./agents');
 agents.configure({resolveClaude:()=> 'missing-fleet-fixture-command',sessionsDir:require('path').join(__dirname,'missing-native-fixture'),
  nativeSessions:async()=>({ok:true,rows:normalize({sessions:[s]},'fixture-machine')}),
  claudeProcs:cb=>cb({procs:[]}),bridgeToken:cb=>cb({il:'test'})});
 const result=await agents.list({light:true,fresh:true});
 assert.equal(result.ok,true);assert.equal(result.status,'partial');assert.equal(result.externalSessions.length,1);
 assert.equal(result.peers.length,0);assert.equal(result.sources.nativePrograms.ok,true);
});

test('a machine with no verified Codex program is quiet, not a discovery failure',async()=>{
 const read=createReader({platform:'win32',run:(exe,args,opts,cb)=>cb(null,JSON.stringify({sessions:[],programs:[],metadata:{available:false},lockOwnership:{available:false}}))});
 const result=await read('no-codex');assert.equal(result.ok,true);assert.deepEqual(result.rows,[]);
});
