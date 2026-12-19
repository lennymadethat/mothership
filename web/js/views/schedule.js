// #/schedule — every agent's scheduled jobs on one page, failures first (2026-11-02).
//
// Why it exists: Analyst's nightly research task (HallOfFame-JC-Daily) returned exit 1 every night from 10-24 to
// 11-02 and nobody saw. Each agent desk has a Schedule tab (agent-panels.js); this page rolls them all up, plus the
// Workstation tasks no agent owns ("No agent"). The list comes from GET /api/schedule: what the agent host on Workstation last
// reported (once a minute). Run now works here for jobs an agent owns (the same two-tap button as its desk tab); a
// job with no owner has no Run now, because Run now is only ever allowed for a job an agent's definition lists.
//   #/schedule            everything
//   #/schedule/problems   only what needs attention (failed, stopped, missing, skipped)
import { api, esc } from '../app.js';
import { rosterFor, jobHtml, wireRun, ageText, BAD_VERDICTS, injectPanelCss } from '../agent-panels.js?v=4';

const CSS = `
.sj-wrap { text-align: left; padding: 14px 16px 96px; width: 100%; box-sizing: border-box; }
.sj-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 16px; margin: 0 0 6px; }
.sj-head h2 { margin: 0; font-size: 20px; }
.sj-sum { font-size: 13px; opacity: .85; }
.sj-sum b[data-bad] { color: #ff9a9d; }
.sj-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 8px 0 12px; }
.sj-chip { min-height: 36px; padding: 0 12px; border-radius: 999px; border: 1px solid rgba(128,128,128,.5); background: transparent; color: inherit; font: 600 13px/1 inherit; cursor: pointer; }
.sj-chip[aria-pressed=true] { background: #3d7eff; border-color: #3d7eff; color: #fff; }
.sj-sel { width: auto; max-width: 100%; flex: 0 1 auto; min-height: 36px; padding: 0 10px; border-radius: 10px; border: 1px solid rgba(128,128,128,.5); background: transparent; color: inherit; font: inherit; }
.sj-sel option { color: #000; }
.sj-grid { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; grid-template-columns: 1fr; }
@media (min-width: 900px) { .sj-grid { grid-template-columns: repeat(auto-fill, minmax(380px, 1fr)); } }
.sj-sec { margin: 18px 0 8px; font-size: 14px; opacity: .85; }
`;
function injectCss() {
  injectPanelCss();
  if (document.getElementById('sj-css')) return;
  const s = document.createElement('style'); s.id = 'sj-css'; s.textContent = CSS; document.head.appendChild(s);
}

let generation = 0; let timer = null;
export function destroy() { generation++; clearInterval(timer); timer = null; }

export function render(el, parts = []) {
  destroy();
  const gen = generation;
  injectCss();
  let data = null; let err = ''; let note = ''; let noteKind = ''; let fast = 0;
  let onlyProblems = parts[0] === 'problems'; let agent = '';
  const alive = () => gen === generation && el.isConnected;
  const agentLabel = (j) => {
    if (!j.agent) return 'No agent';
    const r = rosterFor(j.agent);
    return r && r.route ? `<a href="#/${esc(r.route)}">${esc(j.agent_name || r.name)}</a>` : esc(j.agent_name || j.agent);
  };
  const paint = () => {
    if (!alive()) return;
    const jobs = data ? data.jobs : [];
    const count = (vs) => jobs.filter((j) => vs.includes(j.verdict)).length;
    const bad = count(BAD_VERDICTS); const skipped = count(['skipped']); const ok = count(['ok']); const running = count(['running']);
    const agents = [...new Map(jobs.map((j) => [j.agent || '', j.agent ? (j.agent_name || j.agent) : 'No agent'])).entries()].sort((a, b) => (a[0] ? 0 : 1) - (b[0] ? 0 : 1) || a[1].localeCompare(b[1]));
    const shown = jobs.filter((j) => (!onlyProblems || [...BAD_VERDICTS, 'skipped'].includes(j.verdict)) && (!agent || (j.agent || '') === (agent === '-' ? '' : agent)));
    const body = err ? `<p class="ap-note" data-k="bad">The jobs list is not available (${esc(err)}).</p>`
      : !data ? '<p class="ap-note">Reading every agent\'s jobs from Workstation…</p>'
        : !shown.length ? `<div class="ap-empty">${onlyProblems ? 'Nothing needs attention right now.' : 'No jobs match.'}</div>`
          : `<ul class="sj-grid">${shown.map((j) => jobHtml(j, { canRun: !!j.agent, agentHtml: agentLabel(j) }).replace('<li class="ap-job"', `<li class="ap-job" data-owner="${esc(j.agent || '')}"`)).join('')}</ul>`;
    el.innerHTML = `<div class="sj-wrap" data-view="schedule">
      <div class="sj-head"><h2>Scheduled jobs</h2>
        <span class="sj-sum" role="status">${data ? `${jobs.length} jobs on Workstation · <b ${bad ? 'data-bad' : ''}>${bad} need${bad === 1 ? 's' : ''} attention</b>${skipped ? ` · ${skipped} skipped` : ''} · ${running} running · ${ok} worked` : ''}</span></div>
      <p class="ap-note" ${data && data.stale ? 'data-k="bad"' : ''}>${data ? esc(ageText(data)) : ''} Failures come first. Each agent's own jobs are also on the Schedule tab of its desk.</p>
      ${note ? `<p class="ap-note" role="status" ${noteKind ? `data-k="${noteKind}"` : ''}>${esc(note)}</p>` : ''}
      <div class="sj-tools">
        <button type="button" class="sj-chip" data-f="all" aria-pressed="${!onlyProblems}">All</button>
        <button type="button" class="sj-chip" data-f="problems" aria-pressed="${onlyProblems}">Needs attention</button>
        <select class="sj-sel" data-agent aria-label="Show one agent"><option value="">Every agent</option>${agents.map(([id, name]) => `<option value="${esc(id || '-')}" ${agent === (id || '-') ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>
      </div>
      ${body}</div>`;
    el.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { onlyProblems = b.dataset.f === 'problems'; history.replaceState(null, '', onlyProblems ? '#/schedule/problems' : '#/schedule'); paint(); }; });
    el.querySelector('[data-agent]').onchange = (e) => { agent = e.target.value; paint(); };
    wireRun(el, (b) => b.closest('[data-owner]').dataset.owner, (t, k) => { note = t; noteKind = k; paint(); }, () => { fast = 12; load(); });
  };
  const load = () => api('/api/schedule').then((j) => {
    if (!alive()) return;
    if (!j || j.ok !== true || !Array.isArray(j.jobs)) throw new Error((j && j.error) || 'no answer');
    data = j; err = ''; paint();
  }).catch((e) => { if (!alive()) return; err = e.message || 'no answer'; paint(); });
  paint(); load();
  let tick = 0;
  timer = setInterval(() => { if (!alive()) { destroy(); return; } tick++; if (fast > 0) { fast--; load(); } else if (tick % 6 === 0) load(); }, 5000);
}
