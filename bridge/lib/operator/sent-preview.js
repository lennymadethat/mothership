'use strict';
// Read-only presentation of CARL's native SendMessage ledger. The ledger keeps
// a 200-character preview, not the full message; never invent the missing rest.
function sentTo(rows, sessionId, limit = 40) {
  const id = String(sessionId || '').replace(/^card:/, '');
  if (!id) return [];
  const results = new Map((rows || []).filter(r => r && r.kind === 'result' && r.toolUseId).map(r => [r.toolUseId, r]));
  return (rows || []).filter(r => r && r.kind === 'send' && r.toSessionId === id)
    .filter(r => { const x = results.get(r.toolUseId); return x && !x.isError && !['refused', 'error', 'expired'].includes(x.state); })
    .slice(-limit).map(r => ({ ts: r.ts, text: String(r.preview || ''), truncated: Number(r.chars) > String(r.preview || '').length, state: results.get(r.toolUseId).state }));
}
module.exports = { sentTo };
