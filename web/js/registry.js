// registry.js — the one place the UI learns which models exist (Agent Core slice 27, check R2).
// agent-core:registry-generated
//
// Every model dropdown the phone and desk render goes through here, so a model name is never typed into a
// page again: the list, its order and its labels come from core-data.js, which scripts/sync-ui-data.mjs
// (agent-tools) generates from the Agent Core registry. The bridge still serves what each CLI can run
// right now; this module keeps only what the registry lists as a current model, in registry order, and
// hides legacy, hidden, banned and unknown ids. `npm`-free and DOM-free on purpose: it runs in node tests.
import { REGISTRY } from './core-data.js';

// Mothership provider id -> registry cli. Metered lanes (openai, gemini) have no registry cli and pass through.
export const PROVIDER_CLI = Object.freeze({
  anthropic: 'claude', anthropiccredits: 'claude', codex: 'codex', muse: 'muse', grok: 'grok', antigravity: 'agy', opencode: 'opencode',
});

const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const entries = REGISTRY;

/** Models a person may pick for one cli: kind model, status current, registry order. */
export function registryModels(cli) {
  return entries.filter((m) => m.cli === cli && m.kind === 'model' && m.status === 'current');
}

/** Index in the registry of an id, a dated alias, a floating alias or a display name; -1 when unknown. */
export function registryRank(idOrName) {
  const k = norm(idOrName);
  if (!k) return -1;
  return entries.findIndex((m) => norm(m.id) === k || norm(m.name) === k || (m.aliases || []).some((a) => norm(a) === k));
}

export const isRegistered = (idOrName) => registryRank(idOrName) >= 0;

/** A floating alias (sonnet, opus, haiku) or a dated id resolves to the registry id it runs as; others pass through. */
export function canonModelId(id) {
  if (!id) return id || '';
  const i = registryRank(String(id).replace(/\[1m\]$/, ''));
  if (i < 0) return id;
  const m = entries[i];
  return m.kind === 'alias' && m.alias_of ? m.alias_of : m.id;
}

/** Display name for any id the registry knows, else the id itself. */
export function modelLabel(id) {
  const i = registryRank(id);
  return i >= 0 ? entries[i].name : String(id == null ? '' : id);
}

/** Fold the bridge's list for one provider into the registry's: same ids, registry order, registry names. */
export function reconcileModels(providerId, live) {
  const cli = PROVIDER_CLI[providerId];
  if (!cli) return live;
  const served = Array.isArray(live) ? live : [];
  return registryModels(cli).map((m) => {
    const hit = served.find((x) => x && (norm(x.id) === norm(m.id) || norm(x.name) === norm(m.name) || (m.aliases || []).some((a) => norm(a) === norm(x.id))));
    return { ...(hit || {}), id: m.id, name: m.name, ...(hit && hit.efforts ? {} : m.efforts ? { efforts: m.efforts } : {}) };
  });
}

/** providers.list rows with their model menus replaced by the registry's; a default the registry does not list is cleared. */
export function reconcileProviders(list) {
  return (Array.isArray(list) ? list : []).map((p) => {
    if (!p || !PROVIDER_CLI[p.id]) return p;
    const models = reconcileModels(p.id, p.models);
    const def = models.some((m) => m.id === p.defaultModel) ? p.defaultModel : (registryModels(PROVIDER_CLI[p.id]).find((m) => m.default === true) || {}).id || null;
    return { ...p, models, defaultModel: def };
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** <option> markup for one cli, registry order; `blank` adds a first option with value "". */
export function modelOptionsHtml(cli, selected = '', blank = '') {
  const rows = registryModels(cli).map((m) => `<option value="${esc(m.id)}"${m.id === selected ? ' selected' : ''}>${esc(m.name)}</option>`);
  return (blank ? [`<option value="">${esc(blank)}</option>`] : []).concat(rows).join('');
}
