'use strict';
// Transport only. Defaults and model choices live exclusively in the owner's
// policy service. Consumers supply their own credential reader and cache root.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
function createPolicyClient({readToken,cacheDir,origin='https://mothership-hub.example.com',fetchImpl=globalThis.fetch,timeoutMs=5000}={}){
  const memory=new Map();
  const keyOf=q=>crypto.createHash('sha256').update(JSON.stringify(q)).digest('hex');
  const valid=(r,q)=>r?.ok===true&&r.schemaVersion===1&&r.billing==='subscription-only'&&r.workload===(q.workload||'sessions')&&Array.isArray(r.rungs)&&r.rungs.every(x=>typeof x.provider==='string'&&typeof x.model==='string'&&typeof x.adapter==='string');
  async function resolve(q={}){
    const key=keyOf(q),file=cacheDir&&path.join(cacheDir,key+'.json');
    try{
      const token=await readToken();if(!token)throw Error('Policy reader credential is not configured');
      const response=await fetchImpl(origin.replace(/\/$/,'')+'/api/llm-policy/resolve',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(q),signal:AbortSignal.timeout(timeoutMs)});
      if(!response.ok)throw Error('Shared defaults returned '+response.status);
      const r=await response.json();if(!valid(r,q))throw Error('Invalid shared policy reply');
      const cached={...r,policyCheckedAt:new Date().toISOString(),policyStatus:'current'};memory.set(key,cached);
      if(file){try{fs.mkdirSync(cacheDir,{recursive:true});const temp=file+'.'+process.pid+'.tmp';fs.writeFileSync(temp,JSON.stringify(cached));fs.renameSync(temp,file);}catch{}}
      return cached;
    }catch(e){
      let cached=memory.get(key);if(!cached&&file){try{cached=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}}
      if(valid(cached,q))return {...cached,policyStatus:'cached',policyWarning:'Shared defaults unavailable; using the last saved revision'};
      throw Error('Shared subscription defaults unavailable; no saved policy exists for this workload');
    }
  }
  return {resolve};
}
module.exports={createPolicyClient};
