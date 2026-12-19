// chat-rich.js — rich replies on EVERY chat (2026-11-03). Lenny: "they must be able to generate and display images and
// charts and tables and things directly in the chat".
//
// One pass over a rendered thread, called after each paint (next to liftPlainEnglish): it turns what an agent wrote
// into things on the page, the same way on a build session, CARL, every agent desk and Fieldagent:
//   - pictures, video, audio and files the reply links to (Markdown link/image, bare https link with a media
//     extension, or an absolute path on the machine) become the same cards a build session shows (chat-media.js);
//     local paths go through the hub's range-capable machine file route, so a video seeks and a picture zooms;
//   - a ```chart fence (JSON) becomes a real chart: Apache ECharts, vendored, loaded only when a chart shows up;
//     the short spec below or a raw ECharts option under "echarts";
//   - Markdown tables get table styling (marked already parses them; nothing styled them);
//   - a ```csv fence becomes a table too.
// Nothing here calls a model or spends: the agent makes the picture/clip with its own tools (make_media, agy-image)
// and links it; this file only shows it. What an agent must write to get a card is in docs/chat-rich.md.
import { mediaHtml, installMediaHandlers } from './chat-media.js';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const KINDS = { png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image', mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', mp3: 'audio', wav: 'audio', m4a: 'audio', ogg: 'audio', flac: 'audio', pdf: 'file', glb: 'file', zip: 'file', csv: 'file', xlsx: 'file', docx: 'file', pptx: 'file', json: 'file', txt: 'file', md: 'file' };
const EXT_RE = Object.keys(KINDS).join('|');
const kindOf = (p) => KINDS[(String(p).split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase()] || null;
const baseName = (p) => String(p).split(/[?#]/)[0].split(/[\\/]/).pop();

/* ── 1. what a reply links to ── */
// Markdown links/images first (inside <…> too), then bare https links and bare absolute paths with a media extension.
// Code fences and inline code are skipped: an example is not an output.
const MD_LINK = /!?\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\n]|\([^()\n]*\))+))\s*\)/g;
const BARE_URL = new RegExp(`(?<![\\w"'(<\\]])https://[^\\s"'<>)\\]]+?\\.(?:${EXT_RE})(?:\\?[^\\s"'<>)\\]]*)?(?=[\\s"'<>)\\].,;:!?]|$)`, 'gi');
const BARE_PATH = new RegExp(`(?<![\\w"'(<\\]/])(?:[A-Za-z]:[\\\\/](?:[^\\\\/\\n"'<>|*?]+[\\\\/])*[^\\\\/\\n"'<>|*?]+?\\.(?:${EXT_RE}))(?=[\\s"'<>)\\].,;:!?]|$)`, 'gi');
export function findMedia(text, machine = 'workstation') {
  const plain = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const seen = new Set();
  const out = [];
  const add = (target, label) => {
    const t = String(target || '').trim().replace(/\s+"[^"]*"$/, '');
    if (!t || t.length > 2048 || seen.has(t)) return;
    const kind = kindOf(t); if (!kind) return;
    seen.add(t);
    const name = baseName(t);
    if (/^https:\/\//i.test(t)) {
      try { const u = new URL(t); if (u.username || u.password || /^(localhost|127\.|10\.|192\.168\.|\[)/i.test(u.hostname)) return; } catch { return; }
      out.push({ id: `u${out.length}`, kind, url: t, title: label || name, name });
    } else if (/^[A-Za-z]:[\\/]/.test(t)) {
      if (/vault-secrets|\.env|\.ssh|credentials/i.test(t)) return;
      out.push({ id: `p${out.length}`, kind, storage: 'local', machine, path: t, title: label || name, name });
    }
  };
  let m;
  while ((m = MD_LINK.exec(plain))) add(m[2] || m[3], m[1]);
  while ((m = BARE_URL.exec(plain))) add(m[0], '');
  while ((m = BARE_PATH.exec(plain))) add(m[0], '');
  return out.slice(0, 12);
}
/** The media cards for a reply's text, as HTML (empty when it links nothing). Put them above or below the words. */
export const richMediaHtml = (text, machine) => mediaHtml(findMedia(text, machine));

/* ── 2. charts ── */
let echartsLoad = null;
function loadECharts() {
  if (window.echarts) return Promise.resolve(window.echarts);
  if (echartsLoad) return echartsLoad;
  echartsLoad = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/echarts/echarts.min.js'; s.async = true;
    s.onload = () => resolve(window.echarts); s.onerror = () => { echartsLoad = null; reject(new Error('the chart library did not load')); };
    document.head.appendChild(s);
  });
  return echartsLoad;
}
const PALETTE = ['#5FB089', '#7c8cff', '#ffb454', '#ff6b8b', '#4fc3f7', '#b388ff', '#9ccc65', '#ff8a65'];
const theme = () => {
  const cs = getComputedStyle(document.documentElement);
  const v = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
  return { text: v('--cl-text', '#e8e6df'), muted: v('--cl-muted', '#9a9a92'), line: v('--cl-line', 'rgba(128,128,128,.25)') };
};
/**
 * The short spec an agent writes (any field optional except series):
 *   { "type": "bar"|"line"|"area"|"pie"|"scatter"|"donut", "title": "…", "labels": ["Jan","Feb"],
 *     "series": [{ "name": "Sales", "data": [1,2] }], "unit": "$", "stacked": true, "horizontal": true }
 * or a raw ECharts option: { "echarts": { … } }. Returns the ECharts option.
 */
