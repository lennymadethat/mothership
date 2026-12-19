'use strict';
// Agent Core slice 48 (CR1): every gateway card raised inside an agent's own session on this machine reaches
// Lenny's strip, and the agent's own chat hears about it.
//
// Live check 8 found Chief's shell card (card_09a9f603...) only in ~/.agent-core/gateway/cards/: the gateway hook on an
// agent's own tools makes cards, but nothing carried them to the Mothership (only the Agent Hub's hands-door cards
// were relayed, by the hub itself). This module is that road. It watches the gateway's cards folder (fs.watch, debounced,
// plus a steady poll for answers and expiry) and hands each pass to Agent Core's card relay
// (agent-tools src/core/gateway/relay.js, loaded from AGENT_CORE_DIR like lib/operator/carl-memory.js), which:
//   - raises each new pending card once at the Mothership as a Workstation card (POST /api/gateway/cards, source.hub
//     'workstation' + this machine, the words its signed fields render, the raise credential <state>/raise.token, only to
//     an allowed origin): the slice 40 / 43 path. Lenny's Yes or No comes back over the relay as a `gateway.approval`
//     frame and lib/gateway-inbox.js files it in <state>/approvals or <state>/denials, where the gateway hook finds it;
//   - leaves a hands-door card to the hub (the Worker answers that the hub already holds it) and settles 4 s first;
//   - posts one "asking Lenny: ..." line and one outcome line in the agent's own chat: Fieldagent's thread file here
//     (lib/fieldagent-thread.js appendRow); a Hub agent's thread through the Worker, which composes the line itself from the
//     signed card and hands it to the hub; the agents the agent host serves get their lines from the host itself
//     (fleet workstation/agent-host lib/gateway-notes.mjs), so here they are marked "elsewhere".
// Its marks live in bridge/data/gateway-relay/<card id>.json, never in or next to a card in the gateway's folder (under
// slice 44's isolation the bridge may only add files to approvals/). It never approves, denies, edits or deletes a card.
// cfg.gatewayRelay === false turns it off.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const DEFAULT_CORE_DIR = 'C:/Users/operator/Documents/agent-tools';
// Must equal worker/src/gateway-approvals.js HUB_THREAD_AGENTS (gateway-relay.test.js checks it).
const HUB_THREAD_AGENTS = Object.freeze(['content', 'chief', 'intake', 'engine', 'library', 'authors', 'listeners', 'finance']);
const FIELDAGENT = 'fieldagent';

function createGatewayRelay(opts = {}) {
  const stateDir = path.resolve(opts.stateDir || process.env.AGENT_CORE_GATEWAY_STATE || path.join(os.homedir(), '.agent-core', 'gateway'));
  const marksDir = path.resolve(opts.marksDir);
  const coreDir = path.resolve(opts.coreDir || process.env.AGENT_CORE_DIR || DEFAULT_CORE_DIR);
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const pollMs = Math.max(250, Number(opts.pollMs || 5000));
  const debounceMs = Math.max(20, Number(opts.debounceMs || 300));
  const machine = String(opts.machine || 'workstation');
  const hubUrl = String(opts.hubUrl || 'https://mothership-hub.example.com');
  const larryThread = opts.larryThread || null;
  let relay = null; let raiser = null; let loading = null; let timer = null; let poll = null; let watcher = null; let stopped = false;
  let lastLoadError = null;

  function load() {
    if (relay) return Promise.resolve(relay);
    if (!loading) {
      loading = import(pathToFileURL(path.join(coreDir, 'src', 'core', 'gateway', 'relay.js')).href).then((mod) => {
        for (const k of ['createCardRelay', 'createRaiser']) if (typeof mod[k] !== 'function') throw new Error(`Agent Core at ${coreDir} has no relay.${k}`);
        raiser = mod.createRaiser({ stateDir, hubUrl, machine, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
        relay = mod.createCardRelay({
          stateDir, marksDir, now: opts.now, settleMs: opts.settleMs, log: (l) => log(`[gateway-relay] ${l}`),
          raise: (card) => raiser.raise(card),
          notify: (agent, stage, line, card) => notify(agent, stage, line, card),
        });
        lastLoadError = null;
        return relay;
      }).catch((e) => {
        loading = null;
        const m = String((e && e.message) || e);
        if (m !== lastLoadError) log(`[gateway-relay] Agent Core relay not loaded (${m.slice(0, 200)}); cards are not raised until it loads`);
        lastLoadError = m;
        throw e;
      });
    }
    return loading;
  }

  /** One line in the agent's own chat. true = posted, 'skip' = not this bridge's road, false = try again later. */
  async function notify(agent, stage, line, card) {
    const a = String(agent || '');
    if (a === FIELDAGENT) {
      if (!larryThread || typeof larryThread.appendRow !== 'function') return 'skip';
      larryThread.appendRow({ role: 'system', channel: 'workstation', kind: 'gateway', source: 'fieldagent', text: line });
      return true;
    }
    if (HUB_THREAD_AGENTS.includes(a)) {
      const r = await raiser.note(card, stage);
      if (r && r.ok) return true;
      if (r && r.permanent) { log(`[gateway-relay] no Hub line for ${card.id} (${stage}): ${r.code} ${r.error || ''}`); return 'skip'; }
      return false;
    }
    return 'skip'; // the agent host posts the lines of the agents it serves
  }

  async function tick() {
    if (stopped) return null;
    try { const r = await load(); return await r.tick(); } catch { return null; }
  }
  function soon() {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; tick(); }, debounceMs);
    if (timer.unref) timer.unref();
  }
  function start() {
    stopped = false;
    try { fs.mkdirSync(marksDir, { recursive: true }); } catch { /* reported by the relay */ }
    try {
      watcher = fs.watch(path.join(stateDir, 'cards'), { persistent: false }, () => soon());
      watcher.on('error', () => { try { watcher.close(); } catch { /* gone */ } watcher = null; });
    } catch { watcher = null; /* no cards folder yet: the poll still finds it */ }
    poll = setInterval(() => { if (!watcher) { try { watcher = fs.watch(path.join(stateDir, 'cards'), { persistent: false }, () => soon()); watcher.on('error', () => { watcher = null; }); } catch { watcher = null; } } tick(); }, pollMs);
    if (poll.unref) poll.unref();
    soon();
    log(`[gateway-relay] watching ${path.join(stateDir, 'cards').replace(/\\/g, '/')} -> ${hubUrl} as ${machine}`);
  }
  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer); timer = null;
    if (poll) clearInterval(poll); poll = null;
    if (watcher) { try { watcher.close(); } catch { /* gone */ } } watcher = null;
  }
  return { start, stop, tick, stateDir, marksDir };
}

module.exports = { createGatewayRelay, HUB_THREAD_AGENTS };
