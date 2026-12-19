'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PassThrough,Writable}=require('node:stream');
const q=require('./native-quota');
const end='2026-10-19T19:41:36.517Z', start='2026-10-12T19:41:36.517Z';
const billing=()=>({config:{creditUsagePercent:13,currentPeriod:{type:'USAGE_PERIOD_TYPE_WEEKLY',start,end},onDemandCap:{val:0}},subscription_tier:'X Premium+'});
function fixture(reply,{hang=false}={}) {
  const calls=[],requests=[];let child;
  return {calls,requests,get child(){return child},spawnProcess(exe,args,opts){
    calls.push({exe,args,opts});child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
    child.kill=()=>{throw Error('quota readers must not signal')};
    child.stdin=new Writable({write(data,enc,cb){const r=JSON.parse(String(data));requests.push(r);cb();
      if(hang)return;
      if(r.id)setImmediate(()=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.id===1?{}:reply})+'\n'));
    }});
    child.stdin.on('finish',()=>{if(!hang)setImmediate(()=>child.emit('close',0))});return child;
  }};
}
test('Grok native billing: weekly 13%, reset and plan; malformed values never become zero',()=>{
  const r=q.parseGrok(billing());assert.equal(r.pct7d,13);assert.equal(r.pct5h,null);assert.equal(r.windows[0].resetsAt,Date.parse(end));assert.equal(r.windows[0].mins,10080);assert.equal(r.extraUsage,false);
  for(const value of [null,'13',NaN,-1]){const j=billing();j.config.creditUsagePercent=value;assert.ok(q.parseGrok(j).error)}
  const j=billing();j.config.creditUsagePercent=100;assert.equal(q.parseGrok(j).capped,true);assert.equal(q.parseGrok(j).resetsAt,Date.parse(end));
  j.config.currentPeriod.end=start;assert.ok(q.parseGrok(j).error);
});
test('Muse absent observation is unknown; observed windows retain vendor age and over-quota values',()=>{
  assert.match(q.parseMuse({}).error,/no observed/);
  const r=q.parseMuse({usage:{observedAtMs:123,tier:'pro',window:{usedPercent:110,windowDurationMins:300,resetsAtMs:456},weekly:{usedPercent:5,resetsAtMs:789}}});
  assert.equal(r.observedAt,123);assert.equal(r.pct5h,110);assert.equal(r.pct7d,5);assert.equal(r.capped,true);assert.equal(r.resetsAt,456);
  assert.ok(q.parseMuse({usage:{weekly:{usedPercent:0}}}).error);
});
test('native readers send only initialization and quota read, close stdin, scrub vendor overrides',async()=>{
  for(const provider of ['grok','muse']){
    const f=fixture(provider==='grok'?billing():{});
    const exe=`C:\\fixture\\${provider}.exe`;
    const r=await (provider==='grok'?q.grokUsage({...f,resolveGrok:()=>exe}):q.museUsage({...f,resolveMuse:()=>exe}));
    assert.deepEqual(f.requests.map(r=>r.method),provider==='grok'?['initialize','_x.ai/billing']:['initialize','initialized','usage/read']);
    assert.equal(f.child.stdin.writableEnded,true);assert.equal(f.calls[0].opts.shell,false);assert.equal(f.calls[0].opts.windowsHide,true);
    assert.equal(f.calls[0].args.includes('--no-leader'),provider==='grok');
    assert.equal(r.pct7d,provider==='grok'?13:undefined);
    await new Promise(resolve=>setImmediate(resolve));
  }
});
test('timeout closes owned stdin without signaling; a stuck child blocks repeated launches until exit',async()=>{
  const f=fixture({}, {hang:true}),exe='C:\\fixture\\hung.exe';
  const opts={...f,exe,args:[],method:'usage/read',initialize:{},timeoutMs:10};
  assert.match((await q.read(opts)).error,/timed out/);assert.equal(f.child.stdin.writableEnded,true);
  assert.match((await q.read(opts)).error,/has not exited/);assert.equal(f.calls.length,1);
  f.child.emit('close',0);
});
test('RPC failure is bounded and does not expose vendor error bodies',async()=>{
  const f=fixture({});const base=f.spawnProcess;
  const r=await q.read({exe:'C:\\fixture\\error.exe',args:[],method:'usage/read',initialize:{},spawnProcess(...a){const c=base(...a);setImmediate(()=>c.stdout.write(JSON.stringify({id:1,error:{code:-32601,message:'secret'}})+'\n'));return c;}});
  assert.ok(r.error);assert.equal(JSON.stringify(r).includes('secret'),false);
});
