// One-shot local diagnostic. No network, model, auth, transcript or settings access.
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {identifyCodexProcesses} from './session-program-evidence.mjs';
const script="Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe'\" | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; executablePath=$_.ExecutablePath; commandLine=$_.CommandLine; startedAt=$_.CreationDate.ToUniversalTime().ToString('o') } } | ConvertTo-Json -Compress";
const raw=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
const data=raw.trim()?JSON.parse(raw):[];
let lockOwners=[],lockError=null;
try{lockOwners=JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./codex-lock-owners.ps1',import.meta.url))],{windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:1024*1024}));}catch{lockError='Windows lock ownership unavailable';}
const report=identifyCodexProcesses(Array.isArray(data)?data:[data],[path.join(os.homedir(),'AppData','Local','OpenAI','Codex','bin')],lockOwners);
report.lockOwnership={available:!lockError,error:lockError};
const dbPath=path.join(os.homedir(),'.codex','state_5.sqlite');
report.metadata={available:false,mode:'read only; no conversation text'};
if(existsSync(dbPath)){
 let db;
 try{
  db=new DatabaseSync(dbPath,{readOnly:true});
  // Fetch only identities already found in processes, not historical conversation text.
  const query=db.prepare('SELECT id, source, originator, cli_version FROM threads WHERE id = ?');
  for(const s of report.sessions){const row=query.get(s.nativeSessionId);s.nativeRecordConfirmed=!!row;if(row)s.nativeMetadata={source:row.source,originator:row.originator,version:row.cli_version};}
  report.metadata.available=true;
 }catch{report.metadata.reason='Native database unavailable or schema unsupported';}
 finally{db?.close();}
}
report.limitations=['Only OS-held native writer locks or explicit resume IDs establish session identity; unloaded/saved conversations omitted','Running process does not prove busy, idle, or waiting','Only the verified installed Codex executable root is supported','No changes made to Board or the live bridge'];
process.stdout.write(JSON.stringify(report,null,2)+'\n');
