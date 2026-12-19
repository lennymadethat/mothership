// chat-recall.js — search this chat's archive, on EVERY chat (2026-11-03; slice 3 of the "same hands everywhere" pass).
// A build session searches every archived part on the machine (recall.search, sessions.js keeps its own sheet);
// CARL goes through the same door with his key; an agent desk searches the last 300 messages of its thread and
// Fieldagent his last 200, on this page, so the sheet says plainly how far back it can look.
import { esc, sheet } from './app.js';

/** "keywords", quoted "exact phrases"; all terms by default, any with `any`. -> the matching rows, newest first. */
export function textSearch(rows, query, any = false, limit = 30) {
  const terms = [...String(query || '').matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] || m[2]).toLowerCase()).filter(Boolean);
  if (!terms.length) return [];
  const hits = [];
  for (const r of rows) {
    const hay = String(r.text || '').toLowerCase();
    const ok = any ? terms.some((t) => hay.includes(t)) : terms.every((t) => hay.includes(t));
    if (ok) hits.push(r);
  }
  return hits.slice(-limit).reverse();
}

/**
 * The sheet. `search(query, any)` resolves to { matches: [{ when, who, text }], total, note? } or throws.
 * `scopeNote` says how far back it looks ("the last 300 messages of this chat").
 */
export function openRecallSheet({ title = 'Search this chat', scopeNote = '', search }) {
  const s = sheet(`
    <h2>🔍 ${esc(title)}</h2>
    ${scopeNote ? `<p class="muted" style="margin:0 0 10px">${esc(scopeNote)}</p>` : ''}
    <div class="row" style="gap:8px">
      <input class="grow" data-rc-q placeholder='keywords, "exact phrase"…' autocomplete="off">
      <button class="btn small" data-rc-go>Search</button>
    </div>
    <label class="row small muted" style="gap:6px;margin-top:8px;align-items:center"><input type="checkbox" data-rc-any style="width:auto"> match ANY term (default: all terms)</label>
    <div data-rc-out style="margin-top:12px;max-height:55vh;overflow:auto"></div>`);
  const q = s.el.querySelector('[data-rc-q]');
  const out = s.el.querySelector('[data-rc-out]');
  const go = async () => {
    const query = q.value.trim(); if (!query) return;
    out.innerHTML = '<div class="skeleton"></div>';
    try {
      const r = await search(query, s.el.querySelector('[data-rc-any]').checked);
      if (!r.matches?.length) { out.innerHTML = `<div class="empty"><div class="big">🕳</div>No match in ${r.total ?? 'the'} messages.<br>Try fewer or simpler terms, or ANY-term.</div>`; return; }
      out.innerHTML = `<div class="small muted" style="margin-bottom:8px">${r.matches.length} hit${r.matches.length > 1 ? 's' : ''}${r.total ? ` in ${r.total} messages` : ''}${r.note ? ` · ${esc(r.note)}` : ''}</div>` +
        r.matches.map((m) => `<div class="card" style="margin-bottom:8px"><div class="small muted" style="margin-bottom:4px">${esc(m.who || '')}${m.when ? ` · ${esc(m.when)}` : ''}</div><div class="small" style="white-space:pre-wrap;word-break:break-word">${esc(String(m.text || '').slice(0, 1200))}</div></div>`).join('');
    } catch (e) { out.innerHTML = `<div class="empty">${esc(e.message || String(e))}</div>`; }
  };
  s.el.querySelector('[data-rc-go]').onclick = go;
  q.onkeydown = (e) => { if (e.key === 'Enter') go(); };
  setTimeout(() => q.focus(), 60);
  return s;
}
