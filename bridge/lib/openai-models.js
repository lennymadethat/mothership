'use strict';
// Codex entitlement/effort discovery is separate from the metered API catalog.
// Sources: https://learn.chatgpt.com/docs/app-server#models and
// https://developers.openai.com/api/docs/models/{model}. Verified 2026-09-15.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnCli, killTree } = require('./spawn-cli');
const home = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
// Verified 2026-09-23 against developers.openai.com/api/docs/models: the GPT-6
// trio is the current API line (Astra flagship, Sol balanced, Luna efficient);
// GPT-5.6 Sol/Terra/Luna and GPT-5.5 are still served and in the Codex account
// catalog. The prior GPT-5.4 generation, plus GPT-5 and GPT-4.1, are off the
// current page and on the deprecation schedule — removed from every picker.
const API_MODELS = [
  ['gpt-6-astra', 'GPT-6 Astra', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium', 1050000],
  ['gpt-6-sol', 'GPT-6 Sol', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium', 1050000],
  ['gpt-6-luna', 'GPT-6 Luna', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium', 1050000],
  ...['sol', 'terra', 'luna'].map(n => [`gpt-5.6-${n}`, `GPT-5.6 ${n[0].toUpperCase() + n.slice(1)}`, ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium', 1050000]),
  ['gpt-5.5', 'GPT-5.5', ['none', 'low', 'medium', 'high', 'xhigh'], 'medium', 1050000],
].map(([id, name, efforts, defaultEffort, contextWindow]) => ({ id, name, efforts, defaultEffort, contextWindow }));
let codex = { models: [], source: 'unavailable', checkedAt: null };
let api = { models: API_MODELS, source: 'official-docs', checkedAt: '2026-09-15' };
let inflight = null, lastAttempt = 0;
function normalizeModels(rows) {
  return rows.filter(m => !m.hidden && m.visibility !== 'hide').map(m => ({
    id: m.model || m.slug || m.id,
    name: m.displayName || m.display_name || m.model || m.slug,
    efforts: (m.supportedReasoningEfforts || m.supported_reasoning_levels || []).map(e => e.reasoningEffort || e.effort),
    defaultEffort: m.defaultReasoningEffort || m.default_reasoning_level || null,
    contextWindow: m.contextWindow || m.context_window || 272000,
    isDefault: !!m.isDefault,
  })).filter(m => m.id && m.efforts.length);
}
function queryModels(command) {
  return new Promise((resolve, reject) => {
    const child = spawnCli(command, ['app-server', '--stdio'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', done = false, rows = [], id = 1;
    const end = (err, value) => { if (done) return; done = true; clearTimeout(timer); child.stdin.end(); killTree(child); err ? reject(err) : resolve(value); };
    const timer = setTimeout(() => end(new Error('Codex model discovery timed out')), 12000);
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    child.stdin.on('error', () => {});
    child.stderr.resume(); // Never log config/MCP/auth diagnostics.
    child.on('error', err => end(err));
    child.on('close', () => { if (!done) end(new Error('Codex model discovery closed')); });
    child.stdout.on('data', chunk => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.id === 0) {
          if (ev.error) return end(new Error('Codex initialization failed'));
          send({ method: 'initialized', params: {} });
          send({ id, method: 'model/list', params: { limit: 100, includeHidden: false } });
        } else if (ev.id === id) {
          if (ev.error) return end(new Error('Codex model/list failed'));
          rows.push(...(ev.result?.data || []));
          if (ev.result?.nextCursor) send({ id: ++id, method: 'model/list', params: { limit: 100, includeHidden: false, cursor: ev.result.nextCursor } });
          else end(null, normalizeModels(rows));
        }
      }
    });
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'mothership-model-catalog', version: '1.0.0' }, capabilities: {} } });
  });
}
async function refresh(command, force = false) {
  if (inflight) return inflight;
  if (!force && Date.now() - lastAttempt < 300000) return;
  lastAttempt = Date.now();
  inflight = (async () => {
    try {
      const cache = JSON.parse(await fs.promises.readFile(path.join(home(), 'models_cache.json'), 'utf8'));
      if (Date.now() - Date.parse(cache.fetched_at) < 24 * 3600000) {
        codex = { models: normalizeModels(cache.models || []), source: 'codex-cache', checkedAt: cache.fetched_at };
      }
    } catch {}
    try {
      const models = await queryModels(command);
      if (models.length) codex = { models, source: 'codex-model/list', checkedAt: new Date().toISOString() };
    } catch { /* Last known account catalog stays labelled with its actual date. */ }
    if (process.env.OPENAI_API_KEY) {
      try {
        const res = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, signal: AbortSignal.timeout(8000) });
        if (res.ok) {
          const ids = new Set((await res.json()).data.map(m => m.id));
          api = { models: API_MODELS.filter(m => ids.has(m.id)), source: 'openai-models+official-docs', checkedAt: new Date().toISOString() };
        }
      } catch {}
    }
  })().finally(() => { inflight = null; });
  return inflight;
}
function catalog(provider) { return provider === 'codex' ? codex : api; }
// The Codex catalog is empty until model/list or the 24 h cache answers. A
// probe that loses a race under load must not make every GPT turn throw
// "model unavailable in current catalog" — fall back to the documented list.
function catalogOrStatic(provider) {
  const c = catalog(provider);
  if (c.models.length) return c;
  return { models: API_MODELS, source: 'static-fallback', checkedAt: api.checkedAt };
}
function selection(provider, model, effort, fallback) {
  const c = catalogOrStatic(provider);
  const id = model || (c.models.find(m => m.id === fallback) || c.models.find(m => m.isDefault) || c.models[0])?.id;
  let m = c.models.find(m => m.id === id);
  // 1.9.122: the ACCOUNT's own list (model/list or its <24 h cache) is the
  // authority for Codex. On 10-28 the ChatGPT plan dropped gpt-6-astra and the
  // shared policy still asked for it, so every Codex turn failed "model is not
  // supported when using Codex with a ChatGPT account". Use the account's
  // default instead, at its own default effort when the asked one doesn't fit.
  let swapped = false;
  if (!m && model && provider === 'codex' && /^codex-/.test(c.source || '')) {
    m = c.models.find(x => x.isDefault) || c.models[0];
    swapped = !!m;
  }
  // A well-formed id the catalog does not list (a brand-new slug, or a stale
  // cache) is handed to the CLI as-is with the requested effort; the CLI is
  // the authority and its own error comes back as a bad-model turn.
  if (!m && model && /^[a-zA-Z0-9._/-]{1,64}$/.test(model)) {
    m = { id: model, name: model, efforts: [], defaultEffort: null, contextWindow: 272000 };
  }
  if (!m) throw new Error(`${provider}: model unavailable in current catalog; refresh the model picker`);
  const level = swapped && effort && m.efforts.length && !m.efforts.includes(effort) ? m.defaultEffort : (effort || m.defaultEffort);
  if (level && m.efforts.length && !m.efforts.includes(level)) throw new Error(`${m.name} does not support ${level} effort`);
  return { model: m.id, effort: level, contextWindow: m.contextWindow, ...(swapped ? { swappedFrom: model } : {}) };
}
// Test seam: replace the live Codex catalog.
function _setCatalog(provider, next) {
  if (provider === 'codex') codex = next; else api = next;
}
module.exports = { API_MODELS, normalizeModels, queryModels, refresh, catalog, selection, home, _setCatalog };
