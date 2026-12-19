'use strict';
// A metadata-only reader. Fixed paths and fixed Task Scheduler names; no model,
// reset, process signal, transcript body, user-selected path or provider probe.
const fs=require('fs'),path=require('path'),os=require('os');
const {execFile}=require('child_process');
const TASKS=['GymAiRunner','GymEyeKeepUp','HallOfFame-JC-Daily','HallOfFame-Viewer','HallOfFame-Tunnel','ShelfNamePass','ShelfWatch'];
const num=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
const stamp=v=>v!==null&&v!==undefined&&Number.isFinite(new Date(v).getTime())&&new Date(v).getUTCFullYear()>=2000?new Date(v).toISOString():null;
const text=v=>typeof v==='string'?v.slice(0,120):null;
function taskSnapshot(){
 const names=TASKS.map(s=>"'"+s+"'").join(',');
 const script=`$ErrorActionPreference='Stop'; $reportTasks=@(Get-ScheduledTask -TaskName @(${names}) -ErrorAction SilentlyContinue); @($reportTasks | ForEach-Object { try { $reportTask=$_; $reportInfo=Get-ScheduledTaskInfo -InputObject $reportTask -ErrorAction Stop; [pscustomobject]@{name=$reportTask.TaskName;state=[string]$reportTask.State;lastRunAt=$(if($reportInfo.LastRunTime){$reportInfo.LastRunTime.ToUniversalTime().ToString('o')}else{$null});nextRunAt=$(if($reportInfo.NextRunTime){$reportInfo.NextRunTime.ToUniversalTime().ToString('o')}else{$null});lastExit=$reportInfo.LastTaskResult} } catch { [pscustomobject]@{name=$_.TaskName;state='unavailable'} } }) | ConvertTo-Json -Compress`;
 return new Promise(resolve=>execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:7000,maxBuffer:40000},(e,out)=>{try{const rows=JSON.parse(out);resolve(Array.isArray(rows)?rows:[])}catch{resolve([])}}));
}
function sqliteFile(file,query){
 if(!fs.existsSync(file))return null;
 let db;try{const {DatabaseSync}=require('node:sqlite');db=new DatabaseSync(file,{readOnly:true,timeout:1000});return db.prepare(query).get()}catch{return null}finally{try{db?.close()}catch{}}
}
function tasksFor(names,rows){return names.map(name=>{const r=rows.find(r=>r.name===name);return {name,state:text(r?.state)||'unavailable',lastRunAt:stamp(r?.lastRunAt),nextRunAt:stamp(r?.nextRunAt),lastExit:num(r?.lastExit)}})}
function taskReport(names,rows,checkedAt){
 const tasks=tasksFor(names,rows),known=tasks.some(t=>t.state!=='unavailable'),running=tasks.some(t=>t.state==='Running');
 return {checkedAt,source:'Workstation Task Scheduler (read only)',status:running?'Scheduled task running':known?'Scheduled tasks inspected':'Task status unavailable',reachability:{state:known?'reachable':'unavailable',meaning:'Task Scheduler records, not model or pipeline success.'},activity:{state:running?'task-running':known?'no-task-running':'unknown',lastActivityAt:tasks.map(t=>t.lastRunAt).filter(Boolean).sort().at(-1)||null},context:{tokens:null,refreshAt:null,measuredAt:null,kind:'not-applicable',source:'A job group contains separate model calls, not one held chat.'},lastReply:null,continuity:{part:null,lastRenewedAt:null},telegram:{state:'not-assessed',delivery:'not-tested'},tasks};
}
async function collect({sessions=[],meters={},rolloverPct=92,documents=path.join(os.homedir(),'Documents'),readTasks=taskSnapshot,readSqlite=sqliteFile,now=Date.now}={}){
 const checkedAt=new Date(now()).toISOString(),reports={};
 const rows=await readTasks();
 reports['gym-jobs']=taskReport(['GymAiRunner','GymEyeKeepUp'],rows,checkedAt);
 reports['shelf-jobs']=taskReport(['ShelfNamePass','ShelfWatch'],rows,checkedAt);
 reports['hall-of-fame']=taskReport(['HallOfFame-JC-Daily'],rows,checkedAt);
 const hof=path.join(documents,'hall-of-fame','clones','jc-Analyst');
 const ledger=readSqlite(path.join(hof,'ledger.sqlite'),'SELECT MAX(updated) AS last_update,COUNT(*) AS items FROM items');
 if(ledger){reports['hall-of-fame'].pipeline={lastActivityAt:stamp(ledger.last_update*1000),itemCount:num(ledger.items),source:'Harvest ledger activity; not a model-answer receipt.'}}
 const last=readSqlite(path.join(hof,'chats.sqlite'),'SELECT ts FROM turns ORDER BY id DESC LIMIT 1');
 reports['jc-Analyst']={...taskReport(['HallOfFame-Viewer','HallOfFame-Tunnel'],rows,checkedAt),source:'Hall of Fame local chat metadata + Task Scheduler (read only)',context:{tokens:null,refreshAt:null,measuredAt:null,kind:'not-applicable',source:'JC uses fresh calls with rebuilt history and memory, not a held native chat.'},lastReply:last?{at:stamp(last.ts),provider:null,model:null,effort:null,elapsedMs:null,source:'Saved chat completion time; historical model was not recorded.'}:null};
 const active=sessions.filter(s=>s&&!s.archived),carl=active.find(s=>s.key==='carl');
 function sessionReport(s){return {checkedAt,source:'Mothership saved session metadata',status:s?'Session registered':'No saved session',reachability:{state:'reachable',meaning:'The Mothership bridge answered; a saved session is not proof of a running model.'},activity:{state:s?.busy?'working':s?'idle':'unknown',lastActivityAt:stamp(s?.lastUsed)},context:{tokens:num(s?.ctx?.used),refreshAt:num(s?.ctx?.limit)!==null?Math.floor(s.ctx.limit*rolloverPct/100):null,modelWindow:num(s?.ctx?.window),measuredAt:null,kind:s?.ctx?'saved-estimate':'unknown',source:'Saved card context; measurement time is unavailable. Refresh fires at the configured rollover percentage of the card limit.'},lastReply:null,configuration:{provider:text(s?.provider||s?.secondBrain),model:text(s?.model),effort:text(s?.effort)},continuity:{part:num(s?.part),lastRenewedAt:null},telegram:{state:'not-assessed',delivery:'not-tested'}}}
 reports['carl-build']=sessionReport(carl);
 reports['build-sessions']={...sessionReport(null),status:'Build-session registry inspected',activity:{state:active.some(s=>s.busy)?'working':'idle',sessionCount:active.length,lastActivityAt:active.map(s=>stamp(s.lastUsed)).filter(Boolean).sort().at(-1)||null},context:{tokens:null,refreshAt:null,measuredAt:null,kind:'not-applicable',source:'A family of separate build sessions has no single context percentage.'}};
 const accountUsage={};
 for(const provider of ['anthropic','codex','muse','grok','antigravity','opencode']){
  const m=meters[provider];accountUsage[provider]={provider,source:text(m?.source),checkedAt:stamp(m?.checkedAt),state:m&&!m.error?'cached':'unknown',observedAt:stamp(m?.observedAt),windowsComplete:m?.windowsComplete!==false,extraUsage:typeof m?.extraUsage==='boolean'?m.extraUsage:null,pct5h:num(m?.pct5h),pct7d:num(m?.pct7d),resetsAt:stamp(m?.resetsAt),windows:Array.isArray(m?.windows)?m.windows.slice(0,10).map(w=>({mins:num(w.mins),pct:num(w.pct),resetsAt:stamp(w.resetsAt)})):[],meaning:'Shared account allowance across agents; never an individual agent context meter.'};
 }
 return {ok:true,schemaVersion:1,checkedAt,reports,accountUsage};
}
module.exports={collect,taskSnapshot,sqliteFile};
