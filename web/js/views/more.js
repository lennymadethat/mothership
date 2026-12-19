import { nav, esc } from '../app.js';
export function destroy() {}
const TILES = [
  { route: 'talk', label: 'CARL (Operator)', sub: 'Local fleet operator chat · multi-CLI helm failover & receipts' },
  { route: 'operator', label: 'Supervision Board', sub: 'Every local session, honest activity state, approvals & Peek' },
  { route: 'sessions', label: 'Sessions', sub: 'Persistent multi-CLI chat desks bound to your folders' },
  { route: 'triage', label: 'Triage', sub: 'Stuck · waiting on you · working · idle' },
  { route: 'ladder-control', label: 'Ladder Control', sub: 'Configure provider failover order and model rungs' },
  { route: 'schedule', label: 'Scheduled Jobs', sub: 'Local scheduled tasks · last result, next run, Run now' },
  { route: 'fleet', label: 'Fleet', sub: 'Connected machines & Cloudflare Workers' },
  { route: 'machine', label: 'Machine', sub: 'CPU, RAM, disk, processes & double-confirmed power controls' },
  { route: 'files', label: 'Files', sub: 'Browse & download files from connected machines' },
  { route: 'history', label: 'History', sub: 'Native CLI session transcripts & reverse-beam' },
  { route: 'templates', label: 'Templates', sub: 'Saved session personas & folder presets' },
  { route: 'aloud', label: 'Aloud', sub: 'Spoken plain-English summaries & reader' },
  { route: 'usage', label: 'Usage', sub: 'Context window & provider quota gauges' },
  { route: 'settings', label: 'Settings', sub: 'Hub token, bottom bar pins, push notifications & bridge install' },
];
export function render(el) {
  el.innerHTML = '<div class="viewbar"><div class="section-title" style="margin:0">More</div></div>' +
    '<div class="cards" style="display:grid;gap:10px;padding:8px 0 90px">' +
    TILES.map((t) => `<button class="card" data-route="${esc(t.route)}" style="text-align:left;cursor:pointer;padding:14px 16px"><div style="font-weight:700">${esc(t.label)}</div><div class="sub" style="white-space:normal;margin-top:4px">${esc(t.sub)}</div></button>`).join('') +
    '</div>';
  el.querySelectorAll('[data-route]').forEach((b) => { b.onclick = () => nav(b.dataset.route); });
}
