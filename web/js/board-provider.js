// Provider evidence comes from fleet metadata, never a display name or folder.
const PROVIDERS = {anthropic:'Claude',anthropiccredits:'Claude (API Credits from Sub)',claude:'Claude',codex:'Codex',openai:'OpenAI',grok:'Grok',antigravity:'Antigravity',gemini:'Gemini',muse:'Muse',opencode:'opencode'};
export function boardProvider(row) {
  if (row.program) return ({codex:{key:'codex',label:'Codex'},'claude-code':{key:'anthropic',label:'Claude Code'}})[row.program] || null;
  if (row.provider) return PROVIDERS[row.provider] ? {key:row.provider === 'claude' ? 'anthropic' : row.provider,label:PROVIDERS[row.provider]} : null;
  if (row.kind === 'card') return null;
  const native = ['cli','cli-unregistered','desktop'].includes(row.kind);
  const classified = row.kindBasis === 'classifier';
  const registered = row.registry === true && ['cli','sdk-cli'].includes(row.entrypoint) && typeof row.version === 'string' && !!row.version;
  return native && (classified || registered) ? {key:'anthropic',label:'Claude'} : null;
}
export const isLarryBoardRow = row => row.key === 'work-fieldagent' || row.sessionId === 'card:work-fieldagent' || row.agent === 'fieldagent';