// A reply can quote outside text (an email, a web page), so a raw option is never trusted as-is: every key that
// could put HTML on the page (tooltip/axis formatters, rich text, graphic elements, the toolbox's data view,
// extra CSS) or load a remote image (image:// symbols, image backgrounds) is dropped, functions never survive
// JSON anyway, and every tooltip is drawn on the canvas (renderMode richText), never as HTML.
// Keys are judged by pattern, not by a list of names (a list misses sublink, subtarget, …): anything that
// smells like a link, URL, formatter, rich text, graphic, image, CSS/class, DOM append or the toolbox is dropped.
// Strings are judged after control characters and whitespace are stripped (so "java	script:" is still a scheme),
// and ANY string with a URL scheme is dropped: a chart option has no honest need for one.
const UNSAFE_KEY = /link|target|url|href|src|formatter|rich|graphic|image|css|class|append|toolbox|dataview|enterable|triggerevent|background/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
function scrub(v, depth = 0) {
  if (depth > 12) return undefined;
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1)).filter((x) => x !== undefined);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) {
      if (UNSAFE_KEY.test(k) || typeof x === 'function') continue;
      const y = scrub(x, depth + 1);
      if (y !== undefined) o[k] = y;
    }
    return o;
  }
  if (typeof v === 'string') {
    const flat = v.replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '');
    if (SCHEME.test(flat) || /<|&#|&lt/i.test(flat)) return undefined;
    return v.slice(0, 200);
  }
  return v;
}
const canvasTooltips = (o) => {
  const t = Array.isArray(o.tooltip) ? o.tooltip : [o.tooltip || {}];
  o.tooltip = t.map((x) => ({ ...(x || {}), renderMode: 'richText' }));
  if (o.tooltip.length === 1) o.tooltip = o.tooltip[0];
  return o;
};
export function chartOption(spec) {
  if (spec && typeof spec === 'object' && spec.echarts && typeof spec.echarts === 'object') return canvasTooltips({ ...scrub(spec.echarts), backgroundColor: 'transparent' });
  const t = theme();
  const type = String(spec.type || 'bar').toLowerCase();
  const series = Array.isArray(spec.series) ? spec.series : Array.isArray(spec.data) ? [{ name: spec.name || '', data: spec.data }] : [];
  const str = (v) => String(v ?? '').slice(0, 80);
  const labels = Array.isArray(spec.labels) ? spec.labels.slice(0, 200).map(str) : Array.isArray(spec.categories) ? spec.categories.slice(0, 200).map(str) : null;
  const unit = spec.unit ? String(spec.unit) : '';
  const fmt = (v) => (unit === '$' ? `$${Number(v).toLocaleString()}` : unit === '%' ? `${v}%` : `${Number(v).toLocaleString()}${unit ? ` ${unit}` : ''}`);
  const base = {
    color: PALETTE, backgroundColor: 'transparent', animationDuration: 500,
    textStyle: { color: t.text, fontFamily: 'inherit' },
    title: spec.title ? { text: str(spec.title), left: 'left', textStyle: { color: t.text, fontSize: 14, fontWeight: 600 } } : undefined,
    tooltip: { trigger: type === 'pie' || type === 'donut' || type === 'scatter' ? 'item' : 'axis', valueFormatter: fmt, renderMode: 'richText', backgroundColor: 'rgba(20,20,20,.92)', borderWidth: 0, textStyle: { color: '#fff' } },
    legend: series.length > 1 || type === 'pie' || type === 'donut' ? { bottom: 0, textStyle: { color: t.muted }, icon: 'circle' } : undefined,
    grid: { left: 8, right: 12, top: spec.title ? 44 : 16, bottom: series.length > 1 ? 36 : 28, containLabel: true },
  };
  if (type === 'pie' || type === 'donut') {
    const s = series[0] || { data: [] };
    const data = (s.data || []).slice(0, 200).map((v, i) => (v && typeof v === 'object' ? { name: str(v.name), value: Number(v.value) } : { name: labels ? labels[i] : String(i + 1), value: Number(v) }));
    return { ...base, grid: undefined, series: [{ type: 'pie', radius: type === 'donut' ? ['45%', '72%'] : '72%', center: ['50%', '48%'], data, label: { color: t.text, formatter: '{b}\n{d}%' }, itemStyle: { borderColor: 'transparent', borderWidth: 2 } }] };
  }
  if (type === 'scatter') {
    return { ...base, xAxis: { type: 'value', axisLine: { lineStyle: { color: t.line } }, axisLabel: { color: t.muted }, splitLine: { lineStyle: { color: t.line } } }, yAxis: { type: 'value', axisLine: { lineStyle: { color: t.line } }, axisLabel: { color: t.muted, formatter: fmt }, splitLine: { lineStyle: { color: t.line } } },
      series: series.map((s) => ({ type: 'scatter', name: str(s.name), data: (s.data || []).slice(0, 5000), symbolSize: 9 })) };
  }
  const cat = { type: 'category', data: labels || (series[0]?.data || []).map((_, i) => String(i + 1)), axisLine: { lineStyle: { color: t.line } }, axisTick: { show: false }, axisLabel: { color: t.muted } };
  const val = { type: 'value', axisLine: { show: false }, axisLabel: { color: t.muted, formatter: fmt }, splitLine: { lineStyle: { color: t.line } } };
  const horizontal = !!spec.horizontal;
  return {
    ...base,
    xAxis: horizontal ? val : cat, yAxis: horizontal ? cat : val,
    series: series.map((s, i) => ({
      type: type === 'area' || type === 'line' ? 'line' : 'bar', name: str(s.name), data: (s.data || []).slice(0, 5000),
      smooth: type === 'line' || type === 'area', showSymbol: false,
      areaStyle: type === 'area' ? { opacity: .18 } : undefined,
      stack: spec.stacked ? 'all' : undefined,
      barMaxWidth: 36, itemStyle: { borderRadius: type === 'bar' ? (horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0]) : 0 },
      label: s.labels ? { show: true, position: horizontal ? 'right' : 'top', color: t.muted, formatter: (p) => fmt(p.value) } : undefined,
      color: typeof s.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(s.color) ? s.color : PALETTE[i % PALETTE.length],
    })),
  };
}
async function mountChart(host, spec) {
  const echarts = await loadECharts();
  const chart = echarts.init(host, null, { renderer: 'canvas' });
  chart.setOption(chartOption(spec));
  host._msChart = chart;
  if (!host._msRo && window.ResizeObserver) { host._msRo = new ResizeObserver(() => chart.resize()); host._msRo.observe(host); }
}

