// Per-session activity ring — tools, vault touches, spend, hangs, opinions.
// Bridge emits live events; phone paints a side rail. Pure memory, no disk.

const MAX_PER_KEY = 80;
const feeds = new Map(); // key -> [{id, ts, kind, ...}]

function push(key, item) {
  if (!key || !item) return null;
  const entry = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    ts: Date.now(),
    ...item,
  };
  let list = feeds.get(key);
  if (!list) { list = []; feeds.set(key, list); }
  list.unshift(entry);
  if (list.length > MAX_PER_KEY) list.length = MAX_PER_KEY;
  return entry;
}

function list(key, limit = 40) {
  const list = feeds.get(key) || [];
  return list.slice(0, Math.min(80, Math.max(1, limit | 0)));
}

function clear(key) {
  if (key) feeds.delete(key);
}

// Heuristics: vault paths, API-ish tool names, resource reads.
const VAULT_RE = /(?:[Gg]:[\\/]My Drive[\\/]vault|[\\/]vault[\\/]|wiki[\\/]projects|wiki[\\/]methodology|wiki[\\/]log\.md|wiki[\\/]chats|CLAUDE\.md|\.env\.master)/i;
const API_RE = /(?:supabase|stripe|cloudflare|beehiiv|eodhd|openai|anthropic|xai|github|wrangler|fetch|http)/i;

function classifyTool(name, inputPreview) {
  const n = String(name || '');
  const inp = typeof inputPreview === 'string' ? inputPreview : JSON.stringify(inputPreview || '');
  const paths = [];
  const re = /(?:file_path|path|file|target|notebook_path)"?\s*[:=]\s*"([^"]{1,240})"/gi;
  let m;
  while ((m = re.exec(inp))) {
    if (m[1] && !paths.includes(m[1])) paths.push(m[1]);
  }
  const re2 = /"((?:[A-Za-z]:\\|\/)[^"]{2,200})"/g;
  while ((m = re2.exec(inp))) {
    if (m[1] && !paths.includes(m[1])) paths.push(m[1]);
  }
  const vaultHits = paths.filter((p) => VAULT_RE.test(p));
  let kind = 'tool';
  if (vaultHits.length) kind = 'vault';
  else if (/read|grep|glob|search/i.test(n) && paths.length) kind = 'read';
  else if (/write|edit|multi.?edit|create|delete|move|rename/i.test(n)) kind = 'write';
  else if (/bash|shell|powershell|terminal|exec/i.test(n)) kind = 'shell';
  else if (API_RE.test(n) || API_RE.test(inp)) kind = 'api';
  return {
    kind,
    name: n.slice(0, 80),
    paths: paths.slice(0, 6),
    vault: vaultHits.slice(0, 4),
    preview: inp.slice(0, 160),
  };
}

module.exports = { push, list, clear, classifyTool, VAULT_RE };
