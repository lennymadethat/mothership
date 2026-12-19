'use strict';
// Native CLI slash commands are reads, not model prompts (agy >= 1.3.3).
// Never fall back to a tiny paid/model turn when a read is unavailable.
const { cleanEnv } = require('./agy-meter-env');
const nativeQuota = require('./native-quota');
function zeroCommand(j, name) {
  return j?.status === 'SUCCESS' && j.conversation_id === '' && j.num_turns === 0
    && j.command?.name === name && j.usage && ['input_tokens','output_tokens','thinking_tokens','cache_read_tokens','total_tokens'].every(k => j.usage[k] === 0);
}
function groupFor(model = 'gemini-4-argon-medium') {
  if (/^gemini[- ]/i.test(model)) return 'gemini';
  if (/^(claude[- ]|gpt-oss[- ])/i.test(model)) return '3p';
  return null;
}
function versionOK(v) { const m=/^v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(String(v).trim()); return !!m && (+m[1]>1 || +m[1]===1 && (+m[2]>3 || +m[2]===3 && +m[3]>=3)); }
function parseUsage(j, model = 'gemini-4-argon-medium') {
  if (!zeroCommand(j, 'usage')) return null;
  const group = groupFor(model); if (!group) return null;
  const groups = j.command.data?.groups; if (!Array.isArray(groups)) return null;
  const buckets = groups.flatMap(g => Array.isArray(g.buckets) ? g.buckets : []);
  if (/^gemini[- ]4[- ]argon/i.test(model)) {
    const argon = buckets.filter(b => b?.id === 'gemini-argon-wtu-weekly');
    if (argon.length > 1) return null;
    if (argon.length === 1) {
      const b = argon[0], remaining = b.remaining_fraction, reset = Date.parse(b.reset_time);
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !Number.isFinite(reset)) return null;
      const pct = (1 - remaining) * 100, windows = [{ slot: 'gemini-argon-wtu-weekly', mins: 10080, pct, resetsAt: reset }];
      return { capped: pct >= 100, pct5h: 0, pct7d: pct, windows, resetsAt: pct >= 100 ? reset : null, plan: null, quotaGroup: group, model };
    }
  }
  const windows = [];
  const wkBucket = buckets.find(b => b?.id === `${group}-weekly`);
  for (const [id, mins] of [[`${group}-5h`,300],[`${group}-weekly`,10080]]) {
    const matches = buckets.filter(b => b?.id === id);
    if (matches.length !== 1) return null;
    const b = matches[0], remaining = b.remaining_fraction;
    let reset = Date.parse(b.reset_time);
    if (!Number.isFinite(reset) && b.disabled === true && wkBucket) reset = Date.parse(wkBucket.reset_time);
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !Number.isFinite(reset)) return null;
    windows.push({ slot:id, mins, pct: (1-remaining)*100, resetsAt:reset });
  }
  const full = windows.filter(w => w.pct >= 100);
  return { capped:full.length > 0, pct5h:windows[0].pct, pct7d:windows[1].pct, windows,
    resetsAt:full.length ? Math.max(...full.map(w => w.resetsAt)) : null, plan:null, quotaGroup:group, model };
}
async function readUsage({ resolveAgy, model, ...opts } = {}) {
  let cmd; try { cmd = resolveAgy ? resolveAgy() : require('./runners/agy-cli').resolveAgy(); } catch {}
  if (!/^[A-Za-z]:[\\/].*[\\/]agy\.exe$/i.test(cmd || '')) return { error:'Antigravity meter needs an absolute agy.exe path' };
  if (!groupFor(model)) return { error:'Antigravity quota group is unknown for this model' };
  const read = args => nativeQuota.read({ ...opts, exe:cmd, args });
  const version=await read(['--version']);
  if(version.error || !versionOK(version.out)) return {error:version.error || 'Antigravity 1.3.3 or newer is required for a zero-turn quota read'};
  const r=await read(['--print=/usage','--output-format','json','--print-timeout','15s']);if(r.error)return r;
  try{return parseUsage(JSON.parse(r.out),model)||{error:'Antigravity did not return a valid zero-turn quota receipt'};}
  catch{return {error:'Antigravity quota output was not JSON'};}
}
module.exports = { zeroCommand, groupFor, parseUsage, cleanEnv, readUsage, versionOK };
