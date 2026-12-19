'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPolicyClient}=require('./llm-policy-client');
test('shared client refreshes each request and only falls back to its matching last saved policy',async()=>{
 let calls=0;const client=createPolicyClient({readToken:()=> 'reader',fetchImpl:async(url,opts)=>{calls++;assert.equal(opts.headers.authorization,'Bearer reader');if(calls>1)throw Error('offline');return Response.json({ok:true,schemaVersion:1,billing:'subscription-only',workload:'fieldagent',revision:2,rungs:[{provider:'muse',adapter:'muse',model:'wonder'}]});}});
 assert.equal((await client.resolve({workload:'fieldagent'})).policyStatus,'current');
 assert.equal((await client.resolve({workload:'fieldagent'})).policyStatus,'cached');
 await assert.rejects(client.resolve({workload:'contentAgent'}),/no saved policy/);assert.equal(calls,3);
});
test('unconfigured client never substitutes an independently maintained ladder',async()=>{
 const c=createPolicyClient({readToken:()=>null,fetchImpl:()=>{throw Error('must not fetch')}});await assert.rejects(c.resolve(),/no saved policy/);
});
