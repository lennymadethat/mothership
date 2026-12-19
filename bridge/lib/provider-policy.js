// CJS twin of fleet/lib/provider-policy.mjs — same JSON file, same rules.
// Bridge is the only writer. Vault fleet + Harry read it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_FAILOVER_ORDER } = require('./failover-order');

const POLICY_PATH = process.env.PROVIDER_POLICY_PATH
  || path.join(os.homedir(), 'Documents', 'mothership-access-hub', 'bridge', 'data', 'provider-policy.json');

// 'local' (Ollama) retired 2026-09-18 — uninstalled from Workstation. Groq and
// OpenRouter retired the same day — nothing holds keys for them. The paid pair
// (openai, gemini) now buys through the llm-gate, never a key on this machine.
// C2 (slice 9): was its own fifth hand-typed copy of the failover chain
// (drifted from bridge.js's FAILOVER_ORDER before — docs/loop-facts.md) —
// now derived from the one shared default, with 'anthropic' prepended since
// this list (unlike the auto-failover chain) is the UI's full provider order.
const SUB_ORDER = ['anthropic', ...DEFAULT_FAILOVER_ORDER];
const PAID_ORDER = ['openai', 'gemini'];
const ALL_ORDER = [...SUB_ORDER, ...PAID_ORDER];

const DEFAULT_POLICY = {
  version: 1,
  extraUsage: false,
  killed: {},
  models: {},
  efforts: {},
  order: ALL_ORDER.slice(),
};

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
    let order = Array.isArray(raw?.order) && (raw.order.length || raw.sharedRevision) ? raw.order.slice() : ALL_ORDER.slice();
    // Drop retired providers a saved order still names (local, groq, openrouter).
    order = order.filter((id) => ALL_ORDER.includes(id) || id === 'anthropiccredits');
    for (const id of raw.sharedRevision ? [] : ALL_ORDER) {
      if (!order.includes(id)) {
        const idx = ALL_ORDER.indexOf(id);
        const prev = idx > 0 ? ALL_ORDER[idx - 1] : null;
        const prevIdx = prev ? order.indexOf(prev) : -1;
        if (prevIdx !== -1) {
          order.splice(prevIdx + 1, 0, id);
        } else {
          order.push(id);
        }
      }
    }
    return {
      ...DEFAULT_POLICY,
      ...raw,
      killed: raw && typeof raw.killed === 'object' && raw.killed ? raw.killed : {},
      models: raw && typeof raw.models === 'object' && raw.models ? raw.models : {},
      efforts: raw && typeof raw.efforts === 'object' && raw.efforts ? raw.efforts : {},
      order,
      extraUsage: !!raw?.extraUsage,
    };
  } catch {
    return { ...DEFAULT_POLICY, killed: {}, models: {}, order: ALL_ORDER.slice() };
  }
}

function save(pol) {
  const current=load();
  if(current.sharedRevision){pol={...pol,extraUsage:false,order:current.order,models:current.models,efforts:current.efforts};}
  const next = {
    version: 1,
    extraUsage: !!pol.extraUsage,
    killed: pol.killed && typeof pol.killed === 'object' ? pol.killed : {},
    models: pol.models && typeof pol.models === 'object' ? pol.models : {},
    efforts: pol.efforts && typeof pol.efforts === 'object' ? pol.efforts : {},
    order: Array.isArray(pol.order) && (pol.order.length || current.sharedRevision) ? pol.order : ALL_ORDER.slice(),
    updatedAt: Date.now(),
    ...(current.sharedRevision?{sharedRevision:current.sharedRevision,sharedCheckedAt:current.sharedCheckedAt}:{}),
  };
  fs.mkdirSync(path.dirname(POLICY_PATH), { recursive: true });
  const tmp = POLICY_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, POLICY_PATH);
  return next;
}

// A rung NAMED gemini-flash must actually run Flash. The shared plan once
// bound the gemini-flash rung to an Argon model (naming drift between the
// hub plan and the agy lane); rewrite that one rung's model to the Flash
// display name (the model-catalog antigravity default). An Argon-NAMED
// rung keeps its Argon model untouched. Pure: returns the SAME plan object
// when nothing needs correcting, a corrected copy when it does.
const FLASH_MODEL = 'Gemini 3.8 Flash (High)';
function correctFlashRung(plan) {
  if (!plan || !Array.isArray(plan.rungs)) return plan;
  let changed = false;
  const rungs = plan.rungs.map((r) => {
    if (r && r.id === 'gemini-flash' && typeof r.model === 'string' && /argon/i.test(r.model)) {
      changed = true;
      return { ...r, model: FLASH_MODEL };
    }
    return r;
  });
  return changed ? { ...plan, rungs } : plan;
}

function syncShared(plan){
  const prior=load(),rungs=plan.rungs;
  const next={...prior,extraUsage:false,order:[...new Set(rungs.map(r=>r.provider))],models:Object.fromEntries([...rungs].reverse().map(r=>[r.provider,r.model])),efforts:Object.fromEntries([...rungs].reverse().map(r=>[r.provider,r.effort||null])),sharedRevision:plan.revision,sharedCheckedAt:plan.policyCheckedAt,updatedAt:Date.now()};
  fs.mkdirSync(path.dirname(POLICY_PATH),{recursive:true});const temp=POLICY_PATH+'.shared.tmp';fs.writeFileSync(temp,JSON.stringify(next,null,2));fs.renameSync(temp,POLICY_PATH);return next;
}

function isKilled(id, pol = load()) {
  return !!pol.killed[id];
}

function cascade(pol = load()) {
  const order = (Array.isArray(pol.order) && (pol.order.length || pol.sharedRevision)) ? pol.order : ALL_ORDER;
  return order.filter((id) => {
    if (!id || pol.killed[id]) return false;
    if (PAID_ORDER.includes(id) && !pol.extraUsage) return false;
    return true;
  });
}

function nextLive(fromId, pol = load()) {
  const live = cascade(pol).filter((id) => id !== fromId);
  return live[0] || null;
}

module.exports = {
  POLICY_PATH, SUB_ORDER, PAID_ORDER, ALL_ORDER, DEFAULT_POLICY,
  load, save, syncShared, correctFlashRung, isKilled, cascade, nextLive,
};
