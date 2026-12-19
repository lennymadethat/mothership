// On-demand discovery only. No timers, model calls, messages or process controls.
const {execFile}=require('child_process');
const path=require('path');
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function normalize(report,machineId){
 const seen=new Set();
 return (Array.isArray(report.sessions)?report.sessions:[]).filter(s=>s.program==='codex'&&UUID.test(s.nativeSessionId||'')&&s.nativeRecordConfirmed===true).flatMap(s=>{
  const id=s.nativeSessionId.toLowerCase();if(seen.has(id))return [];seen.add(id);
  return [{sessionId:'codex:'+id,nativeSessionId:id,machineId,program:'codex',programBasis:s.identityBasis,
   kind:'external',externalReadOnly:true,name:'Codex '+(s.nativeMetadata?.originator==='Codex Desktop'?'Desktop':'CLI')+' '+id.slice(-6),short:id.slice(-6),
   owner:'external',status:'unknown',statusAgeS:null,pid:s.pid,startedAt:s.processStartedAt,
   identityBasis:s.identityBasis,version:s.nativeMetadata?.version||null}];
 });
}
function createReader({run=execFile,platform=process.platform,now=Date.now}={}){
 let pending=null,cached=null,at=0;
 return function read(machineId){
  if(platform!=='win32')return Promise.resolve({ok:true,rows:[],supported:false});
  if(cached&&now()-at<2000)return Promise.resolve({...cached,rows:cached.rows.map(r=>({...r,machineId}))});
  if(pending)return pending;
  pending=new Promise(resolve=>run(process.execPath,[path.join(__dirname,'../../tools/inspect-session-programs.mjs')],{windowsHide:true,timeout:20000,maxBuffer:1024*1024,encoding:'utf8'},(error,stdout)=>{
   let result;
   try{if(error)throw error;const report=JSON.parse(stdout);result={ok:true,rows:normalize(report,machineId),unresolvedPrograms:report.programs?.length||0,asOf:new Date(now()).toISOString()};
    if(((report.sessions?.length||0)+(report.programs?.length||0)>0) && (report.lockOwnership?.available===false||report.metadata?.available===false))result={...result,ok:false,error:'Codex native identity source unavailable'};
   }catch{result={ok:false,rows:[],error:'Codex native discovery unavailable'};}
   cached=result;at=now();resolve(result);
  })).finally(()=>{pending=null;});return pending;
 };
}
module.exports={normalize,createReader};