/* ── 3. tables from a csv fence ── */
function csvTable(text) {
  const rows = String(text || '').trim().split(/\r?\n/).map((l) => l.split(',').map((c) => c.trim().replace(/^"(.*)"$/, '$1')));
  if (!rows.length || rows.length > 400) return '';
  const [head, ...body] = rows;
  return `<div class="rich-table"><table><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

/* ── 4. the pass ── */
/**
 * Call after a thread is (re)painted. `bubbleSel` names the reply bubbles whose text may link media (the cards
 * are added once, under the words). Idempotent: a bubble or fence already handled is left alone.
 */
export function enrich(scope, { bubbleSel = '', machine } = {}) {
  if (!scope) return;
  injectCss();
  installMediaHandlers();
  // chart fences
  scope.querySelectorAll('pre > code.language-chart, pre > code.language-echarts').forEach((code) => {
    const pre = code.parentElement; if (!pre || pre.dataset.rich) return;
    pre.dataset.rich = '1';
    let spec = null;
    try { spec = JSON.parse(code.textContent); } catch { /* not JSON: the fence stays as code */ }
    if (!spec || typeof spec !== 'object') { pre.dataset.rich = 'bad'; return; }
    const host = document.createElement('div'); host.className = 'rich-chart'; host.setAttribute('role', 'img'); host.setAttribute('aria-label', spec.title ? `Chart: ${spec.title}` : 'Chart');
    pre.replaceWith(host);
    mountChart(host, spec).catch((e) => { host.className = 'rich-chart rich-bad'; host.textContent = `Chart not shown: ${e.message}`; });
  });
  // csv fences
  scope.querySelectorAll('pre > code.language-csv').forEach((code) => {
    const pre = code.parentElement; if (!pre || pre.dataset.rich) return;
    pre.dataset.rich = '1';
    const html = csvTable(code.textContent);
    if (!html) return;
    const t = document.createElement('template'); t.innerHTML = html;
    pre.replaceWith(t.content.firstElementChild);
  });
  // markdown tables: a scrolling wrapper so a wide table never breaks the bubble on a phone
  scope.querySelectorAll('table').forEach((tb) => {
    if (tb.closest('.rich-table') || tb.closest('.chat-media')) return;
    const w = document.createElement('div'); w.className = 'rich-table'; tb.replaceWith(w); w.appendChild(tb);
  });
  // media the words link to
  if (bubbleSel) {
    scope.querySelectorAll(bubbleSel).forEach((bub) => {
      if (bub.dataset.richMedia) return;
      bub.dataset.richMedia = '1';
      if (bub.querySelector('.chat-media')) return; // the Hub lane already attached its own cards
      // What the words link to lives in the DOM once Markdown has rendered: an image's path is its src, a link's
      // its href, and a bare path is still text. Gather all three, as Markdown, and read them like a reply.
      // Markdown percent-encodes a Windows path in src/href (C:%5CUsers…): read it back before matching.
      const dec = (v) => { try { return decodeURIComponent(String(v || '')); } catch { return String(v || ''); } };
      const links = [...bub.querySelectorAll('a[href]')].filter((a) => !a.closest('.chat-media, .rich-table, pre')).map((a) => `[${a.textContent.trim()}](<${dec(a.getAttribute('href'))}>)`);
      const imgs = [...bub.querySelectorAll('img[src]')].filter((i) => !i.closest('.chat-media'));
      const source = `${bub.textContent}\n${links.join('\n')}\n${imgs.map((i) => `![${i.getAttribute('alt') || ''}](<${dec(i.getAttribute('src'))}>)`).join('\n')}`;
      const found = findMedia(source, machine);
      const html = mediaHtml(found);
      if (!html) return;
      // The Markdown <img> (a bare path the browser cannot load) gives way to its card; a text link stays copyable.
      const carded = new Set(found.map((a) => a.path || a.url));
      imgs.forEach((i) => { if (carded.has(dec(i.getAttribute('src')))) (i.closest('p')?.childNodes.length === 1 ? i.closest('p') : i).remove(); });
      const t = document.createElement('template'); t.innerHTML = html;
      const node = t.content.firstElementChild;
      const anchor = bub.querySelector('.mu-sum, .ck-pe, .ad-meta, .mu-meta');
      if (anchor) bub.insertBefore(node, anchor); else bub.appendChild(node);
    });
  }
}

const CSS = `
.rich-chart { width: 100%; height: clamp(200px, 42vw, 320px); margin: 8px 0; }
.rich-chart.rich-bad { height: auto; color: var(--cl-muted); font: 13px/1.4 var(--cl-sans); }
.rich-table { max-width: 100%; overflow-x: auto; margin: 8px 0; -webkit-overflow-scrolling: touch; }
.rich-table table { border-collapse: collapse; font: 14px/1.4 var(--cl-sans); min-width: 100%; }
.rich-table th, .rich-table td { padding: 6px 10px; border-bottom: 1px solid var(--cl-line, rgba(128,128,128,.25)); text-align: left; white-space: nowrap; vertical-align: top; }
.rich-table th { font-weight: 600; color: var(--cl-muted); font-size: 12px; letter-spacing: .02em; text-transform: uppercase; }
.rich-table tr:last-child td { border-bottom: 0; }
.rich-table td:is([data-num], .num) { text-align: right; font-variant-numeric: tabular-nums; }
`;
function injectCss() {
  if (document.getElementById('chat-rich-css')) return;
  const s = document.createElement('style'); s.id = 'chat-rich-css'; s.textContent = CSS; document.head.appendChild(s);
  if (!document.getElementById('chat-media-css')) {
    const l = document.createElement('link'); l.id = 'chat-media-css'; l.rel = 'stylesheet'; l.href = '/css/chat-media.css?v=3'; document.head.append(l);
  }
}
