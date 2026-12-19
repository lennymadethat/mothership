'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {EventEmitter}=require('events');const {PassThrough}=require('stream');const m=require('./agy-meter');
const zero=(name,data)=>({conversation_id:'',status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0,total_tokens:0},command:{name,data}});
const usage=()=>zero('usage',{groups:[{buckets:[{id:'gemini-weekly',remaining_fraction:.79,reset_time:'2026-10-14T03:21:34Z'},{id:'gemini-5h',remaining_fraction:1,reset_time:'2026-10-10T10:09:18Z'}]},{buckets:[{id:'3p-weekly',remaining_fraction:1,reset_time:'2026-10-17T05:43:08Z'},{id:'3p-5h',remaining_fraction:.5,reset_time:'2026-10-10T10:43:08Z'}]}]});
test('AGY native quota separates Gemini from third-party models and reads remaining as remaining',()=>{
  const r=m.parseUsage(usage());assert.ok(Math.abs(r.pct7d-21)<1e-8);assert.equal(r.pct5h,0);assert.equal(r.capped,false);assert.equal(r.quotaGroup,'gemini');
  assert.equal(m.parseUsage(usage(),'Claude Opus 5.5 (High)').pct5h,50);assert.equal(m.parseUsage(usage(),'gpt-oss-120b-medium').pct7d,0);assert.equal(m.parseUsage(usage(),'unknown'),null);
});
test('AGY 1.4.8 reads Gemini 4 Argon weekly bucket and handles disabled 5h bucket when Gemini weekly is exhausted',()=>{
  const j=zero('usage',{groups:[
    {buckets:[{id:'gemini-weekly',remaining_fraction:0,reset_time:'2026-10-31T03:15:05Z'},{id:'gemini-5h',remaining_fraction:0,disabled:true}]},
    {buckets:[{id:'gemini-argon-wtu-weekly',window:'weekly',remaining_fraction:.73,reset_time:'2026-11-01T05:39:49Z'}]},
  ]});
  const argon=m.parseUsage(j,'gemini-4-argon-medium');
  assert.equal(argon.capped,false);assert.equal(argon.pct5h,0);assert.ok(Math.abs(argon.pct7d-27)<1e-8);assert.equal(argon.quotaGroup,'gemini');
  const flash=m.parseUsage(j,'gemini-3.8-flash-high');
  assert.equal(flash.capped,true);assert.equal(flash.pct7d,100);assert.equal(flash.resetsAt,Date.parse('2026-10-31T03:15:05Z'));
});
test('AGY both exhausted buckets require the later reset; missing and malformed readings are not zero usage',()=>{
  const j=usage();for(const b of j.command.data.groups[0].buckets)b.remaining_fraction=0;
  const r=m.parseUsage(j);assert.equal(r.capped,true);assert.equal(r.resetsAt,Date.parse('2026-10-14T03:21:34Z'));
  for(const v of [null,'0.5',NaN,-.1,1.01]){const q=usage();q.command.data.groups[0].buckets[0].remaining_fraction=v;assert.equal(m.parseUsage(q),null);}
  const q=usage();q.command.data.groups[0].buckets.pop();assert.equal(m.parseUsage(q),null);
});
test('AGY parser refuses model responses and any nonzero usage in a slash-command envelope',()=>{
  for(const change of [q=>q.num_turns=1,q=>q.conversation_id='real',q=>q.usage.total_tokens=1,q=>q.command.name='help',q=>delete q.usage,q=>q.status='ERROR']){const q=usage();change(q);assert.equal(m.parseUsage(q),null);}
});
test('AGY meter launches only version and native /usage; an old CLI is never given a prompt',async()=>{
  for(const version of ['1.3.3','1.3.2']){
    const calls=[];let kills=0;
    const r=await m.readUsage({resolveAgy:()=> 'C:\\fake\\agy.exe',kill:()=>kills++,spawnProcess:(cmd,args,opts)=>{
      calls.push({args,opts});const c=new EventEmitter();c.stdout=new PassThrough();c.stderr=new PassThrough();c.stdin=new PassThrough();
      setImmediate(()=>{c.stdout.end(args[0]==='--version'?version:JSON.stringify(usage()));c.emit('close',0);});return c;
    }});
    assert.equal(calls.length,version==='1.3.3'?2:1);assert.equal(kills,0);assert.equal(!!r.error,version!=='1.3.3');
    assert.ok(calls.every(c=>c.opts.shell===false));if(calls[1])assert.deepEqual(calls[1].args,['--print=/usage','--output-format','json','--print-timeout','15s']);
  }
});
test('AGY environment drops vendor keys and auth overrides',()=>{const e=m.cleanEnv({PATH:'ok',GEMINI_API_KEY:'secret',OPENAI_API_KEY:'secret',AGY_TOKEN:'secret',GOOGLE_APPLICATION_CREDENTIALS:'secret',MOTHERSHIP_OP_TOKEN:'secret'});assert.deepEqual(e,{PATH:'ok'});});
module.exports={zero,usage};
