'use strict';
const crypto=require('crypto');
const {CAPABILITIES}=require('./agy-helm');
const {mask}=require('./oplog');
// One owned streaming process per turn. init/user_input are never an echo.
function createAgyHeld({launchTurn,verifyTurn,onEvent=()=>{},onRelease=()=>{},now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout}={}) {
  let state='off',sessionId=null,model=null,lastInit=null,run=null,since=null;
  const emit=(name,p={})=>onEvent(name,{...p,helm:'antigravity',model,at:now()});
  const setState=s=>{state=s;since=now();emit('op.state',{state:s});};
  function finish(r,result,error,stopped=false) {
    if(r.finished)return;r.finished=true;clearTimer(r.timer);
    if(result && result.conversation_id!==sessionId) error='Antigravity returned a different conversation';
    if(!stopped && result?.status!=='SUCCESS' && !error) error=mask(String(result?.error||`Antigravity ended ${result?.status||'without a result'}`)).slice(0,1000);
    if(!stopped && !error && !r.started) error='Antigravity returned without live agent activity';
    let proof;
    if(!stopped && !error){try{proof=verifyTurn({launch:r.launch,sessionId,response:result?.response});}catch{}if(!proof?.ok)error=proof?.failures?.map(f=>`${f.check}: ${f.detail}`).join('; ')||'Antigravity turn evidence missing';}
    r.answer?.({sent:r.sent,error:r.sent?undefined:error||'Antigravity stopped before send'});
    const current=run===r;if(current)run=null;
    r.launch?.stream?.close();try{r.launch?.kill();}catch{}onRelease(r.launch);
    const ok=!stopped&&!error&&proof?.ok===true,ids=r.saidId?[r.saidId]:[];
    // The result contains the current turn's full response; stream deltas may
    // be absent for short replies. Never append it to already streamed text.
    const text=typeof result?.response==='string'?result.response.slice(0,2*1024*1024):r.text;
    emit('op.done',{resultId:`antigravity:${sessionId||'unstarted'}:${r.id}`,sessionId,saidIds:ok?ids:[],failedSaidIds:!ok&&!stopped?ids:[],stoppedSaidIds:stopped?ids:[],
      text,isError:!ok&&!stopped,status:stopped?'stopped':ok?'success':'error',errors:error?[error]:[],terminalReason:error||null,costUsdTurn:null,turnMs:now()-r.sentAt,
      usage:result?.usage||null,proof,receiptBasis:'antigravity-agent-activity'});
    if(current&&!['off','dead'].includes(state))setState('idle');
  }
  function event(r,e){
    if(r.finished||run!==r||!r.prompting)return;
    if(!r.sent){if(r.early.length<200)r.early.push(e);return;}
    if(e.event==='result')return finish(r,e.result,null);
    const s=e.step_update;
    if(e.event!=='step_update'||s?.conversation_id!==sessionId||!['agent_response','tool','thinking'].includes(s.step_type))return;
    if(!r.started){r.started=true;emit('op.started',{saidId:r.saidId,sendId:r.id,threadId:sessionId,receiptBasis:'antigravity-agent-activity'});}
    if(s.step_type==='agent_response'){
      if(!r.replying){r.replying=true;emit('op.event',{kind:'replying',saidId:r.saidId,sendId:r.id,threadId:sessionId,receiptBasis:'antigravity-agent-activity'});}
      const delta=String(s.text_delta||'').slice(0,Math.max(0,2*1024*1024-r.text.length));r.text+=delta;if(delta)emit('op.event',{kind:'text',delta,saidId:r.saidId});
    } else if(s.step_type==='tool') {
      if(!r.tools.has(s.step_index)){r.tools.add(s.step_index);emit('op.event',{kind:'tooluse',name:s.tool_name||s.tool_info?.name||'Antigravity tool',toolUseId:String(s.step_index),preview:''});}
      if(s.state==='DONE')emit('op.event',{kind:'toolresult',toolUseId:String(s.step_index),isError:!!s.tool_info?.error,ms:null});
    }
  }
  async function write(saidId,text){
    if(state!=='idle'||run)return {sent:false,error:'Antigravity is mid-turn; send after it finishes'};
    const r={id:crypto.randomUUID(),saidId,sentAt:now(),text:'',sent:false,finished:false,early:[],tools:new Set()};run=r;setState('busy');
    let l;try{l=await launchTurn({threadId:sessionId,model,onLaunch:c=>{r.launch=c;},onEvent:e=>event(r,e),onError:e=>{if(r.prompting)finish(r,null,e);}});}catch(e){l={ok:false,reason:e.message};}
    if(r.finished||run!==r){l?.stream?.close();try{l?.kill();}catch{}return {sent:false,error:'Antigravity launch was stopped'};}
    if(!l?.ok){finish(r,null,l?.reason||'Antigravity setup failed');return {sent:false,error:l?.reason||'Antigravity setup failed'};}
    r.launch=l;sessionId=l.session.sessionId;
    lastInit={model:l.session.model,cliVersion:l.carlAgy.version,permissionMode:l.session.permissions,apiKeySource:'native-subscription-config',mcp:[{name:'mothership',status:'configured-not-yet-verified'}],tools:l.session.tools};
    emit('op.event',{kind:'init',...lastInit,sessionId,capabilities:CAPABILITIES});
    return new Promise(resolve=>{
      let answered=false;r.answer=v=>{if(!answered){answered=true;resolve(v);}};r.prompting=true;
      r.timer=setTimer(()=>finish(r,null,'Antigravity turn exceeded 30 minutes'),30*60_000);
      try{l.child.stdin.write(JSON.stringify({event:'user',message:{content:text}})+'\n',err=>{
        if(r.finished)return;if(err)return finish(r,null,'Antigravity prompt could not be written');r.sent=true;
        emit('op.sent',{saidId,id:r.id,sentAt:r.sentAt,ackMs:now()-r.sentAt});
        for(const e of r.early.splice(0))event(r,e);r.answer({sent:true,id:r.id,sentAt:r.sentAt,ackMs:now()-r.sentAt});
      });}catch{finish(r,null,'Antigravity prompt could not be written');}
    });
  }
  function stop({off=true}={}){const r=run;state=off?'off':'dead';if(r)finish(r,null,null,true);setState(state);return {how:r?'kill-own-turn':'none',partialText:r?.text||''};}
  return {start(p){if(!['off','dead'].includes(state))return {ok:false,reason:'Antigravity is already running'};model=p.model;sessionId=p.sessionId||null;lastInit=null;setState('idle');return {ok:true,sessionId};},write,stop,
    status:()=>({state,sessionId,pid:run?.launch?.receipt?.childPid||null,since,lastInit,held:run?1:0,rateLimit:null}),
    sends:()=>run?.saidId?[{saidId:run.saidId,status:run.replying?'replying':run.started?'started':'sent'}]:[],
    interrupt:async()=>({acked:false,reason:'Antigravity interrupt is not proven; Stop ends only its own process'}),
    prepareForUpdate:async()=>{const partial=!!run,lastSaidId=run?.saidId;return {...stop({off:false}),partial,lastSaidId};}};
}
module.exports={createAgyHeld};
