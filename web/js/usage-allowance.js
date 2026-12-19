import { S, esc, req } from './app.js';
import { getProviderLogoSvg } from './provider-marks.js?v=4';

const DEFAULT_ORDER = ['anthropic', 'anthropiccredits', 'codex', 'muse', 'grok', 'antigravity', 'opencode'];
const NAMES = { anthropic: 'Claude', anthropiccredits: 'Claude (API Credits from Sub)', codex: 'Codex', muse: 'Muse', grok: 'Grok', antigravity: 'Antigravity', opencode: 'OpenCode' };
const COLORS = { anthropic: '#d97757', anthropiccredits: '#e59572', codex: '#6598ff', muse: '#b695fa', grok: '#a7a1ee', antigravity: '#4fb8a2', opencode: '#61b9bd' };
const css = `
.ua-panel{margin:0 0 28px;padding:22px 20px 16px;border:1px solid var(--line,#384354);border-radius:var(--radius,8px);background:var(--surface);color:var(--text)}
.ua-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.ua-head h2{margin:4px 0 8px;font-size:23px;letter-spacing:-.03em}.ua-head button{min-height:40px;font:inherit}.ua-intro,.ua-foot{font-size:12px;color:var(--muted);line-height:1.6;margin:4px 0 14px}.ua-chart{display:flex;gap:12px;margin-top:20px}.ua-axis{height:180px;display:flex;flex-direction:column;justify-content:space-between;font-size:10px;color:var(--muted);width:28px;flex-shrink:0}.ua-vendors{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:16px;flex:1;min-width:0}.ua-vendor{min-width:0;text-align:center}.ua-bars{display:flex;justify-content:center;gap:8px;height:180px;background:repeating-linear-gradient(to top,transparent 0,transparent calc(25% - 1px),var(--line,#384354) calc(25% - 1px),var(--line,#384354) 25%)}.ua-bar{width:30px;position:relative;border-radius:5px 5px 0 0;background:color-mix(in srgb,var(--ua-color) 9%,transparent);border:1px solid color-mix(in srgb,var(--ua-color) 30%,transparent);overflow:hidden}.ua-fill{position:absolute;bottom:0;left:0;right:0;background:var(--ua-color);height:var(--ua-height)}.ua-week .ua-fill{opacity:.48}.ua-bar.ua-unknown{background:repeating-linear-gradient(135deg,transparent 0,transparent 5px,color-mix(in srgb,var(--muted) 15%,transparent) 5px,color-mix(in srgb,var(--muted) 15%,transparent) 6px)}.ua-question{position:absolute;top:45%;left:0;right:0;color:var(--muted);font-size:16px}.ua-mark{display:flex;justify-content:center;align-items:center;height:38px;margin-top:8px}.ua-name{font-size:12px;font-weight:650;display:block;overflow-wrap:anywhere}.ua-values{font-size:11px;line-height:1.8;margin:7px 0;color:var(--muted)}.ua-values b{color:var(--text);font-weight:600}.ua-legend{display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-top:16px}.ua-legend i{display:inline-block;width:9px;height:9px;background:var(--primary,#6598ff);margin-right:6px}.ua-legend .ua-week-key{opacity:.48}.ua-notes{margin-top:16px;font-size:12px;color:var(--muted);line-height:1.7}.ua-notes summary{cursor:pointer}.ua-notes p{margin:8px 0}.ua-foot{margin:12px 0 0}
@media(max-width:620px){.ua-panel{padding:16px 9px}.ua-chart{gap:5px}.ua-vendors{gap:5px}.ua-bars{gap:3px}.ua-bar{width:15px}.ua-name{font-size:9px}.ua-values{font-size:9px}.ua-axis{width:24px}.ua-head h2{font-size:20px}.ua-mark svg{width:23px;height:23px}}
`;
const valid = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
const time = n => n && Number.isFinite(new Date(n).getTime()) ? new Date(n).toLocaleString() : 'Not read yet';
export function allowanceMarkup(providers = [], order = DEFAULT_ORDER, now = Date.now()) {
  const ids = [...new Set([...order, ...DEFAULT_ORDER])].filter(p => DEFAULT_ORDER.includes(p));
  const rows = ids.map(id => {
    const p = providers.find(p => p.id === id), u = p?.usage;
    const stamp = u && ('observedAt' in u ? u.observedAt : u.checkedAt);
    const stale = !stamp || now - new Date(stamp).getTime() > 600000;
    const usable = u && !u.error && !stale;
    const left = key => usable && valid(u[key]) ? Math.round((100 - u[key]) * 10) / 10 : null;
    const session = left('pct5h'), weekly = left('pct7d');
    const bar = (value, kind) => `<div class="ua-bar ua-${kind}${value == null ? ' ua-unknown' : ''}" role="img" aria-label="${esc(NAMES[id])} ${kind} allowance: ${value == null ? 'not reported' : value + '% left'}">${value == null ? '<span class="ua-question">?</span>' : `<span class="ua-fill" style="--ua-height:${value}%"></span>`}</div>`;
    const value = n => n == null ? '—' : n + '%';
    const status = !p ? 'Not connected' : p.available === false ? 'Unavailable' : p.killed ? 'Switched off' : 'Connected';
    const detail = u?.error ? u.error : stale ? 'Reading is old or unavailable; refresh after the bridge updates its quota cache.' : 'Latest account reading';
    return { chart: `<div class="ua-vendor" style="--ua-color:${COLORS[id]}"><div class="ua-bars">${bar(session, 'session')}${bar(weekly, 'week')}</div><span class="ua-mark">${getProviderLogoSvg(id, 28)}</span><strong class="ua-name">${NAMES[id]}</strong><div class="ua-values">S <b>${value(session)}</b><br>W <b>${value(weekly)}</b></div></div>`, note: `<p><b>${NAMES[id]}</b> · ${esc(status)}. ${esc(detail)}. Read: ${esc(time(stamp))}.${u?.resetsAt ? ` Reset: ${esc(time(u.resetsAt))}.` : ''}</p>` };
  });
  return `<div class="ua-chart"><div class="ua-axis" aria-hidden="true"><span>100%</span><span>75</span><span>50</span><span>25</span><span>0</span></div><div class="ua-vendors">${rows.map(r => r.chart).join('')}</div></div><div class="ua-legend"><span><i></i>S · Current session</span><span><i class="ua-week-key"></i>W · Weekly</span></div><p class="ua-foot">Allowance left · session means the vendor’s short usage window, usually 5 hours. Shared across your chats. — means not reported, never zero.</p><details class="ua-notes"><summary>Connection, reading times and resets</summary>${rows.map(r => r.note).join('')}</details>`;
}

