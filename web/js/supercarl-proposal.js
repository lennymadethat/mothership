// Only a single top-level, terminal request in the author's own final reply.
// Fences inside quotes, examples, or larger code fences remain ordinary text.
export function ownProposal(text) {
  const lines = String(text || '').split(/\r?\n/);
  let fence = null, start = 0, body = [], found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>/.test(line)) continue;
    if (!fence) {
      const m = /^(`{3,}|~{3,})([^`]*)$/.exec(line);
      if (m) { fence = m[1]; start = i; body = []; }
    } else if (line === fence) {
      if (/^```supercarl-(decision|action)\s*$/.test(lines[start])) {
        try {
          const p = JSON.parse(body.join('\n'));
          if (typeof p.proposedAction === 'string' && p.proposedAction.trim() && p.proposedAction.length <= 2000 && typeof p.whyNeeded === 'string' && p.whyNeeded.length <= 1000) found.push({ ...p, action: p.proposedAction.trim(), why: p.whyNeeded.trim(), start, end: i });
        } catch {}
      }
      fence = null;
    } else body.push(line);
  }
  if (found.length !== 1 || fence) return null;
  const p = found[0], tail = lines.slice(p.end + 1).join('\n').trim();
  if (tail && !/^(?:In plain English:\s*```[^\n]*\n[\s\S]*?```|```[^\n]*\n\s*PLAIN ENGLISH:[\s\S]*?```)\s*$/i.test(tail)) return null;
  return { ...p, whole: lines.slice(p.start, p.end + 1).join('\n') };
}

export function sourceTime(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function noticePolicy(text, { failed = false, supported = false, action = null, userRequested = false } = {}) {
  const prose = String(text).replace(/```supercarl-(?:decision|action)[\s\S]*?```/g, '');
  const alreadyApproved = /already (?:approved|chose|authorized)|previously approved|approval (?:is )?already (?:recorded|granted)/i.test(prose);
  const routine = /nothing[^.!?\n]{0,80}(?:needed changing|needs? (?:a decision|changing)|to do)|no (?:new )?(?:action|decision|changes?|proposals?)[^.!?\n]{0,35}(?:needed|required|filed)|unchanged|same (?:issue|fingerprint|backlog)|routine (?:check|update)/i.test(prose);
  // Failure evidence wins over an unrelated "no action" sentence.
  const kind = failed ? 'failed' : action && !alreadyApproved ? 'decision' : 'finished';
  return { kind, routine: !failed && (routine || alreadyApproved), alreadyApproved,
    interrupt: failed || (kind === 'decision' && supported),
    priority: failed ? 3 : kind === 'decision' && supported ? 2 : userRequested ? 1 : 0 };
}
