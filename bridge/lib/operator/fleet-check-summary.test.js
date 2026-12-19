const {test}=require('node:test');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const path=require('node:path');
const {fleetCheckSummary,MAX_BYTES}=require('./fleet-check-summary');
const {shapeForOperator}=require('./pipe-seam');
test('a self-check gets actual fleet names, states and counts without transcript text',()=>{
  const full={ok:true,status:'done',asOf:'2026-10-10T19:41:30Z',counts:{peers:1,busy:0},peers:[{sessionId:'native',name:'Lenny',pid:123,status:'waiting',lastMessage:{text:'private transcript'},cwd:'private path'}],cards:[{key:'card',name:'Worker',provider:'codex',busy:false}],unregistered:[],sources:{procs:{ok:false,error:'read unavailable'}}};
  const snapshot=JSON.stringify(full),r=fleetCheckSummary(full);
  assert.deepEqual(r.peers,[{sessionId:'native',name:'Lenny',pid:123,status:'waiting'}]);
  assert.deepEqual(r.counts,{peers:1,busy:0});assert.equal(r.sources.procs.ok,false);assert.equal(r.sources.procs.error,'read unavailable');
  assert.equal(r.selfCheckSummary.omittedPeers,0);assert.equal(r.selfCheckSummary.omittedCards,0);
  assert.doesNotMatch(JSON.stringify(r),/private transcript|private path/);assert.equal(JSON.stringify(full),snapshot);
});
test('the final MCP body stays bounded with many Unicode rows and records every omitted row',async()=>{
  const full={ok:true,status:'done',peers:Array.from({length:1000},(_,i)=>({sessionId:String(i),name:'🌌</'.repeat(100),status:'waiting',pid:i+1})),cards:Array.from({length:100},(_,i)=>({key:String(i),name:'worker'.repeat(100),provider:'codex',busy:false})),unregistered:[{pid:9,ppid:8}]};
  const compact=fleetCheckSummary(full),shaped=shapeForOperator('fleet_list',compact);
  const {toolResult}=await import(pathToFileURL(path.join(__dirname,'mcp-server.mjs')).href);
  const response=toolResult('fleet_list',shaped);
  assert.ok(Buffer.byteLength(response.content[0].text)<=MAX_BYTES);
  assert.equal(compact.peers.length+compact.selfCheckSummary.omittedPeers,1000);
  assert.equal(compact.cards.length+compact.selfCheckSummary.omittedCards,100);
  assert.equal(compact.unregistered.length+compact.selfCheckSummary.omittedUnregistered,1);
  assert.equal(compact.selfCheckSummary.clippedText,true);assert.deepEqual(shaped.selfCheckSummary,compact.selfCheckSummary);
});
test('an actual failed inventory remains a failure and is never summarized into success',()=>{
  const failure={ok:false,status:'error',reason:'registry unavailable'};
  assert.equal(fleetCheckSummary(failure),failure);
});
test('escaped control characters and long source errors cannot exceed the fixed budget',async()=>{
  const large='\u0000</🌌'.repeat(10000);
  const source={ok:false,error:large};
  const r=fleetCheckSummary({ok:true,status:large,reason:large,asOf:large,machineId:large,sources:{agentsJson:source,registry:source,procs:source},peers:[{name:large,status:large,sessionId:large}],cards:[],unregistered:[]});
  const {toolResult}=await import(pathToFileURL(path.join(__dirname,'mcp-server.mjs')).href);
  assert.ok(Buffer.byteLength(toolResult('fleet_list',shapeForOperator('fleet_list',r)).content[0].text)<=MAX_BYTES);
  assert.equal(r.selfCheckSummary.clippedText,true);
});
