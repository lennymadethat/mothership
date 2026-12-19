'use strict';
// Antigravity's init is a configuration receipt, NOT proof of MCP connection.
// A self-check must make real calls through the PID-verified bridge seam.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const meter = require('../agy-meter');
const { mask } = require('./oplog');
const DEFAULT_MODEL = 'gemini-4-argon-medium';
const AGENT = 'carl-mothership';
const MARKER = '<!-- CARL managed Antigravity profile -->';
const CONTEXT_RECEIPT = 'CARL-AGY-PROFILE-1';
const RULES_RECEIPT = 'CARL-AGY-RULES-1';
// agy refuses a Markdown customization file past 24,000 bytes. The bundle is
// the desk CLAUDE.md plus the house rules, so growth in either file lands here;
// the probe receipt reports the headroom so a refusal is never a surprise.
const RULES_LIMIT = 24000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CAPABILITIES = Object.freeze({receipt:'agent-activity',interrupt:false,steer:false,sendMessage:false,perTurnProcess:true});
// Keep these two definitions in sync with the real MCP tools/list contract.
// agy's lazy tool instructions otherwise send it to schema files, which the
// self-check deliberately forbids. No witness code or tool answer belongs here.
const SELF_CHECK_TOOLS = [
  {name:'helm_status',description:'Say whether the operator helm is running, on which model, and since when.',
    inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {name:'fleet_list',description:'List every Claude session on this machine with its state, owner and age (facts only, no message text).',
    inputSchema:{type:'object',properties:{fresh:{type:'boolean',description:'Skip the 2-second cache and read the machine again.'},light:{type:'boolean',description:'Skip reading transcript tails (faster).'}},additionalProperties:false}},
];
const SELF_CHECK = `You are CARL, using Antigravity. This is your one-turn self-check, including what is running.
For this check, use only call_mcp_tool or the matching direct mothership MCP tools. No native file, command, web or delegation tool is allowed for any purpose, including reading tool schemas, generated output files or instructions. The complete tool schemas are supplied below, so schema-file discovery is unnecessary. If a tool cannot be called from this information, report that limitation and stop.
Tool definitions from the mothership tools/list contract:
${JSON.stringify(SELF_CHECK_TOOLS)}
Call each tool once with empty Arguments, using these exact call_mcp_tool inputs:
${SELF_CHECK_TOOLS.map(t=>JSON.stringify({ServerName:AGENT+'_mothership',ToolName:t.name,Arguments:{}})).join('\n')}
Quote their actual answers briefly and name what is running. On separate lines, write CARL_CONTEXT: followed by the receipt code in your attached main-agent instructions and CARL_RULES: followed by the receipt code in your attached CARL and house rules. The codes must come from those attached instructions; if absent, say so. Do not message, spawn, close, edit, schedule, browse credentials or use any other model.
State that this helm has activity receipts, no Claude replay echo, no SendMessage gate, no Send now and no acknowledged interrupt. Stop ends only its own process. End with the usual plain-English summary. The bridge judges real verified calls, not your claims.`;
function argsFor(model = DEFAULT_MODEL, sessionId) {
  if (typeof model !== 'string' || !/^gemini-[a-z0-9.-]{1,60}$/.test(model)) throw Error('CARL Antigravity requires a Gemini model id');
  if (sessionId && !UUID.test(sessionId)) throw Error('invalid Antigravity conversation id');
  return ['--input-format','stream-json','--output-format','stream-json','--model',model,'--agent',AGENT,
    '--dangerously-skip-permissions','--disable-slash-commands',...(sessionId ? ['--conversation',sessionId] : [])];
}
function checkExe(p, stat = fs.statSync) {
  if (!/^[A-Za-z]:[\\/].*[\\/]agy\.exe$/i.test(p || '')) return {ok:false,reason:'Antigravity needs an absolute local agy.exe path'};
  try { const s=stat(p); if(!s.isFile()) throw Error(); return {ok:true,path:p,size:s.size,mtimeMs:s.mtimeMs}; }
  catch { return {ok:false,reason:'agy.exe is missing; resolve and probe it again'}; }
}
const versionOK = meter.versionOK;
function configuration(j) {
  if (!meter.zeroCommand(j,'config')) throw Error('Antigravity did not return a zero-turn settings receipt');
  const c=j.command.data?.config;
  if (!c || c.modelProvider !== '' || c.useG1Credits !== false || c.customModelsConfig != null || c.gcp != null) throw Error('Antigravity must use its native subscription configuration with AI credits off and no custom provider');
  return {mode:'native-subscription-config',credits:false,customProvider:false};
}
// AGY 1.5.9 auth storage (verified live 2026-11-15): the OAuth token no
// longer lives in a file. The 1.5.9 binary's composite token storage
// (composite_token_storage.go / keyring.go) keeps it in the OS keyring -
// desktop sessions log "keyringAuth: loaded token" and "ChainedAuth:
// authenticated via keyring"; a file fallback is used only when the
// keyring is unavailable (e.g. an SSH session). The string
// "antigravity-oauth" does not occur in the 1.5.9 binary at all:
// ~/.gemini/antigravity-cli/antigravity-oauth-token was removed, so a
// file stat can no longer prove (or disprove) login. Login proof for
// 1.5.9 is the CLI's own zero-turn receipts: /config (native
// subscription, credits off - configuration() above) and /usage
// (authenticated quota read), which the probe collects into the
// receipt's auth field. A legacy token file, when present (pre-1.5.9
// installs), is still accepted as direct proof.
function authProof(home, stat = fs.statSync) {
  try { if (stat(path.join(home,'antigravity-cli','antigravity-oauth-token')).size > 0) return {ok:true,mode:'legacy-token-file'}; } catch {}
  return {ok:false,mode:'keyring'};
}
function rulesText({cwd,houseRules},read=fs.readFileSync) {
  return `${MARKER}\n\n${read(path.join(cwd,'CLAUDE.md'),'utf8')}\n\n${read(houseRules,'utf8')}\n\nYour attached CARL and house rules receipt code is ${RULES_RECEIPT}. Supply it only when the bridge self-check requests the CARL_RULES line.\n`;
}
function ruleParts(text){
  if(Buffer.byteLength(text,'utf8')<=RULES_LIMIT)return [text];
  const parts=[];let part='',bytes=0;const budget=RULES_LIMIT-300;
  for(const char of text){const n=Buffer.byteLength(char,'utf8');if(bytes+n>budget){const paragraph=part.lastIndexOf('\n\n'),line=part.lastIndexOf('\n');const cut=paragraph>part.length/2?paragraph+2:line>part.length/2?line+1:part.length;parts.push(part.slice(0,cut));part=part.slice(cut);bytes=Buffer.byteLength(part,'utf8');}part+=char;bytes+=n;}
  if(part)parts.push(part);
  return parts.map((body,i)=>`${i?'---\ntrigger: always_on\n---\n':''}${MARKER}\n\n# CARL complete rulebook, part ${i+1} of ${parts.length}\nAll parts apply together in their original order. No source text has been omitted.\n\n${body}`);
}
function rulesHeadroom(opts,read=fs.readFileSync) {
  const text=rulesText(opts,read),parts=ruleParts(text),bytes=Math.max(...parts.map(p=>Buffer.byteLength(p,'utf8')));
  return {bytes,limit:RULES_LIMIT,headroom:RULES_LIMIT-bytes};
}
function profile({cwd,nodeExe,serverPath,houseRules},read=fs.readFileSync) {
  const plugin=path.join(cwd,'.agents','plugins',AGENT);
  // agy 1.3.3 resolves Markdown customization paths with POSIX semantics:
  // C:\\... is appended to the agent directory. Use an agent-relative manifest
  // and an exact plugin filter; its paths resolve from the workspace root.
  const rules=rulesText({cwd,houseRules},read);
  const parts=ruleParts(rules);
  return new Map([
    [path.join(cwd,'.agents','agents',AGENT+'.md'),`---\nname: ${AGENT}\ndescription: CARL, Lenny's Mothership operator.\nmainAgent: true\nsubagent: false\ninheritCustomizations: false\nplugins:\n  - "../plugins.json"\n---\n\n${MARKER}\n\n# System Prompt\nYour main-agent profile receipt code is ${CONTEXT_RECEIPT}. Supply it only when the bridge self-check requests the CARL_CONTEXT line.\nYou are CARL, Lenny's PC operator. Follow the attached CARL and house instructions. Use only the mothership MCP door for fleet control. Do not use native send_message, schedule, invoke_subagent, define_subagent, browser_subagent or manage_subagents; those sequencing paths are not wired to CARL's receipts.\n`],
    [path.join(cwd,'.agents','plugins.json'),JSON.stringify({carlManaged:true,entries:[{path:'.agents/plugins',include_only:[AGENT]}]},null,2)+'\n'],
    [path.join(plugin,'plugin.json'),JSON.stringify({name:AGENT,carlManaged:true},null,2)+'\n'],
    [path.join(plugin,'mcp_config.json'),JSON.stringify({carlManaged:true,mcpServers:{mothership:{command:nodeExe,args:[serverPath]}}},null,2)+'\n'],
    ...parts.map((text,i)=>[path.join(plugin,'rules',i?'AGENTS-'+(i+1)+'.md':'AGENTS.md'),text]),
  ]);
}
function writeProfile(opts, read=fs.readFileSync) {
  const files=profile(opts,read);
  for(const [file,text] of files) {
    let old;try{old=read(file,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}
    if(old && !old.includes(MARKER) && !/"carlManaged"\s*:\s*true/.test(old)) throw Error('existing Antigravity profile is not CARL-managed');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file+'.tmp',text);fs.renameSync(file+'.tmp',file);
  }
  const directory=path.join(opts.cwd,'.agents','plugins',AGENT,'rules');
  for(const name of fs.readdirSync(directory))if(/^AGENTS-\d+\.md$/.test(name)){
    const file=path.join(directory,name);if(!files.has(file)&&read(file,'utf8').includes(MARKER))fs.unlinkSync(file);
  }
}
function launchHash(opts, read=fs.readFileSync) {
  const files=[...profile(opts,read)].map(([p,v])=>{if(read(p,'utf8')!==v)throw Error('CARL Antigravity profile changed; probe again');return [p,v];});
  for(const p of [path.join(opts.cwd,'CLAUDE.md'),opts.houseRules,opts.serverPath,path.join(opts.home,'antigravity-cli','settings.json'),path.join(opts.home,'config','config.json')]) {
    let v='';try{v=read(p,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}files.push([p,v]);
  }
  return crypto.createHash('sha256').update(JSON.stringify({args:argsFor(opts.model),files})).digest('hex');
}
// agy saves the main-agent definition inside the native conversation. A
// resumed conversation does not reread that definition from the edited file.
function agentHash(opts, read=fs.readFileSync) {
  // A native conversation retains attached customizations too. Bind all managed
  // profile parts, so new house rules cannot reuse an older instruction set.
  return crypto.createHash('sha256').update(JSON.stringify([...profile(opts,read)])).digest('hex');
}
function carry(saved,ready,sessionId) {
  if(!saved?.ok || !Number.isFinite(saved.at) || !UUID.test(sessionId||'') || saved.threadId!==sessionId) return {ok:false,why:'Antigravity has no passing self-check for its saved conversation'};
  if(!ready.agentHash || saved.agentHash!==ready.agentHash) return {ok:false,why:'Antigravity saved conversation has an older or untracked agent definition; start without resume and run its required check'};
  if(saved.launchHash!==ready.hash || saved.cliVersion!==ready.version || ['path','size','mtimeMs'].some(k=>saved.cliStamp?.[k]!==ready.exe[k])) return {ok:false,why:'Antigravity launch settings or executable changed since its self-check'};
  return {ok:true,at:saved.at,cliVersion:saved.cliVersion};
}
function initProof(ev,{cwd,model,sessionId}={}) {
  const i=ev?.init;
  if(ev?.event!=='init' || !UUID.test(ev.conversation_id||'') || (sessionId && ev.conversation_id!==sessionId)
      || i?.model!==model || i.agent!==AGENT || path.resolve(i.cwd||'')!==path.resolve(cwd) || i.permission_mode!=='always-proceed'
      || !['run_command','view_file','call_mcp_tool'].every(t=>i.tools?.includes(t))) throw Error('Antigravity init does not match CARL model, agent, conversation, permissions or builder tools');
  return {sessionId:ev.conversation_id,model:i.model,agent:i.agent,permissions:i.permission_mode,tools:i.tools};
}
function createStream(child,{onEvent=()=>{},onError=()=>{}}={}) {
  let closed=false,buf='';const decoder=new StringDecoder('utf8');
  const fail=e=>{if(closed)return;closed=true;onError(mask(String(e)).slice(0,1000));};
  child.stdout.on('data',chunk=>{
    if(closed)return;buf+=typeof chunk==='string'?chunk:decoder.write(chunk);
    if(buf.length>2*1024*1024)return fail('Antigravity protocol line exceeds 2 MiB');
    let n;while(!closed && (n=buf.indexOf('\n'))>=0){const line=buf.slice(0,n);buf=buf.slice(n+1);if(!line.trim())continue;let v;try{v=JSON.parse(line);}catch{return fail('Antigravity emitted invalid JSON');}
      if(!v || !['init','step_update','result'].includes(v.event))return fail('Antigravity emitted an invalid event envelope');
      try{onEvent(v);}catch{return fail('Antigravity event could not be processed');}}
  });
  child.stderr?.resume();child.stdin.on('error',()=>fail('Antigravity input closed'));
  child.on('error',()=>fail('Antigravity process failed'));child.on('close',c=>fail(`Antigravity exited ${c}`));child.stdout.resume?.();
  return {close(){closed=true;try{child.stdin.end();}catch{}},get closed(){return closed;}};
}
function judge(r,{selfCheck=false,response=''}={}) {
  const failures=[],check=(v,n,d)=>{if(!v)failures.push({check:n,detail:d});};
  const lines=String(response).split(/\r?\n/).map(l=>l.trim());
  const activity={tools:[...new Set(r?.tools||[])],toolsOverflow:!!r?.toolsOverflow,
    contextLinePresent:lines.includes(`CARL_CONTEXT: ${CONTEXT_RECEIPT}`),rulesLinePresent:lines.includes(`CARL_RULES: ${RULES_RECEIPT}`)};
  check(r?.receipt?.integrity?.toLowerCase()==='medium' && r.receipt.elevationType?.toLowerCase()==='limited','launch','Antigravity requires a Medium/limited child');
  check(r?.envClean && r.auth?.mode==='native-subscription-config' && r.auth.credits===false,'auth','native subscription settings, credits off and a clean environment are required');
  check(r?.session?.agent===AGENT && UUID.test(r.session.sessionId||''),'session','CARL agent and native conversation must match');
  check(r?.doorVerified===true,'door','MCP must connect through the OS-verified child ancestry');
  if(selfCheck){
    for(const verb of ['op.status','fleet.list'])check(r?.doorCalls?.some(c=>c.verb===verb&&c.ok),verb,'the self-check must make this actual verified call');
    check(activity.contextLinePresent,'context','the attached CARL main-agent profile must supply its receipt code');
    check(activity.rulesLinePresent,'context-rules','the attached CARL and house rules must supply their own receipt code');
    const forbidden=activity.tools.filter(n=>!['call_mcp_tool','list_resources','finish','list_permissions'].includes(n)&&!/^mcp[_:.].*(?:helm_status|fleet_list)$/.test(n));
    check(!activity.toolsOverflow && !forbidden.length,'context-tools',`self-check tool scope failed: ${activity.toolsOverflow?'tool ledger overflow':forbidden.map(n=>mask(String(n)).slice(0,100)).join(', ').slice(0,500)}; native file, command, web and delegation tools are forbidden, including schema and output-file reads`);
    check(!r?.doorCalls?.some(c=>!['op.status','fleet.list'].includes(c.verb)),'check-scope','only status and fleet reads belong in this self-check');
  }
  return {ok:!failures.length,failures,record:{...r?.session,cliVersion:r?.version,contextReceipt:selfCheck&&!failures.some(f=>f.check.startsWith('context'))?CONTEXT_RECEIPT:null,rulesReceipt:selfCheck&&!failures.some(f=>f.check.startsWith('context'))?RULES_RECEIPT:null},activity,door:{verified:r?.doorVerified===true,calls:r?.doorCalls||[]}};
}
module.exports={DEFAULT_MODEL,AGENT,MARKER,CONTEXT_RECEIPT,RULES_RECEIPT,RULES_LIMIT,UUID,CAPABILITIES,SELF_CHECK,SELF_CHECK_TOOLS,argsFor,checkExe,versionOK,configuration,authProof,rulesText,rulesHeadroom,profile,writeProfile,launchHash,agentHash,carry,initProof,createStream,judge};
