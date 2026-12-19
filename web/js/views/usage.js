import { S, esc, req } from '../app.js';
import { getProviderLogoSvg } from '../provider-marks.js?v=4';
import { mountAllowance } from '../usage-allowance.js?v=1';
import { PRICES, PRICE_CHECKED, estimateModel } from '../usage-prices.js?v=1';

let stopAllowance = () => {};
export function destroy() { stopAllowance(); }
const ORDER = ['codex', 'anthropic', 'anthropiccredits', 'grok', 'antigravity', 'muse', 'opencode', 'local'];
const META = {
  codex: { name: 'Codex / GPT', plan: 'ChatGPT (prolite) · subscription', color: '#6598ff' },
  anthropic: { name: 'Claude', plan: 'Claude Max · subscription', color: '#d97757' },
  anthropiccredits: { name: 'Claude (API Credits from Sub)', plan: 'Claude $200 Sub API Credits · prepaid', color: '#e59572' },
  grok: { name: 'Grok / xAI', plan: 'X Premium+ · subscription', color: '#a7a1ee' },
  antigravity: { name: 'Antigravity / Gemini', plan: 'Google AI Pro · subscription', color: '#4fb8a2' },
  muse: { name: 'Muse', plan: 'Muse subscription · tier unverified', color: '#4c93df' },
  opencode: { name: 'opencode', plan: 'Free route / plan varies', color: '#61b9bd' },
  local: { name: 'Local', plan: 'On-device · no API charge', color: '#9eacbd' },
  openai: { name: 'OpenAI API', plan: 'Metered API · see Costs', color: '#7fa3b3' },
  gemini: { name: 'Gemini API', plan: 'Metered API · see Costs', color: '#aa88c7' },
  forever: { name: 'Forever', plan: 'Legacy route · rate unverified', color: '#a0aabd' },
};
const metaFor = (p) => META[p] || { name: p, plan: 'Plan unverified', color: '#a0aabd' };
const fmtTok = (n) => n == null ? 'Unknown' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
const usd = (n) => n == null ? 'Unknown' : '$' + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const duration = (ms) => ms ? (ms >= 3600000 ? `${(ms / 3600000).toFixed(1)}h` : `${Math.round(ms / 60000)}m`) : 'Unknown';
const label = (p) => metaFor(p).name;
const safeWidth = (n) => Math.max(0, Math.min(100, n));

function priceSummary(provider, v) {
  let priced = 0, pricedTurns = 0, unknownTurns = 0;
  for (const [model, row] of Object.entries(v.byModel || {})) {
    const amount = estimateModel(model, row, provider);
    if (amount == null) unknownTurns += row.turns || 0;
    else { priced += amount; pricedTurns += row.turns || 0; }
  }
  if (!v.byModel) unknownTurns = v.turns || 0;
  return { amount: pricedTurns ? priced : null, pricedTurns, unknownTurns };
}

function dailyChart(byDay, days, providers) {
  const dates = [];
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const count = Math.min(days, 14);
  for (let i = count - 1; i >= 0; i--) dates.push(new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10));
  const max = Math.max(1, ...dates.map((d) => Object.values(byDay[d] || {}).reduce((sum, v) => sum + (v.tokens || 0), 0)));
  const columns = dates.map((d) => {
    const entries = Object.entries(byDay[d] || {}).filter(([p, v]) => providers.includes(p) && v.tokens);
    const total = entries.reduce((sum, [, v]) => sum + v.tokens, 0);
    const unknown = Object.values(byDay[d] || {}).reduce((sum, v) => sum + (v.unknownTurns || 0), 0);
    const detail = `${d}: ${fmtTok(total)} known tokens${unknown ? `; ${unknown} turns with unknown tokens` : ''}`;
    const segments = entries.map(([p, v]) => `<span class="us-chart-segment" style="height:${safeWidth(v.tokens / max * 100)}%;background:${metaFor(p).color}" title="${esc(label(p))}: ${fmtTok(v.tokens)} tokens"></span>`).join('');
    return `<div class="us-day" role="img" aria-label="${esc(detail)}"><div class="us-column">${segments}${unknown ? '<span class="us-day-unknown" title="Turns with unknown tokens"></span>' : ''}</div><span class="us-day-label">${esc(d.slice(5))}</span></div>`;
  }).join('');
  return `<section class="us-panel us-trend"><div class="us-section-head"><div><span class="us-kicker">PACE</span><h2>Daily usage</h2></div><span class="us-note">Known tokens · last ${count} days</span></div>
    <div class="us-chart" aria-label="Daily token usage by provider">${columns}</div>
    <div class="us-legend">${providers.filter((p) => p !== 'local').map((p) => `<span><i style="background:${metaFor(p).color}"></i>${esc(label(p))}</span>`).join('')}<span><i class="us-unknown-key"></i>Tokens unknown</span></div></section>`;
}

