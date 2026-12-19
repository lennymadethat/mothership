// Read-only program/session evidence. Never returns raw process command lines.
import path from 'node:path';
export function identifyCodexProcesses(processes, trustedRoots, lockOwners = []) {
 const sessions=[], programs=[];
 for(const p of processes) {
  const exe=p.executablePath;
  if(typeof exe!=='string'||path.win32.basename(exe).toLowerCase()!=='codex.exe')continue;
  if(!trustedRoots.some(root=>{const rel=path.win32.relative(root,exe);return rel&&!rel.startsWith('..')&&!path.win32.isAbsolute(rel);}))continue;
  const command=String(p.commandLine||'').replace(/^\s*(?:"[^"]+"|\S+)\s*/, '');
  // Narrow grammar: direct resume only. Never search arbitrary prompt/config text.
  const match=command.match(/^(?:exec\s+)?resume\s+"?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"?(?=\s|$)/i);
  const base={program:'codex',pid:p.pid,processStartedAt:p.startedAt||null,identityBasis:'executable under verified Codex installation'};
  if(match) sessions.push({...base,nativeSessionId:match[1].toLowerCase(),sessionId:'codex:'+match[1].toLowerCase(),activity:'unknown',identityBasis:'verified Codex executable plus explicit native resume ID'});
  else programs.push({...base,sessionIdentity:'unresolved',reason:'Process identity does not establish its loaded conversations'});
 }
 // A lock filename alone is not evidence; require an OS-reported holder whose
 // executable was independently validated above. Ownership proves loaded, not busy.
 const verified=new Map([...sessions,...programs].map(p=>[p.pid,p]));
 for(const lock of lockOwners){
  if(lock.error||! /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(lock.nativeSessionId||''))continue;
  for(const pid of lock.pids||[]){
   const owner=verified.get(pid);if(!owner)continue;
   if(lock.processStarts && (!owner.processStartedAt || Date.parse(lock.processStarts[String(pid)])!==Date.parse(owner.processStartedAt)))continue;
   const nativeSessionId=lock.nativeSessionId.toLowerCase();
   sessions.push({program:'codex',pid,processStartedAt:owner.processStartedAt,nativeSessionId,sessionId:'codex:'+nativeSessionId,activity:'unknown',identityBasis:'verified Codex executable holds native thread writer lock'});
  }
 }
 const seen=new Map();
 for(const s of sessions){const prev=seen.get(s.sessionId);if(prev){if(!prev.pids.includes(s.pid))prev.pids.push(s.pid);if(s.identityBasis.includes('writer lock'))prev.identityBasis=s.identityBasis;}else seen.set(s.sessionId,{...s,pids:[s.pid]});}
 return {sessions:[...seen.values()],programs:programs.filter(p=>!sessions.some(s=>s.pid===p.pid))};
}
