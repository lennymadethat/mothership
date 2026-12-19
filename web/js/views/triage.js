// Triage — one screen answering "which of my sessions need me right now?"
// instead of tapping into 30+ cards one at a time. Four buckets, most urgent
// first: stuck (hangFlag from the bridge's own hang watchdog — the ONLY
// place that state is visible outside an open chat), waiting on you (unread
// reply), actively running, everything else idle.
import { S, on, nav, esc, fmtAgo, isUnread, workSessions } from '../app.js';

let unsubs = [];
export function destroy() {
  unsubs.forEach((u) => u());
  unsubs = [];
}

const BUCKETS = [
  { key: 'stuck', label: '🔴 Stuck', hint: 'Bridge hang watchdog flagged these as quiet too long', test: (s) => !!s.hangFlag },
  { key: 'waiting', label: '🟡 Waiting on you', hint: 'New reply, not yet opened', test: (s) => !s.hangFlag && isUnread(s) },
  { key: 'running', label: '🟢 Working', hint: 'A helm is actively running right now', test: (s) => !s.hangFlag && !isUnread(s) && S.busy.has(s.key) },
  { key: 'idle', label: '⚪ Idle', hint: 'Nothing pending', test: () => true },
];

function bucketize(list) {
  const out = { stuck: [], waiting: [], running: [], idle: [] };
  for (const s of list) {
    for (const b of BUCKETS) {
      if (b.test(s)) { out[b.key].push(s); break; }
    }
  }
  for (const k of Object.keys(out)) out[k].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  return out;
}

function rowHtml(s) {
  return `
    <div class="card tap" data-key="${esc(s.key)}" style="margin-bottom:6px;padding:10px 12px">
      <div class="row" style="align-items:center">
        <div class="grow">
          <div>${esc(s.name)}</div>
          <div class="small muted">${esc(s.repo || 'home directory')} · ${fmtAgo(s.lastUsed)}</div>
        </div>
      </div>
    </div>`;
}

export function render(el) {
  const draw = () => {
    const groups = bucketize(workSessions());
    const total = S.sessions?.length || 0;
    el.innerHTML = `
      <div class="viewbar">
        <div class="section-title" style="margin:0">Triage</div>
        <span class="grow"></span>
        <span class="small muted">${total} session${total === 1 ? '' : 's'}</span>
      </div>
      <div style="padding:2px 2px 90px">
        ${BUCKETS.map((b) => {
          const items = groups[b.key];
          if (!items.length) return '';
          return `
            <div class="section-title" style="margin:14px 2px 6px;font-size:13px">${b.label} · ${items.length}</div>
            <div class="small muted" style="margin:0 2px 8px">${esc(b.hint)}</div>
            ${items.map(rowHtml).join('')}`;
        }).join('') || '<div class="empty"><div class="big">🛸</div>No sessions yet.</div>'}
      </div>`;
    el.querySelectorAll('[data-key]').forEach((card) => {
      card.onclick = () => nav(`sessions/${encodeURIComponent(card.dataset.key)}`);
    });
  };
  draw();
  unsubs.push(on('sessions', draw));
  unsubs.push(on('snapshot', draw));
  unsubs.push(on('claude.event', draw));
}