export function mountAllowance(el) {
  let alive = true, busy = false;
  el.innerHTML = `<style>${css}</style><section class="ua-panel" aria-label="Vendor subscription allowances"><div class="ua-head"><div><span class="us-kicker">SUBSCRIPTION ALLOWANCE</span><h2>Room to keep going</h2></div><button type="button" class="ghost" id="uaRefresh">Refresh</button></div><p class="ua-intro">Current session and weekly allowance left, in your bridge’s vendor order.</p><div id="uaBody" aria-live="polite">${allowanceMarkup()}</div></section>`;
  const body = el.querySelector('#uaBody'), button = el.querySelector('#uaRefresh');
  const load = async () => {
    if (busy || !alive) return;
    if (!S.online) { body.innerHTML = allowanceMarkup() + '<p class="ua-foot">Machine offline. Allowances unavailable.</p>'; return; }
    busy = true; button.disabled = true;
    try {
      const r = await req('providers.list', {}, 30000);
      if (alive) body.innerHTML = allowanceMarkup(r.providers, r.policy?.order);
    } catch (e) {
      if (alive) body.innerHTML = allowanceMarkup() + `<p class="ua-foot">Could not read allowances: ${esc(e.message)}</p>`;
    } finally { busy = false; if (alive) button.disabled = false; }
  };
  button.onclick = load;
  load();
  return () => { alive = false; button.onclick = null; };
}