export function render(el) {
  let days = 30;
  el.innerHTML = `<div class="us-page"><div class="us-heading"><div><span class="us-kicker">MOTHERSHIP / ACTIVITY</span><h1>Usage</h1></div>
      <select id="usDays" aria-label="Usage time range"><option value="7">7 days</option><option value="30" selected>30 days</option><option value="90">90 days</option></select></div>
    <div id="usAllowance"></div>
    <p class="us-intro">See how often each model worked, and what the same tokens would cost at public API rates.</p>
    <div id="usBody"><div class="skeleton"></div></div><div style="height:90px"></div></div>`;
  stopAllowance();
  stopAllowance = mountAllowance(el.querySelector('#usAllowance'));
  const body = el.querySelector('#usBody');
  const load = async () => {
    if (!S.online) { body.innerHTML = '<div class="empty">Machine offline</div>'; return; }
    body.innerHTML = '<div class="skeleton"></div>';
    try {
      const r = await req('usage.stats', { days }, 30000);
      const data = r.byProvider || {};
      const providers = [...ORDER, ...Object.keys(data).filter((p) => !ORDER.includes(p) && data[p]?.turns)];
      if (!Object.keys(data).length) { body.innerHTML = '<div class="empty">No turns recorded in this period.</div>'; return; }
      const sums = Object.fromEntries(providers.map((p) => [p, priceSummary(p, data[p] || {})]));
      const knownTotal = providers.reduce((n, p) => n + (sums[p].amount || 0), 0);
      const pricedTurns = providers.reduce((n, p) => n + sums[p].pricedTurns, 0);
      const unknownTurns = providers.reduce((n, p) => n + sums[p].unknownTurns, 0);
      const totalTurns = providers.reduce((n, p) => n + (data[p]?.turns || 0), 0);
      const cards = providers.map((p) => {
        const v = data[p] || { turns: 0, tokens: null, unknownTurns: 0 }, sum = sums[p], meta = metaFor(p);
        const share = sum.amount != null && knownTotal > 0 ? sum.amount / knownTotal * 100 : null;
        const tokens = v.tokens ? fmtTok(v.tokens) : v.unknownTurns || !v.turns ? 'Unknown' : '0';
        const note = !v.turns ? 'No recorded turns yet' : sum.unknownTurns ? `${sum.unknownTurns} turn${sum.unknownTurns === 1 ? '' : 's'} unpriced` : 'All recorded turns priced';
        return `<article class="us-provider us-${ORDER.includes(p) ? p : 'other'}" style="--us-color:${meta.color}">
          <div class="us-provider-top"><span class="us-mark">${getProviderLogoSvg(p, 23)}</span><div class="us-provider-name"><strong>${esc(meta.name)}</strong><small>${esc(meta.plan)}</small></div><span class="us-turns">${v.turns} turns</span></div>
          <div class="us-provider-values"><div><span class="us-field">API-equivalent</span><strong>${sum.amount == null ? 'Unknown' : usd(sum.amount) + (sum.unknownTurns ? '+' : '')}</strong></div>
            <div><span class="us-field">Tokens</span><strong>${tokens}</strong></div></div>
          <div class="us-provider-foot"><span>${esc(note)}${p === 'muse' && v.turns ? ` · ${duration(v.turnMs)} active` : ''}</span><span>${share == null ? 'Share unknown' : share.toFixed(1) + '% of priced'}</span></div>
          <div class="us-share-track" aria-hidden="true"><span style="width:${share == null ? 0 : safeWidth(share)}%"></span></div></article>`;
      }).join('');
      const top = (r.topSessions || []).slice(0, 8).map((t) => `<div class="us-session"><span>${esc(t.name)} <small>${esc(label(t.provider))}</small></span><strong>${t.tokens ? fmtTok(t.tokens) : t.unknownTurns ? 'Unknown' : '0'}</strong></div>`).join('');
      const sources = Object.entries(PRICES).map(([model, rate]) => `<a href="${esc(rate.source)}" target="_blank" rel="noopener">${esc(model)}</a>`).join(' · ');
      body.innerHTML = `<section class="us-hero"><div><span class="us-kicker">API-EQUIVALENT · LAST ${r.days} DAYS</span><div class="us-total">${pricedTurns ? usd(knownTotal) + (unknownTurns ? '+' : '') : 'Unknown'}</div><p>${pricedTurns} priced of ${totalTurns} turns${unknownTurns ? ` · ${unknownTurns} unpriced` : ''}. A comparison value, not your bill.</p></div><a href="#/costs" class="us-costs-link">See actual spending ↗</a></section>
        <div class="us-section-head"><div><span class="us-kicker">THE MIX</span><h2>By provider</h2></div><span class="us-note">Share of priced estimate</span></div>
        <div class="us-grid">${cards}</div>${dailyChart(r.byDay || {}, r.days, providers)}
        <section class="us-panel"><div class="us-section-head"><div><span class="us-kicker">MOST ACTIVE</span><h2>Sessions</h2></div><span class="us-note">Known tokens</span></div><div class="us-sessions">${top}</div></section>
        <details class="us-method"><summary>How the estimate works · prices checked ${PRICE_CHECKED}</summary><p>Each priced model uses published standard text-token API rates for input, cache reads, cache writes and output. Claude cache writes use the public five-minute rate. Long-context, regional, tool and time-varying rates may differ. Some older rows lack a model or cache split; those turns stay unpriced. Muse reports no token counts, so its turns and time appear without a token or dollar guess. Subscriptions are the normal spend; Claude Max extra usage can add charges. <a href="#/costs">Costs</a> tracks actual charges.</p><p>Published prices: ${sources}</p></details>`;
    } catch (e) { body.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };
  el.querySelector('#usDays').onchange = (e) => { days = +e.target.value || 30; load(); };
  load();
}
