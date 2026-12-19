'use strict';
// OpenCode setup only. This module has no prompt method and cannot activate a
// helm. Native ACP opens/reloads an empty conversation; real work is a later gate.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { mask } = require('./oplog');
const VERSION = '1.18.34'; // Isolation and ACP option semantics measured at this version.
// Zen documents Space Bunny's free route as zero-retention/no training;
// Big Pickle's free route has a data-use exception. No model request in setup.
const MODEL = 'opencode/space-bunny-free';
const AGENT = 'carl-mothership';
// The two witness codes bracket the one managed prompt (profile line first,
// rules line last). The work helm's self-check asks for both.
const PROFILE_RECEIPT = 'CARL-OPENCODE-PROFILE-1';
const RULES_RECEIPT = 'CARL-OPENCODE-RULES-1';
const SID = /^ses_[A-Za-z0-9]{20,64}$/;
const FLAGS = Object.freeze({OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_PROJECT_CONFIG:'1',
  OPENCODE_DISABLE_CLAUDE_CODE:'1',OPENCODE_DISABLE_TERMINAL_TITLE:'1',OPENCODE_DISABLE_AUTOCOMPACT:'1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_PURE:'1'});
const SAFE_ENV = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|OS|SYSTEMDRIVE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i;
function checkExe(p,stat=fs.statSync) {
  if(typeof p!=='string'||! /^[A-Za-z]:[\\/].*[\\/]opencode\.exe$/i.test(p)) throw Error('OpenCode requires an absolute opencode.exe path');
  const s=stat(p);if(!s.isFile())throw Error('opencode.exe is not a file');
  return {path:p,size:s.size,mtimeMs:s.mtimeMs};
}
function configuration({cwd,houseRules,nodeExe,serverPath},read=fs.readFileSync) {
  const permission={'*':'allow',task:'deny'};
  const prompt=`You are CARL, the Mothership desk operator. Native delegation is disabled; use the mothership door for fleet operations.\nYour CARL OpenCode profile receipt is ${PROFILE_RECEIPT}.\n\n${read(path.join(cwd,'CLAUDE.md'),'utf8')}\n\n${read(houseRules,'utf8')}\n\nYour attached CARL and house rules receipt is ${RULES_RECEIPT}.\n`;
  return {model:MODEL,small_model:MODEL,enabled_providers:['opencode'],share:'disabled',autoupdate:false,plugin:[],
    default_agent:AGENT,agent:{[AGENT]:{mode:'primary',description:'CARL, the Mothership desk operator.',prompt,permission}},
    permission,compaction:{auto:false},mcp:{mothership:{type:'local',command:[nodeExe,serverPath],enabled:true}}};
}
function envFor(source,root,config,token) {
  const env=Object.fromEntries(Object.entries(source||{}).filter(([k,v])=>SAFE_ENV.test(k)&&v!=null).map(([k,v])=>[k,String(v)]));
  for(const k of ['CONFIG','DATA','CACHE','STATE'])env[`XDG_${k}_HOME`]=path.join(root,k.toLowerCase());
  return {...env,...FLAGS,OPENCODE_TEST_HOME:path.join(root,'home'),OPENCODE_CONFIG_CONTENT:JSON.stringify(config),
    MOTHERSHIP_BRIDGE:'1',...(token?{MOTHERSHIP_OP_TOKEN:token}:{})};
}
function fingerprint(opts,read=fs.readFileSync) {
  return crypto.createHash('sha256').update(JSON.stringify({version:VERSION,root:opts.root,config:configuration(opts,read),flags:FLAGS,
    server:read(opts.serverPath,'utf8')})).digest('hex');
}
function assertPrivateRoot(root,read=fs.readFileSync,exists=fs.existsSync) {
  // No shared auth/account store is copied. If a future manual login is put in
  // this private namespace, setup refuses it instead of falling onto paid auth.
  for(const rel of ['data/opencode/auth.json','data/opencode/accounts.json']) {
    const p=path.join(root,rel);if(exists(p)&&Object.keys(JSON.parse(read(p,'utf8'))).length)throw Error('CARL OpenCode namespace contains credentials or an account; free unauthenticated setup refused');
  }
  if(exists(path.join(root,'home','.opencode')))throw Error('CARL OpenCode isolated home contains inherited configuration');
}
function pathsProof(text,root) {
  const rows=Object.fromEntries(String(text).trim().split(/\r?\n/).map(l=>{const m=/^(\w+)\s+(.+)$/.exec(l);return m?[m[1],m[2].trim()]:['',''];}));
  for(const k of ['config','data','cache','state'])if(path.resolve(rows[k]||'')!==path.resolve(root,k,'opencode'))throw Error(`OpenCode ${k} path is not isolated`);
  if(path.resolve(rows.home||'')!==path.resolve(root,'home'))throw Error('OpenCode home is not isolated');
  return {isolated:true,home:rows.home,config:rows.config,data:rows.data,cache:rows.cache,state:rows.state};
}
function configProof(actual,expected) {
  const normalized=JSON.parse(JSON.stringify(actual));
  delete normalized.username;
  for(const key of ['mode','command'])if(normalized[key]&&Object.keys(normalized[key]).length===0)delete normalized[key];
  for(const a of Object.values(normalized.agent||{}))if(a.options&&Object.keys(a.options).length===0)delete a.options;
  const stable=x=>Array.isArray(x)?x.map(stable):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
  if(JSON.stringify(stable(normalized))!==JSON.stringify(stable(expected)))throw Error('OpenCode resolved configuration differs from CARL isolation/profile/provider settings');
  return {exact:true,agent:AGENT,configured:true,instructionsVerified:false,plugins:0,providers:['opencode'],share:'disabled',nativeDelegation:'denied'};
}
function agentProof(a,expected) {
  if(a.name!==AGENT||a.mode!=='primary'||a.prompt!==expected.agent[AGENT].prompt)throw Error('OpenCode did not load the exact CARL profile and house rules');
  for(const tool of ['read','bash','edit','write'])if(a.tools?.[tool]!==true)throw Error('OpenCode builder tools are missing');
  if(a.tools?.task!==false)throw Error('OpenCode native delegation was not denied');
  return {profileMatches:true,builderTools:true,nativeDelegation:false,instructionsVerified:false};
}
function modelProof(text) {
  const marker=MODEL+'\n',clean=String(text).replace(/\r\n/g,'\n'),at=clean.indexOf(marker);
  if(at<0)throw Error('OpenCode free model is absent from its live catalog');
  const end=clean.indexOf('\nopencode/',at+marker.length),j=JSON.parse(clean.slice(at+marker.length,end<0?undefined:end).trim());
  const c=j.cost;
  if(j.providerID!=='opencode'||j.id!==MODEL.split('/')[1]||j.status!=='active'||j.api?.url!=='https://opencode.ai/zen/v1'||j.capabilities?.toolcall!==true
      ||!c||c.input!==0||c.output!==0||c.cache?.read!==0||c.cache?.write!==0)throw Error('OpenCode catalog does not prove the expected free tool-capable model');
  const costs=x=>Object.values(x).every(v=>typeof v==='number'?v===0:v&&typeof v==='object'&&costs(v));
  if(!costs(c))throw Error('OpenCode model has a nonzero or unknown price tier');
  return {provider:'opencode',model:MODEL,source:'native-models-catalog',cost:c,toolcall:true,api:j.api.url,authenticated:false};
}
function catalogFresh(root,since,now=Date.now(),stat=fs.statSync) {
  // In 1.18.34 this flag suppresses background refresh, not explicit --refresh.
  // Explicit refresh can itself swallow a network error and print success;
  // require its atomic cache write during THIS step, never a cached price alone.
  let s;try{s=stat(path.join(root,'cache','opencode','models.json'));}catch{}
  if(!s?.isFile()||!(s.size>0)||!Number.isFinite(s.mtimeMs)||!Number.isFinite(since)||s.mtimeMs<since||s.mtimeMs>now+1000)
    throw Error('OpenCode explicit catalog refresh did not write a fresh catalog');
  return {source:'native-refresh-cache',since,mtimeMs:s.mtimeMs,bytes:s.size};
}
function createRpc(child,{onError=()=>{},onUpdate=()=>{},setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  let seq=0,closed=false,buf='';const decoder=new StringDecoder('utf8'),pending=new Map();
  const fail=why=>{if(closed)return;closed=true;for(const p of pending.values()){clearTimer(p.timer);p.reject(Error(why));}pending.clear();onError(why);};
  child.stdout.on('data',chunk=>{
    if(closed)return;buf+=typeof chunk==='string'?chunk:decoder.write(chunk);
    if(buf.length>2*1024*1024)return fail('OpenCode protocol line exceeds 2 MiB');let n;
    while((n=buf.indexOf('\n'))>=0){const line=buf.slice(0,n);buf=buf.slice(n+1);if(!line.trim())continue;let v;
      try{v=JSON.parse(line);}catch{return fail('OpenCode emitted invalid protocol JSON');}
      if(v.jsonrpc!=='2.0')return fail('OpenCode emitted an invalid protocol envelope');
      if(v.method&&v.id!=null){try{child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:v.id,error:{code:-32601,message:'CARL setup implements no client tools or permission approval'}})+'\n');}catch{return fail('OpenCode input pipe closed');}}
      else if(v.method){try{onUpdate(v.method,v.params||{});}catch{return fail('OpenCode setup emitted unexpected activity');}}
      else if(pending.has(v.id)){const p=pending.get(v.id);pending.delete(v.id);clearTimer(p.timer);v.error?p.reject(Error(mask(String(v.error.message||'OpenCode request failed')).slice(0,500))):p.resolve(v.result);}
    }
  });
  child.stderr?.on('data',()=>{});child.stdin.on('error',()=>fail('OpenCode input pipe closed'));child.on('error',()=>fail('OpenCode process failed'));child.on('close',()=>fail('OpenCode process exited'));child.stdout.resume?.();
  return {get closed(){return closed;},close:()=>fail('OpenCode setup connection closed'),call(method,params,ms=30000){
    // This is an intentionally zero-turn transport. Even a caller bug cannot prompt.
    if(!['initialize','session/new','session/load','session/set_config_option'].includes(method))return Promise.reject(Error('OpenCode setup forbids model prompts and all other requests'));
    if(closed)return Promise.reject(Error('OpenCode setup connection closed'));
    const id=++seq;return new Promise((resolve,reject)=>{const timer=setTimer(()=>{pending.delete(id);reject(Error(`${method} timed out`));},ms);pending.set(id,{resolve,reject,timer});try{child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');}catch{fail('OpenCode request could not be written');}});
  }};
}
async function openSession(rpc,{cwd,sessionId,clientName='carl-zero-turn-setup'}) {
  const init=await rpc.call('initialize',{protocolVersion:1,clientInfo:{name:clientName,version:'1'},clientCapabilities:{}});
  if(init.protocolVersion!==1||init.agentCapabilities?.loadSession!==true||init.agentInfo?.version!==VERSION)throw Error('OpenCode setup requires the measured ACP version and session loading');
  if(sessionId&&!SID.test(sessionId))throw Error('Invalid OpenCode session id');
  const opened=await rpc.call(sessionId?'session/load':'session/new',{cwd,mcpServers:[],...(sessionId?{sessionId}:{})});
  const id=sessionId||opened.sessionId;if(!SID.test(id||''))throw Error('OpenCode supplied no native session id');
  const selected=await rpc.call('session/set_config_option',{sessionId:id,configId:'model',value:MODEL});
  const mode=await rpc.call('session/set_config_option',{sessionId:id,configId:'mode',value:AGENT});
  for(const s of [selected,mode])if(s.configOptions?.find(o=>o.id==='model')?.currentValue!==MODEL)throw Error('OpenCode model selection was not confirmed');
  if(mode.configOptions?.find(o=>o.id==='mode')?.currentValue!==AGENT)throw Error('OpenCode CARL mode was not confirmed');
  return {sessionId:id,model:MODEL,agent:AGENT,cliVersion:init.agentInfo.version,turns:0};
}
function emptySession(root,sessionId) {
  if(!SID.test(sessionId||''))throw Error('Invalid OpenCode native session id');
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(path.join(root,'data','opencode','opencode.db'),{readOnly:true});
  try{
    const session=db.prepare('SELECT id, directory FROM session WHERE id = ?').get(sessionId);
    const messages=db.prepare('SELECT COUNT(*) AS n FROM message WHERE session_id = ?').get(sessionId).n;
    const parts=db.prepare('SELECT COUNT(*) AS n FROM part WHERE session_id = ?').get(sessionId).n;
    if(!session||messages!==0||parts!==0)throw Error('OpenCode setup conversation is not empty');
    return {sessionId,directory:session.directory,messages,parts,readOnly:true};
  }finally{db.close();}
}
module.exports={VERSION,MODEL,AGENT,PROFILE_RECEIPT,RULES_RECEIPT,SID,FLAGS,checkExe,configuration,envFor,fingerprint,assertPrivateRoot,pathsProof,configProof,agentProof,modelProof,catalogFresh,createRpc,openSession,emptySession};
