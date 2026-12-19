// Mothership Bridge — runs on each machine (Workstation, laptop, ...).
// Dials OUT to the hub Worker over WebSocket; no inbound ports ever.

// libuv parks a hung fs call on a threadpool thread and never gets it back. The
// default pool is 4, so four calls into a wedged mount (Drive's G:\) starve
// every other async fs op AND dns lookups — which is how the bridge reconnect
// loop dies too. Widen it before anything touches the pool. Must be set before
// the first fs/dns use to take effect.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');
const WebSocket = require('ws');
const claude = require('./lib/runners'); // multi-provider registry: agentic CLIs + metered OpenAI/Gemini REST (via the llm-gate)
const progressOnly = require('./lib/progress-only');
const sys = require('./lib/system');
const ov = require('./lib/overview'); // plain-language machine overview (v1.9.7)
const msSweep = require('./lib/ms-sweep'); // save-and-archive sweep for Mothership chats
// Every read below that can land on G:\ (Drive) goes through these. A sync fs
// call on a wedged mount freezes the whole bridge — see lib/safe-fs.js.
const { sfReaddir, sfStat, sfReadFile, isStalled } = require('./lib/safe-fs');
// Typed, not tapped. The sweep ends several live sessions at once, so it costs
// a sentence rather than a thumb — Lenny's call, 2026-08-24: "instead of having
// to just click OK, you have to type in a bunch of delete stuff."
const SWEEP_PHRASE = 'SAVE AND CLOSE';
// Different word because it is a different act. The Machine tab CLOSES a
// program; this ARCHIVES a chat, which is reversible from the 🗂 list.
const MS_SWEEP_PHRASE = 'SAVE AND ARCHIVE';
const history = require('./lib/history');
const activityFeed = require('./lib/activity-feed');
const modePrompts = require('./lib/mode-prompts');
const harvestAuto = { isHarvestSession: () => false, maybeLogHarvestEvent: async () => {} };
const providerPolicy = require('./lib/provider-policy');
const openaiModels = require('./lib/openai-models');
const refreshOpenAIModels = () => openaiModels.refresh(require('./lib/runners/codex-cli').resolveCodex());
function validateOpenAISelection(provider, model, effort) {
  if (!['codex', 'openai'].includes(provider)) return;
  const pol = providerPolicy.load();
  return openaiModels.selection(provider, model || pol.models[provider], effort, claude.PROVIDERS[provider].cfg.defaultModel);
}
const dotmap = require('./lib/dotmap');
const ctxMeter = require('./lib/ctx-meter');
const agentReporting = require('./lib/agent-reporting');
const turnErrors = require('./lib/turn-errors');
const turnModel = require('./lib/turn-model');
const turnTiming = require('./lib/turn-timing');
const primeHistory = require('./lib/prime-history');
const agentsMdSync = require('./lib/agents-md-sync');
const carriedState = require('./lib/carried-state');
const ctxSources = require('./lib/ctx-sources');
const digestCore = require('./lib/digest-core');
const briefEvidence = { createGatherer: () => ({ gather: async () => ({}) }), evidenceBlock: () => '' };
const briefTiles = require('./lib/brief-tiles');
const mediaShrink = require('./lib/media-shrink');
const sessionsStore = require('./lib/sessions-store'); // S1/S2: atomic save + corrupt-file quarantine
const bootClean = require('./lib/boot-clean');         // S3: boot wipes live-process-only markers
const runCount = require('./lib/run-count');           // S4: live runs across every key namespace
const rollover = require('./lib/rollover');            // R1/R2 + Agent Core Q3: auto-wrap at the memory line, under timeout + hang watch + money-guard
const carlMemory = require('./lib/operator/carl-memory'); // Agent Core loader (AGENT_CORE_DIR): the line, the skill read, the wrap check
const hangPolicy = require('./lib/hang-policy');        // D4/D5: hang-owned done decorator + hang-reset kinds
const loopPolicy = require('./lib/loop-policy');        // D2: LOOP auto-continue cap + re-arm
const adoptMerge = require('./lib/adopt-merge');        // D3: session.adopt field-carry merge
const askCap = require('./lib/ask-cap');                // D7: carl.ask concurrency cap
const { createOutbox } = require('./lib/outbox');       // H3: bounded ring for frames sent while the socket is down
const asyncExec = require('./lib/async-exec');          // H2: git strip / repo.diff / unstick scan, async + timeouts
const paths = require('./lib/paths');                   // D9/C3: fixed per-lane cwd allowlist + the one path module
const chatMedia = require('./lib/chat-media');
const laneCwd = paths.laneCwd;
const rotate = require('./lib/rotate');                 // P1/P3: size-based rotation for bridge.log / turns.jsonl / usage.jsonl
const { pruneUploads } = require('./lib/prune-uploads'); // P2: uploads/ age + total-size prune
// PC operator, slice 1 (2026-10-02): read-only fleet eyes. No LLM, no hand,
// no hook, no write verb. fleet.list / fleet.peek go through the operator's
// verb table so the phone, and later the MCP server, get identical answers.
const fleetAgents = require('./lib/fleet/agents');
const registryWatch = require('./lib/fleet/registry-watch');
// Slice 3: the zero-token event bus — tails the hook's JSONL folder. Required
// inside a net: a broken events.js costs the bus, never the bridge (the bus
// is then OFF with the reason named, and fleet.list carries on without it).
let fleetEventsLoadError = null;
const fleetEvents = (() => {
  try { return require('./lib/fleet/events'); } catch (e) { fleetEventsLoadError = e.message; return null; }
})();
const opVerbs = require('./lib/operator/verbs');
// Agent Core slice 25 (Q2): CARL's schedule and notify doors (lib/operator/doors.js),
// built in the operator boot block only (cfg.operator.enabled); null while CARL is OFF.
let opDoors = null;
// Slice 2: the GUI hand's supervisor. hand.exe is spawned on the first
// hand.arm only — never here, never at boot. hand/PROTOCOL.md is the contract.
const hand = require('./lib/hand');
// Slice 4.0: the de-elevation launch probe. lib/operator/launch.js owns
// operator-launch.exe; it spawns nothing at require time — op.probe is the only
// entry and it is Lenny-driven. Same module instance opVerbs' op.probe row uses.
const opLaunch = require('./lib/operator/launch');
// Slice 4.3: CARL, the held operator. Required inside a net like events.js: a
// broken brain.js costs only CARL (op.start/say/stop/status refuse by name),
// never the bridge. Requiring it starts nothing; the boot block below
// configures it only when cfg.operator.enabled === true.
let opBrainLoadError = null;
const opBrain = (() => {
  try { return require('./lib/operator/brain'); } catch (e) { opBrainLoadError = e.message; return null; }
})();
// CARL's own session ids, so the event bus never turns his hook events into a
// fleet row (D4). Filled by the brain; empty while CARL is OFF.
const operatorSelfIds = new Set();
// Slice 5: the tell ledger — what came of CARL's native SendMessage (the
// bridge's PreToolUse gate, scripts/sendmessage-gate.mjs, decides before it
// runs). Same net: a broken tell.js costs fleet.await and the policy verbs,
// never the bridge. The instance is built in the operator boot block, only
// when CARL is enabled; until then fleet.await refuses by name.
let opTellLoadError = null;
const opTell = (() => {
  try { return require('./lib/operator/tell'); } catch (e) { opTellLoadError = e.message; return null; }
})();
// Slice 8a: the Telegram lane (lib/operator/telegram.js) — Lenny's own chat ↔
// CARL on CARL's bot. Required, built and started in the operator boot block
// only (cfg.operator.enabled, cfg.operator.telegram !== false, both env names);
// bridge.update stops it before the swap. null = OFF.
let opTelegram = null;

/* ---------------- config + data ---------------- */

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
if (!fs.existsSync(CONFIG_PATH)) {
  console.error('No config.json — copy config.example.json and fill hubUrl/machine/token.');
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
if (!cfg.token) {
  cfg.token = require('./lib/secure-store').resolveToken(cfg);
}
// Provider API keys live in config.json.keys (gitignored) → merged into the
// env. (Since 2026-09-18 the metered REST runners buy through the llm-gate and
// need no vendor key here — see lib/llm-gate.js.)
// Existing env vars win, so a machine-level key isn't clobbered.
if (cfg.keys && typeof cfg.keys === 'object') {
  for (const [k, v] of Object.entries(cfg.keys)) if (v && !process.env[k]) process.env[k] = String(v);
}
// Every child this bridge spawns (claude/grok/agy runs and the hooks they fire)
// inherits this marker so desktop notify hooks stay silent for headless bridge runs.
process.env.MOTHERSHIP_BRIDGE = '1';
const gatewayInbox = require('./lib/gateway-inbox').createGatewayInbox({ stateDir: cfg.gatewayStateDir, pin: cfg.gatewayApproverPin, log: (l) => console.log(l) }); // Agent Core slice 40 (AD1): Workstation-raised gateway cards' signed approvals land here
const DATA = path.join(ROOT, 'data');
const sharedPolicyClient = require('./lib/llm-policy-client').createPolicyClient({
  cacheDir:path.join(DATA,'shared-policy'),origin:cfg.hubUrl,
  readToken:()=>{let token=process.env.LLM_POLICY_READ_TOKEN;try{for(const line of fs.readFileSync(paths.envMasterPath,'utf8').split(/\r?\n/)){const m=line.match(/^LLM_POLICY_READ_TOKEN=(.*)$/);if(m)token=m[1].trim().replace(/^["']|["']$/g,'');}}catch{}return token;},
});
claude.configureSharedPolicy(sharedPolicyClient);
// Ladder source (Nov 17, 2026 - Lenny's ruling): the build-sessions sync
// below resolves through this client, so the gate-owned llm-policy document
// decides the build ladder's order when config.llmPolicyUrl is set (absent =
// hub origin, the pre-ruling behaviour). Nov 18, 2026 - Lenny's ruling:
// carl-operator resolves through this client too (operator wiring below), so
// Super Carl's model choice comes from the gate-owned document's text ladder.
// Every other consumer keeps the hub client above. Separate cache dir: the
// two sources must never serve each other's fallback copy.
const gatePolicyClient = require('./lib/llm-policy-client').createPolicyClient({
  cacheDir:path.join(DATA,'gate-policy'),origin:cfg.llmPolicyUrl||cfg.hubUrl,
  readToken:()=>{let token=process.env.LLM_POLICY_READ_TOKEN;try{for(const line of fs.readFileSync(paths.envMasterPath,'utf8').split(/\r?\n/)){const m=line.match(/^LLM_POLICY_READ_TOKEN=(.*)$/);if(m)token=m[1].trim().replace(/^["']|["']$/g,'');}}catch{}return token;},
});
claude.configureWalls((p) => providerWalled(p)); // 1.9.127: one-shots skip walled lanes
// C2 step 5 (Nov 17, 2026): counting-gate receipt pipe for the bridge one-shot door.
// Key read from the estate secrets file exactly like the policy read token above;
// absent key = pipe off, serving untouched (one-move revert: delete the key line).
claude.configureCountingGate({key:(()=>{try{for(const line of fs.readFileSync(paths.envMasterPath,'utf8').split(/\r?\n/)){const m=line.match(/^BRIDGE_ONESHOT_COUNTING_GATE_KEY=(.*)$/);if(m)return m[1].trim().replace(/^["']|["']$/g,'');}}catch{}return null;})()});
// CARL's Telegram settings (sidebar → telegram.settings.set): one store, read live by the lane.
const tgSettingsStore = require('./lib/operator/telegram-settings').createTelegramSettings({ file: path.join(DATA, 'operator', 'telegram-settings.json') });
const TRANSCRIPTS = path.join(DATA, 'transcripts');
fs.mkdirSync(TRANSCRIPTS, { recursive: true });
// Per-turn timing ledger (fresh-eyes #1): one JSON line per phone turn.
const TURNS_PATH = path.join(DATA, 'turns.jsonl');

// Forever-memory spine (bridge/lib/forever/spine.js) — background transcript
// watcher + compaction that lets re-primes use a bounded briefing instead of
// the full history-index + verbatim-tail. Flag-gated: config.json
// `foreverSpine` absent/false = OFF (foreverSpine stays null, zero behavior
// change below). true = all sessions; an array = only those keys.
let foreverSpine = null;
try {
  if (cfg.foreverSpine) {
    foreverSpine = require('./lib/forever/spine');
    foreverSpine.startSpine({ transcriptsDir: TRANSCRIPTS, dataDir: path.join(DATA, 'forever'), keys: cfg.foreverSpine });
  }
} catch (e) { console.error('[bridge] forever-spine boot failed:', e.message); foreverSpine = null; }

/* ---- timestamped console -> bridge.log ----
   2026-08-17: a real ~9-minute outage had to be reconstructed from the
   watchdog's log because bridge.log had 695 "disconnected — retry in 1s"
   lines and NOT ONE TIME on any of them, so there was no way to tell a burst
   from a slow drip or line it up against anything else. stdout/stderr are
   redirected into bridge.log by run-hidden.vbs, so prefixing here timestamps
   the whole file. Nothing parses this log (checked: only Get-Content -Tail
   for display), so the format change is safe. */
for (const level of ['log', 'error', 'warn']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => orig(new Date().toISOString(), ...args);
}

/* ---- P1 (2026-09-24): in-process log rotation, no restart required ----
   run-hidden.vbs already rotates bridge.log at 10 MB, but only checks BEFORE
   spawning a fresh node — an always-on box that never restarts never
   revisits it (docs/loop-facts.md "log rotation"). bridge.js's own stdout is
   inherited from that vbs redirect, so it cannot reopen that exact file
   handle; what it CAN do is watch the same path with the same 10 MB/.1 rule
   the vbs already uses (bridge/lib/rotate.js, unit-tested with stub files)
   so a long-lived process keeps the file bounded on its own instead of
   waiting for the next crash/restart to do it. Checked on a slow interval
   (not every console call) — a stat() per log line would be wasteful. */
const BRIDGE_LOG_PATH = path.join(DATA, 'bridge.log');
(() => {
  const t = setInterval(() => rotate.rotateIfNeeded(BRIDGE_LOG_PATH, { maxBytes: 10 * 1024 * 1024 }), 5 * 60_000);
  if (t.unref) t.unref();
})();

/* ---- own pid on disk, for the watchdog's low-memory recovery path ----
   2026-08-17: the watchdog's recycle shells out to PowerShell to walk the
   process tree, and on a memory-starved box PowerShell could not even START
   (`spawnSync powershell.exe ETIMEDOUT`), so the self-heal failed at exactly
   the moment it was needed. taskkill is a tiny native binary that still runs
   under that pressure, but it cannot walk a tree — it needs the pid. Writing
   it here means the fallback never has to guess which of ~34 node processes
   is the bridge (killing the wrong one would take out unrelated workers). */
try {
  fs.writeFileSync(
    path.join(DATA, 'bridge.pid.json'),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
  );
} catch { /* non-fatal: the PowerShell path is still the primary */ }

/* ---- fleet eyes (slice 1) ----
   Identity = (machine, sessionId); names are labels. The bridge's own
   integrity level is logged at boot and rides every fleet answer, because an
   elevated reader sees every session and a Medium one does not (slice 0). */
const nativeProgramReader = require('./lib/fleet/native-programs').createReader();
/* ---- reach: CARL's eyes on Lenny's Codex / Grok / Antigravity / opencode / Muse sessions ----
   Read-only discovery from each CLI's own store (lib/fleet/other-clis.js, scanned in a child
   process so a 400 MB sqlite never blocks the event loop). Rows ride fleet.list as
   `otherCliSessions`, never `peers`. Its own net: a broken module costs only this reach. */
let otherClis = null;
try {
  otherClis = require('./lib/fleet/other-clis').createOtherClis({
    bridgePid: process.pid,
    codexLive: () => nativeProgramReader(cfg.machine),   // the OS-held writer locks the Board's Codex rows already use
    cards: () => fleetCards.list({ light: true }),       // a card's conversation is the card's: card_send, never a second run
  });
} catch (e) { console.warn(`[fleet] other-CLI reach OFF: ${e.message}`); }
fleetAgents.configure({
  otherClis,
  nativeSessions: () => nativeProgramReader(cfg.machine),
  machineId: cfg.machine,
  resolveClaude: require('./lib/claude').resolveClaude,
  claudeProcs: sys.claudeProcs,
  bridgeToken: sys.bridgeToken,
  wrapStatus: sys.wrapStatus,
  bridgePid: process.pid,
  cards: (opts) => fleetCards.list(opts),
  // Slice 3: the hook bus's overlay (null when events.js failed to load), and
  // the cmd.exe pids of the bridge's own `--setting-sources ""` children (recap
  // + the forever spine's claude-sub lane).
  events: fleetEvents,
  settingSourcesEmptyParents: () => require('./lib/claude').settingSourcesEmptyParents,
  // CARL's own pids (his claude.exe + operator-launch.exe; [] while he is
  // off): his row reads role operator, owner bridge, never agent-bridge.
  operatorPids: () => (opBrain ? opBrain.pids() : []),
});
/* ---- GUI hand (slice 2) ----
   Wiring only: nothing is spawned here. hand.arm refuses unless this token
   reads High; the exe's events (ready / stopped / grant / state / exit) reach
   the phone as `hand.event` frames. */
hand.configure({
  bridgeToken: sys.bridgeToken,
  emit: (ev) => send({ type: 'hand.event', machine: cfg.machine, ...ev }),
  log: (line) => console.log(line),
});
/* ---- slice 4.0: the de-elevation launch probe ----
   Wiring only: nothing is spawned here. op.probe refuses unless this token reads
   High; the exe compiles on first use and records the winning token route to
   data/operator/launch-probe.json. cfg.operator stays OFF. */
opLaunch.configure({
  bridgeToken: sys.bridgeToken,
  log: (line) => console.log(line),
});
sys.bridgeToken((t) => {
  console.log(`[bridge] integrity: ${t.il} (${t.elevated ? 'elevated' : t.elevated === false ? 'not elevated' : 'unknown'}) — fleet reads see ${t.elevated ? 'every session' : 'Medium-integrity sessions only'} (${t.basis})`);
  // Q6 (2026-10-02): a bridge that comes up non-elevated is a FAULT, not a
  // mode — a non-elevated supervisor won the respawn (the Startup-folder .lnk
  // did exactly that after the 1.9.34 update). Fleet reads then miss elevated
  // sessions and hand.exe refuses to arm. Say it on the phone, not only in a
  // log nobody reads until the hand fails. The outbox rings this until the
  // socket is open, so a boot-time send is delivered.
  if (t.elevated === false) {
    try {
      send({
        type: 'notify',
        title: `⚠ ${cfg.machine}: bridge is NOT elevated (${t.il})`,
        body: 'A non-elevated supervisor won the respawn. Fleet reads miss elevated sessions and the hand will refuse to arm. Run bridge\\tools\\elevate-tasks.ps1 as admin.',
        tag: `bridge-il-${cfg.machine}`,
      });
    } catch (e) { console.warn(`[bridge] integrity notice not sent: ${e.message}`); }
  }
});
// Assigned by the event-bus block below; a no-op until then (and forever if
// the bus is OFF), so the registry watch can call it unconditionally.
let pokeFleetEvents = () => {};
{
  const w = registryWatch.start({
    debounceMs: 750,
    onChange: ({ at, files, error }) => {
      fleetAgents.invalidate();
      send({ type: 'fleet.changed', machine: cfg.machine, at, files: (files || []).length, ...(error ? { error } : {}) });
      if (error) console.warn(`[fleet] registry watch: ${error}`);
      // Only a session that LEFT needs the backstop, and a left session's
      // record is gone: poke when a changed record no longer exists (or the
      // watch broke). A status flip (busy/idle, every turn) pokes nothing —
      // each poke is a powershell CIM read plus a claude agents --json.
      try {
        const gone = !!error || (files || []).some((f) => !fs.existsSync(path.join(registryWatch.SESSIONS_DIR, f)));
        if (gone) pokeFleetEvents();
      } catch (e) { console.warn(`[fleet] events poke threw: ${e.message}`); }
    },
  });
  console.log(w.ok ? `[fleet] watching ${w.dir}` : `[fleet] registry watch OFF: ${w.reason}`);
}
// RGB activity lights (2026-10-15, Lenny's "yes make those edits" at the
// desk): the SignalRGB tower reacts to the same emit() frames the phones
// get, below. Behind its own net — a broken rgb-lights.js must never touch
// the bus. Settings flag `cfg.rgbLights.enabled` (default true, since the
// key is usually absent) is Lenny's on/off switch; see lib/rgb-lights.js.
const rgbLights = null;
// SuperCARL autonomy (2026-10-15, Lenny at the desk): relevant notices to his
// phone (web push, Telegram fallback) and a CARL wake when a worker CARL
// spawned finishes. A sibling of rgb-lights on the same events, independent
// of it, in its own net. Lenny's switches live in data/supercarl/settings.json
// (verbs supercarl.settings / supercarl.settings.set); `cfg.supercarl.enabled
// === false` turns the whole thing off. See lib/supercarl/index.js.
const supercarl = (() => {
  if (cfg.supercarl && cfg.supercarl.enabled === false) { console.log('[supercarl] OFF (cfg.supercarl.enabled is false)'); return null; }
  try {
    const { createSupercarl } = require('./lib/supercarl');
    const localCall = (m, timeoutMs = 20_000) => new Promise((resolve) => {
      let done = false;
      const fin = (payload) => { if (!done) { done = true; clearTimeout(t); resolve(payload && typeof payload === 'object' ? payload : { error: 'no answer' }); } };
      const t = setTimeout(() => fin({ error: `${m.type}: no answer in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
      try { dispatch({ ...m, id: null, clientId: null, _reply: fin }); } catch (e) { fin({ error: e.message }); }
    });
    const carlOn = () => !!(opBrain && cfg.operator && cfg.operator.enabled === true);
    return createSupercarl({
      dataDir: DATA,
      machine: cfg.machine,
      hubUrl: (cfg.hubUrl && /^https:\/\//.test(cfg.hubUrl) ? cfg.hubUrl.replace(/\/+$/, '') : 'https://mothership-hub.example.com'),
      log: (line) => console.log(line),
      send: (f) => send(f),
      brain: { wake: (p) => (carlOn() ? opBrain.wake(p) : Promise.resolve({ ok: false, status: 'refused', reason: 'CARL is OFF' })), status: () => (carlOn() ? opBrain.status() : { enabled: false, state: 'off' }) },
      telegram: () => opTelegram,
      // Flat-rate one-shot only (Grok -> Antigravity -> Codex, locked down); never a metered provider.
      runner: (prompt) => new Promise((resolve) => {
        try { claude.oneShot(prompt, resolve, { timeoutMs: 75_000, safe: true }); } catch { resolve(null); }
      }),
      synth: (text, voice) => plantSpeak(text, voice, 60_000),
      sendToCard: async (key, text) => {
        // His own message on the card's next turn; a card mid-reply queues it (claude.send's own queue).
        if (!sessions[key] || sessions[key].archived) return { ok: false, gone: true, reason: `that chat (${key}) is ${sessions[key] ? 'archived' : 'gone'}` };
        const r = await localCall({ type: 'claude.send', sessionKey: key, prompt: text });
        return r && !r.error ? { ok: true, queued: !!r.queued } : { ok: false, reason: (r && r.error) || 'not sent' };
      },
      sayToCarl: async ({ text, clientMsgId }) => (carlOn() ? opBrain.say({ text, clientMsgId, caller: 'phone' }) : { ok: false, reason: 'CARL is OFF' }),
      lookupNative: async (sessionId) => {
        const r = await fleetAgents.resolveTarget({ sessionId });
        return r && r.ok ? r.row : null;
      },
      nativeRecord: (sessionId) => (fleetEvents ? fleetEvents.overlayFor(sessionId) : null),
      cardForSession: (sessionId) => {
        for (const [k, s] of Object.entries(sessions)) if (s && s.claudeSessionId === sessionId) return k;
        return null;
      },
      // A gone or archived card, or a native session that ended, expires its open asks.
      sourceState: (src) => {
        if (!src) return null;
        if (src.type === 'card') { const s = sessions[src.key || src.id]; return !s || s.archived ? 'gone' : 'live'; }
        if (src.type === 'native') {
          const rec = fleetEvents ? fleetEvents.overlayFor(src.id) : null;
          return rec && rec.ended ? 'ended' : rec ? 'live' : null;
        }
        return null;
      },
      carlClientOf: (saidId) => {
        if (!carlOn()) return null;
        const r = opBrain.desk({ tail: 60 });
        const row = r && r.ok && Array.isArray(r.turns) ? r.turns.find((x) => x.kind === 'said' && x.saidId === saidId) : null;
        return row ? String(row.client || 'phone') : null;
      },
    });
  } catch (e) { console.warn(`[supercarl] init threw: ${e.message}`); return null; }
})();
/* ---- the event bus (slice 3) ----
   One global async hook (bridge/scripts/fleet-event-hook.mjs, installed only
   by scripts/install-fleet-hook.mjs on Lenny's word) appends a JSONL line per
   Stop / Notification / prompt / start / end to ~/.mothership/fleet-events.
   lib/fleet/events.js tails it — drained from bridge/data/fleet-events-cursor.json
   first, so a turn finished while the bridge was down still lands — and every
   applied event goes to the phones as a `fleet.event` frame. Zero tokens, read-
   only on every session. Everything here sits in a net: the boot net below is
   not installed yet, and a broken bus must cost only the bus.
   start() runs on the next tick, after this whole file has run: its drain
   emits frames at once, and send() further down reads a const outbox that
   does not exist yet at this line (a boot-time send would hit its TDZ). */
setImmediate(() => {
  let started;
  try {
    if (!fleetEvents) throw new Error(`events.js did not load: ${fleetEventsLoadError}`);
    fleetEvents.configure({
      dir: fleetEvents.EVENTS_DIR,
      cursorPath: path.join(DATA, 'fleet-events-cursor.json'),
      settingsPath: path.join(os.homedir(), '.claude', 'settings.json'),
      // The liveness backstop's fleet read: light (no transcript tails). The
      // whole answer goes back, not just its rows — events.js needs `status`
      // to treat a PARTIAL read as a failed one (it then marks nothing).
      agentsList: () => fleetAgents.list({ light: true }),
      selfSessionIds: () => [...operatorSelfIds],   // CARL's own ids (slice 4.3)
      // Slice 5: a send of CARL's to this session awaits its reply, so a
      // human prompt landing now marks that reply `mixed`. False until the
      // tell ledger exists (CARL OFF), and never throws into the bus.
      pendingSend: (sessionId) => {
        try { const t = opTell && opTell.instance(); return t ? t.pendingSend(sessionId) : false; } catch { return false; }
      },
      // The self-poke runs only while a heard session is open (≈ always), and
      // each is one background fleet read: every 2 min, not every 30 s. A
      // crashed session's record lingers, so this is its backstop; graceMs
      // already bounds the never-listed case.
      pokeMs: 120_000,
      log: (line) => console.log(line),
      // agents.eventFrame: the event's own `type` (a Notification's kind)
      // travels as `notificationType`; the frame's type and machine win.
      emit: (ev) => {
        try { send(fleetAgents.eventFrame(ev, cfg.machine)); } catch (e) { console.warn(`[fleet] event frame not sent: ${e.message}`); }
        // Slice 5: a fleet.await waiting on this session resolves the moment
        // its Stop (or end) lands — never a polling loop.
        try { const t = opTell && opTell.instance(); if (t) t.onEvent(ev); } catch (e) { console.warn(`[operator] tell onEvent threw: ${e.message}`); }
        // RGB activity lights: same event, zero extra polling.
        try { if (rgbLights) rgbLights.onFleetEvent(ev); } catch (e) { console.warn(`[rgb] onFleetEvent threw: ${e.message}`); }
        // SuperCARL: a native session finished / failed / is waiting on Lenny.
        try { if (supercarl) supercarl.onFleetEvent(ev).catch((e) => console.warn(`[supercarl] onFleetEvent: ${e.message}`)); } catch (e) { console.warn(`[supercarl] onFleetEvent threw: ${e.message}`); }
      },
    });
    started = fleetEvents.start();
  } catch (e) {
    started = { ok: false, reason: `events threw at boot: ${e.message}` };
  }
  if (started && started.ok) {
    console.log(`[fleet] events: watching ${started.dir} (drained ${started.drained} from the cursor, rebuilt ${started.replayed}; cursor ${started.cursor}; ${started.watching})`);
    // A session's record gone can mean it left: poke the backstop, at most
    // once per 5 s (each poke is one light fleet read), the last one trailing
    // so the final change is never dropped.
    const POKE_MIN_MS = 5000;
    let lastPokeMs = 0;
    let pokeTimer = null;
    pokeFleetEvents = () => {
      const wait = POKE_MIN_MS - (Date.now() - lastPokeMs);
      if (wait > 0) {
        if (!pokeTimer) {
          pokeTimer = setTimeout(() => { pokeTimer = null; try { pokeFleetEvents(); } catch (e) { console.warn(`[fleet] events poke threw: ${e.message}`); } }, wait);
          if (pokeTimer.unref) pokeTimer.unref();
        }
        return;
      }
      lastPokeMs = Date.now();
      Promise.resolve(fleetEvents.poke()).catch((e) => console.warn(`[fleet] events poke failed: ${e && e.message}`));
    };
  } else {
    console.log(`[fleet] events OFF: ${(started && started.reason) || 'start() gave no answer'}`);
  }
  /* ---- slice 4.3: CARL, the held operator ----
     Wiring only: CARL never auto-starts — op.start is Lenny-driven. With
     cfg.operator.enabled not true nothing is configured: no process, no timer,
     no file, no frame. Same tick as the bus (send()'s outbox exists by now). */
  try {
    if (!opBrain) {
      console.log(`[operator] CARL OFF: brain.js did not load: ${opBrainLoadError}`);
    } else if (!(cfg.operator && cfg.operator.enabled === true)) {
      console.log('[operator] CARL OFF (cfg.operator.enabled is not true)');
    } else {
      // Slice 5: the tell ledger CARL's SendMessage rows feed (brain.js calls
      // recordSend / recordResult / recordNotice on it). data/operator is the
      // folder the gate script resolves from its own path — one ledger file.
      let tellInst = null;
      if (!opTell) console.log(`[operator] tell ledger OFF: tell.js did not load: ${opTellLoadError}`);
      else {
        try {
          tellInst = opTell.configure({
            dataDir: path.join(DATA, 'operator'),
            events: fleetEvents,
            agents: fleetAgents,
            log: (line) => console.log(line),
            // A desk 'staff' frame per state change (sending / held / replied …).
            emit: (f) => { try { send({ type: 'op.event', machine: cfg.machine, frame: 'op.staff', ...f, kind: 'staff' }); } catch (e) { console.warn(`[operator] staff frame not sent: ${e.message}`); } },
          });
        } catch (e) { console.warn(`[operator] tell ledger configure threw: ${e.message}`); }
      }
      opBrain.configure({
        tell: tellInst,
        cfg,
        send,
        bridgeToken: sys.bridgeToken,
        launchHeld: opLaunch.launchHeld,
        resolveClaude: require('./lib/claude').resolveClaude,
        // 4.4: the self-check carry-over on resume compares the CLI version NOW:
        // the H1 cache (read once at boot, before the first connect, so before any
        // op.start can arrive). Never a spawn here; null = unknown = no carry-over.
        cliVersion: () => claude.claudeVersion(),
        // 4.4 review: that cache is read once at boot and goes stale if the CLI
        // auto-updates under a running bridge, so the carry-over also compares
        // the exe's stat (path, size, mtime) NOW. A stat, never a spawn.
        cliStamp: () => {
          const p = require('./lib/claude').resolveClaude();
          if (!p || !require('path').isAbsolute(p)) return null;
          const s = require('fs').statSync(p);
          return { path: p, size: s.size, mtimeMs: s.mtimeMs };
        },
        dispatch: opVerbs.dispatch,
        selfIdsSink: (id) => { if (id) operatorSelfIds.add(String(id)); },
        log: (line) => console.log(line),
        // Slice 9.0: CARL's helm order is claude + the SAME chain the cards walk
        // (FAILOVER_ORDER: lib/failover-order.js's default unless config.json
        // overrides it) — one list, never a second copy.
        failoverOrder: FAILOVER_ORDER,
        // CARL never runs on the prepaid-credits Claude lane by himself (money).
        resolvePolicy:()=>gatePolicyClient.resolve({workload:'carl-operator',adapters:['anthropic','codex','muse','grok','antigravity','opencode'],effortAdapters:['anthropic','codex']}),
        // Slice 9.0/9.1: the Codex meter (the 10-min app-server read; no turn)
        // and the Codex runner's own exe resolver (the app moves codex.exe into
        // a new bin\<hash>\ on update; the probe launches only the absolute exe).
        codexMeter: () => claude.usageCheck.lastFor('codex'),
        refreshQuota: provider => provider ? claude.usageCheck.refresh(provider, usageCheckOpts()) : claude.usageCheck.refreshAll(usageCheckOpts()),
        claudeSubOff: () => claude.subSwitch.isOff(),
        resolveCodex: () => require('./lib/runners/codex-cli').resolveCodex(),
        resolveMuse: () => require('./lib/runners/muse-cli').resolveMuse(),
      });
      // SuperCARL: CARL's wake replies (and his desk replies) reach Lenny's phone.
      try { if (supercarl && typeof opBrain.subscribe === 'function') opBrain.subscribe((f) => supercarl.onCarlFrame(f)); } catch (e) { console.warn(`[supercarl] brain subscribe threw: ${e.message}`); }
      // CARL's Muse helm is outside the ordinary card runner. Its completed
      // turns have no token report, but still belong in the Usage ledger.
      try { opBrain.subscribe((f) => {
        if (f.frame === 'op.done' && f.helm === 'muse') {
          logUsage('operator-carl', 'muse', f.model, { ok: !f.isError && f.status !== 'stopped', usage: null, turnMs: f.turnMs });
        }
      }); } catch (e) { console.warn(`[operator] Muse usage subscriber threw: ${e.message}`); }
      console.log(`[operator] CARL configured (the keep-alive below resumes him if he was running)${typeof opLaunch.launchHeld === 'function' ? '' : ' — launch.launchHeld is missing, op.start will refuse'}`);

      /* ---- slice 8a: the Telegram lane (lib/operator/telegram.js) ----
         Lenny's own chat ↔ CARL on CARL's bot: his messages become desk
         messages (client 'telegram', the phone's op.say path) and CARL's
         replies to them go back to that chat. Wiring only, in its own net (a
         broken telegram.js costs only the lane). ON only when
         cfg.operator.telegram !== false AND both env names resolve
         (TG_TOKEN_CARL, TG_CHAT_ID_LENNY: env, then .env.master by NAME — never
         printed). Otherwise ONE "[operator] telegram OFF: <reason>" line and
         nothing else changes. One poller; it never answers another chat and
         never speaks first. */
      try {
        if (cfg.operator.telegram === false) {
          console.log('[operator] telegram OFF: cfg.operator.telegram is false');
        } else {
          const tgLib = require('./lib/operator/telegram');
          const creds = tgLib.readCreds();
          if (!creds.ok) {
            console.log(`[operator] telegram OFF: ${creds.reason}`);
          } else {
            const lane = tgLib.createTelegramLane({
              token: creds.token,
              chatId: creds.chatId,
              brain: opBrain,
              dataDir: path.join(DATA, 'operator'),
              statePath: path.join(DATA, 'operator', 'telegram-state.json'),
              uploadsDir: path.join(DATA, 'uploads'),   // photos/files/voice land where the app's uploads do
              settings: tgSettingsStore,                 // the sidebar's Telegram section, read on every message
              hubUrl: cfg.hubUrl,
              machine: cfg.machine,
              log: (line) => console.log(line),
              // SuperCARL: a notice's Proceed button pressed in Lenny's chat.
              onCallback: (p) => (supercarl ? supercarl.act({ ...p, by: 'telegram' }) : Promise.resolve({ ok: false, reason: 'Carl is off' })),
            });
            const started = lane.start();
            if (started.ok) opTelegram = lane;
            else console.log(`[operator] telegram OFF: ${started.reason}`);
          }
        }
      } catch (e) {
        console.warn(`[operator] telegram OFF: ${e.message}`);
      }

      /* ---- keep-alive (2026-10-23): CARL comes back after a restart he did not ask for ----
         lib/operator/keep-alive.js. brain.js keeps `keepUp` (true after a start,
         false after Lenny's Stop or a failed self-check). 20 s after boot, and 30 s
         after any death, a CARL that should be up is resumed (same conversation;
         the self-check only when the carried one no longer matches). Tries at
         0 / 1 / 5 / 15 min, then ONE alert to the phone + his Telegram (silent
         21:00–06:00 PT). In its own net: a broken file costs only the keep-alive. */
      try {
        const { createKeepAlive } = require('./lib/operator/keep-alive');
        const nightPT = () => { const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' }).format(new Date())); return h >= 21 || h < 6; };
        const keepAlive = createKeepAlive({
          brain: opBrain,
          log: (line) => console.log(line),
          notify: (text) => {
            try { send({ type: 'notify', title: `CARL is down on ${cfg.machine}`, body: text, tag: `carl-down-${cfg.machine}` }); } catch (e) { console.warn(`[keepalive] phone alert not sent: ${e.message}`); }
            if (opTelegram) opTelegram.notify({ text, silent: nightPT(), buttons: [{ text: 'Open chat', url: `${String(cfg.hubUrl || 'https://mothership-hub.example.com').replace(/\/+$/, '')}/#/talk` }] }).catch(() => {});
          },
        });
        opBrain.subscribe((f) => keepAlive.onFrame(f));
        setTimeout(() => { keepAlive.resume('boot').catch((e) => console.warn(`[keepalive] boot resume threw: ${e.message}`)); }, 20_000);
        console.log('[operator] keep-alive ON: CARL comes back after a restart unless Lenny stopped him');
      } catch (e) {
        console.warn(`[operator] keep-alive OFF: ${e.message}`);
      }

      /* ---- slice 6: spawn, wrap, close — the hands, and the consent verifier ----
         Each module is required inside its own net: a missing or broken file
         costs only its verbs, refused by name (`<piece> did not load: <why>`).
         Nothing here spawns, kills or reads the machine: the pieces are built
         and seated; every act is a verb call. The bg lane's probe runs only on
         fleet.bgprobe (Lenny's word), never here. */
      try {
        const opDataDir = path.join(DATA, 'operator');
        const loadErrors = {};
        const need = (piece, file) => { try { return require(file); } catch (e) { loadErrors[piece] = e.message; return null; } };
        const spawnLib = need('spawner', './lib/fleet/spawn');
        const headroomLib = need('headroom', './lib/fleet/headroom');
        const closeLib = need('closer', './lib/fleet/close');
        const wrapLib = need('closer', './lib/wrap');
        const oplogLib = need('action log', './lib/operator/oplog');
        const saidLib = need('desk reader', './lib/operator/said');
        const fleetOplog = oplogLib ? oplogLib.createOplog({ dataDir: opDataDir }) : null;

        // An in-process call through dispatch(): the payload a phone would get.
        const callLocal = (m, timeoutMs = 15_000) => new Promise((resolve) => {
          let done = false;
          const fin = (payload) => { if (!done) { done = true; clearTimeout(t); resolve(payload && typeof payload === 'object' ? payload : { error: 'no answer' }); } };
          const t = setTimeout(() => fin({ error: `${m.type}: no answer in ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
          try { dispatch({ ...m, id: null, clientId: null, _reply: fin }); } catch (e) { fin({ error: e.message }); }
        });
        // The card lane: session.create with an ABSOLUTE repo and the provider
        // passed explicitly (the spawner checks both before calling), then the
        // task through runPrompt with noQueue.
        const createCard = async ({ key, repo, name, provider, model }) => {
          const r = await callLocal({ type: 'session.create', key, name, repo, provider, model });
          return r.ok ? { ok: true, key, session: r.session } : { error: r.error || 'session.create gave no answer' };
        };
        const sendCardRaw = ({ key, text, noQueue = true }) => callLocal({ type: 'claude.send', sessionKey: key, prompt: text, noQueue: noQueue !== false, source: 'carl' });
        const lastAnswer = (key, sinceTs) => {
          const rows = readTranscript(key, 40);
          for (let i = rows.length - 1; i >= 0; i--) {
            const e = rows[i];
            if (e && e.role === 'assistant' && Number(e.ts) >= sinceTs) return e;
          }
          return null;
        };
        // card.send (the verb): law-2, refusals by name, the answer when it
        // lands inside waitMs.
        const sendCard = async ({ key, text, noQueue = true, waitMs = 0 }) => {
          // Fieldagent is not a phone chat card: CARL's message reaches him through the
          // same door as Lenny's tab (source 'carl'), the same guard, one run at a time.
                    if (!sessions[key]) return { ok: false, status: 'refused', reason: `unknown card ${key}`, key };
          const sentAt = Date.now();
          const r = await sendCardRaw({ key, text, noQueue });
          if (r.error) return { ok: false, status: r.busy ? 'busy' : 'error', reason: r.busy ? r.error : `card.send: ${r.error}`, key };
          const s = sessions[key] || {};
          const base = { key, runId: r.runId || null, provider: s.provider || null, model: s.model || null };
          if (r.queued) return { ok: true, status: 'partial', reason: `queued behind the card's run (position ${r.position}) — noQueue was off`, ...base, state: 'queued', position: r.position };
          if (!waitMs) return { ok: true, status: 'done', reason: null, ...base, state: 'started' };
          while (Date.now() - sentAt < waitMs) {
            await new Promise((res) => setTimeout(res, 500));
            if (isSessionBusy(key)) continue;
            const a = lastAnswer(key, sentAt);
            if (!a) continue;
            if (a.ok === false) return { ok: false, status: 'error', reason: `the card's run failed: ${a.error || 'no reason given'}`, ...base, state: 'failed' };
            return { ok: true, status: 'done', reason: null, ...base, state: 'answered', answer: { text: a.text || '', ts: new Date(Number(a.ts)).toISOString() } };
          }
          return { ok: true, status: 'partial', reason: `still running after ${Math.round(waitMs / 1000)} s — the answer lands on the card`, ...base, state: 'running' };
        };
        const stopCard = async ({ key }) => {
                    if (!sessions[key]) return { ok: false, status: 'refused', reason: `unknown card ${key}`, key };
          const wasBusy = isSessionBusy(key);
          const r = await callLocal({ type: 'claude.stop', sessionKey: key });
          if (!wasBusy && !r.ok) return { ok: false, status: 'refused', reason: `card ${key} has no run to stop`, key, stopped: false };
          // Busy only by a slot hold or a background follow-up: nothing was
          // killed, so it is never a plain 'done'.
          if (!r.ok) return { ok: true, status: 'partial', reason: `card ${key}: no live run to kill — its queue, slot and follow-up were cleared`, key, stopped: false, how: 'queue/slot cleared; nothing was killed' };
          return { ok: true, status: 'done', reason: null, key, stopped: true, how: 'claude.stop: the run is tree-killed and its queue dropped' };
        };
        const cardForSession = (sessionId) => {
          for (const [k, s] of Object.entries(sessions)) if (s && s.claudeSessionId && s.claudeSessionId === sessionId) return k;
          return null;
        };

        let headroom = null;
        if (headroomLib) {
          headroom = headroomLib.createHeadroom({
            overview: (cb) => sys.stats((st) => ov.overview(cb, { cpu: st && st.cpu })),
            usage: claude.usageCheck,
            refreshUsage: provider => claude.usageCheck.refresh(provider, usageCheckOpts()),
            runCount: () => activeRunCount(),
            subswitch: claude.subSwitch,
          });
          opBrain.configure({ helmHeadroom: p => headroom.verdict(p) });
        }
        let spawner = null;
        if (spawnLib) {
          // The bg probe's extra-flag files are written only when the probe runs.
          const probeMcp = path.join(DATA, 'fleet', 'probe-mcp.json');
          const probeAppend = path.join(DATA, 'fleet', 'probe-append.md');
          const steps = spawnLib.makeBgProbeSteps({
            listAgents: async () => listClaudeAgents(),
            mcpConfigFile: probeMcp,
            appendFile: probeAppend,
          });
          const bgProbe = {
            ...steps,
            spawn: async (a) => {
              try {
                fs.mkdirSync(path.dirname(probeMcp), { recursive: true });
                fs.writeFileSync(probeMcp, JSON.stringify({ mcpServers: {} }));
                fs.writeFileSync(probeAppend, 'This is the bridge\'s bg-lane probe. Answer in one word.\n');
              } catch (e) { return { ok: false, why: `probe files not written: ${e.message}` }; }
              return steps.spawn(a);
            },
          };
          spawner = spawnLib.createSpawner({
            headroom,
            createCard,
            deleteCard: async ({ key }) => {
              const r = await callLocal({ type: 'session.delete', key });
              return r.ok ? { ok: true } : { error: r.error || 'session.delete gave no answer' };
            },
            // session.create quietly falls back to its default helm for an id
            // it does not know (or anthropic while unavailable): checked first.
            providers: { known: () => Object.keys(claude.PROVIDERS || {}), available: (id) => claude.available(id) },
            sendCard: sendCardRaw,
            spawnBg: spawnLib.makeSpawnBg(),
            bgProbe,
            registry: fleetAgents,
            oplog: fleetOplog,
            carlWorkers,
            log: (line) => console.log(line),
          });
        }
        let closer = null;
        if (closeLib && wrapLib) {
          closer = closeLib.createCloser({
            registry: fleetAgents,
            procs: { claudeProcs: sys.claudeProcs, procStartMatch: sys.procStartMatch },
            killPid: sys.killPid,
            wrap: wrapLib,
            oplog: fleetOplog,
            machineId: cfg.machine,
            bridgePid: process.pid,
            log: (line) => console.log(line),
          });
        }
        // The consent verifier (D10): Lenny's own desk message, read-only.
        let consent = null;
        if (saidLib) {
          const deskReader = saidLib.createDesk({ dataDir: opDataDir });   // never claims the client door
          consent = opVerbs.createDeskVerifier({
            readDesk: (q) => deskReader.read(q),
            resolve: (q) => fleetAgents.resolveTarget(q, { fresh: true }),
            oplog: fleetOplog,   // a used receipt survives a restart inside its window
          });
          opVerbs.setSaidVerifier(consent.verify, consent.markUsed);
        }
        // oplog: dispatch writes the refusals it returns before a verb runs.
        // Reach: fleet.tellAny resumes a Codex / Grok / agy / opencode / Muse conversation headless through
        // the runners above (subscription logins; metered keys removed at spawn), refusing a live one.
        let tellAny = null;
        if (otherClis) {
          const tellAnyLib = need('other-CLI relay', './lib/fleet/tell-any');
          if (tellAnyLib) tellAny = tellAnyLib.createTellAny({ other: otherClis, runners: claude, oplog: fleetOplog, log: (line) => console.log(line) });
        } else loadErrors['other-CLI relay'] = 'other-clis.js did not load';
        // CARL's close (2026-10-22): his own idle workers, or what Lenny's newest
        // desk message names; wrap first; a card is archived, never deleted.
        const cardFacts = (key) => {
          const s = sessions[key];
          if (!s) return null;
          let lastTalkTs = 0;
          let lastLennyTs = 0;   // his own words on the card (a user turn not marked source 'carl')
          try {
            for (const e of readTranscript(key, 60)) {
              if (!e || !(e.role === 'user' || e.role === 'assistant')) continue;
              if (Number(e.ts) > lastTalkTs) lastTalkTs = Number(e.ts);
              if (e.role === 'user' && !e.system && e.source !== 'carl' && Number(e.ts) > lastLennyTs) lastLennyTs = Number(e.ts);
            }
          } catch { lastTalkTs = Date.now(); lastLennyTs = Date.now(); }   // unread: any old save is out of date, and he may be in it
          return { key, name: s.name || key, busy: isSessionBusy(key), archived: !!s.archived, lastUsed: s.lastUsed || null,
            wrapState: s.wrapState || null, wrapVerdict: s.wrapVerdict || null, wrapError: s.wrapError || null, lastTalkTs, lastLennyTs, created: s.created || null };
        };
        let operatorCloser = null;
        const opCloseLib = need('operator closer', './lib/fleet/operator-close');
        if (opCloseLib) {
          operatorCloser = opCloseLib.createOperatorCloser({
            closer, consent, carlWorkers, oplog: fleetOplog,
            resolve: (q) => fleetAgents.resolveTarget(q, { fresh: true }),
            cards: {
              get: cardFacts,
              findByName: (name) => Object.entries(sessions).filter(([k, s]) => s && !s.archived && (s.name === name || k === name)).map(([k]) => k),
              startWrap: (key) => new Promise((resolve) => wrapMothershipSession(key, (r) => resolve(r || { error: 'no answer' }))),
              archive: async (key) => archiveSession(key),
            },
            log: (line) => console.log(line),
          });
        }
        // card.model: the phone's model picker call (session.setprovider), for
        // CARL only on his own cards (the verb checks), never mid-turn.
        const cardModelLib = need('card hands', './lib/fleet/card-model');
        const setCardModel = cardModelLib ? cardModelLib.createCardModel({
          getCard: (key) => sessions[key],
          isBusy: isSessionBusy,
          providers: claude.PROVIDERS,
          defaultProvider: DEFAULT_PROVIDER,
          setProvider: (m) => callLocal({ type: 'session.setprovider', ...m }),
          oplog: fleetOplog,
          machineId: cfg.machine,
        }) : null;
        opVerbs.setFleetOps({ headroom, spawner, closer, operatorCloser, consent, sendCard, stopCard, cardForSession, setCardModel, carlWorkers,
          otherClis, tellAny, peekCard: p => fleetCards.peek(p), loadErrors, oplog: fleetOplog });
        const missing = Object.keys(loadErrors);
        console.log(`[operator] slice-6 hands seated: spawner ${spawner ? 'on' : 'OFF'}, headroom ${headroom ? 'on' : 'OFF'}, closer ${closer ? 'on' : 'OFF'}, operator closer ${operatorCloser ? 'on' : 'OFF'}, consent verifier ${consent ? 'on' : 'OFF'}, other-CLI relay ${tellAny ? 'on' : 'OFF'}${missing.length ? ` — did not load: ${missing.map((k) => `${k} (${loadErrors[k]})`).join('; ')}` : ''}`);
      } catch (e) {
        console.warn(`[operator] slice-6 hands not seated: ${e.message}`);
      }

      /* ---- slice 8b: the Hub door (lib/operator/hub.js) ----
         CARL asks the Agent Hub's eight agents through the Hub's own
         /api/carl/* routes with his own bearer. cfg.operator.hub = {url,
         tokenName} (defaults https://example.com + AGENT_HUB_TOKEN;
         false = off); the token is read by NAME (env, then .env.master) and
         never printed. ON or OFF, ONE line here, and the door is seated
         either way: an OFF door refuses every hub_* call by name and still
         writes its oplog row. Its own net: a broken hub.js costs only the
         three hub.* verbs (refused by name), never CARL. */
      try {
        const hubLib = require('./lib/operator/hub');
        const conf = hubLib.hubConfig(cfg.operator);
        const creds = conf.ok ? hubLib.readHubCreds(conf) : { ok: false, reason: conf.reason };
        const hubOplog = require('./lib/operator/oplog').createOplog({ dataDir: path.join(DATA, 'operator') });
        const door = creds.ok
          ? hubLib.createHubDoor({ url: creds.url, token: creds.token, tokenName: creds.tokenName, oplog: hubOplog })
          : hubLib.createHubDoor({ url: conf.url, tokenName: conf.tokenName, off: creds.reason, oplog: hubOplog });
        opVerbs.setHubDoor(door);
        console.log(creds.ok
          ? `[operator] hub door ON: ${creds.url} as CARL (bearer ${creds.tokenName}, read by name, never logged)`
          : `[operator] hub door OFF: ${creds.reason}`);
      } catch (e) {
        opVerbs.setHubDoor(null, `hub.js did not load: ${e.message}`);
        console.warn(`[operator] hub door OFF: ${e.message}`);
      }

      /* ---- Agent Core slice 25 (Q2): the schedule and notify doors (lib/operator/doors.js) ----
         CARL's in-brain timers and PushNotification stay denied (brain.DENY); these
         doors are the bridge's own. schedule_this keeps a one-shot note in
         data/operator/carl-doors.json and hands it back to him as a wake turn
         (brain.wake: no saidId, never Lenny's consent) when due, across restarts;
         notify_lenny sends one forced push. Each door checks the caller AND the live
         seam grant, validates the payload and writes its outcome to
         data/operator/doors.jsonl. Its own net: a broken doors.js costs only the four
         door.* verbs (refused by name), never CARL. */
      try {
        const doorsLib = require('./lib/operator/doors');
        opDoors = doorsLib.createDoors({
          dataDir: path.join(DATA, 'operator'),
          wake: (p) => opBrain.wake(p),
          send: (f) => send(f),
          log: (line) => console.log(line),
        });
        opVerbs.setDoors(opDoors);
        opDoors.start();
        console.log(`[operator] schedule and notify doors ON (${opDoors.status().pending} pending notes)`);
      } catch (e) {
        opDoors = null;
        opVerbs.setDoors(null, `doors.js did not load: ${e.message}`);
        console.warn(`[operator] schedule and notify doors OFF: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn(`[operator] CARL configure threw: ${e.message}`);
  }
});

/* ---- last-resort net: a stray exception must not take the machine dark ----
   2026-08-09: one opencode error event carried an object where a string was
   expected, `.slice()` threw in the notify path, and the process died. The
   supervisor respawned it — straight back into stuck-recovery, which replayed
   the same session on the same provider and threw again. Eight boots, machine
   unusable, and the phone just showed "offline".

   A crash loop is strictly worse than a logged error: the supervisor can only
   help with faults that DON'T reproduce on boot. So log it loudly (it must stay
   findable in bridge.log — this is not a place to swallow bugs quietly) and stay
   up, because a reachable bridge is what lets anyone diagnose the next one. A
   genuinely unrecoverable process still dies via the normal exit paths. */
const onFatal = (kind) => (err) => {
  console.error(`[bridge] UNCAUGHT ${kind}: ${(err && err.stack) || err}`);
};
process.on('uncaughtException', onFatal('exception'));
process.on('unhandledRejection', onFatal('rejection'));

const SESSIONS_PATH = path.join(DATA, 'sessions.json');
// Retired app desks stay on disk for recovery, but leave every live list.
const RETIRED_DESK_KEYS = new Set(['todo-desk', 'journal-desk']);
// Strip UTF-8 BOM — PowerShell Set-Content -Encoding UTF8 writes one; Node
// JSON.parse then fails and we boot with sessions={} (empty fleet, 2026-07-28).
const readJsonFile = (p, fallback) => {
  try {
    const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch { return fallback; }
};
// S1/S2 (2026-09-23): sessions.json is loaded + saved through lib/sessions-store.
// A corrupt file is moved aside as sessions.json.corrupt-<ts> and .bak is loaded
// (else {}), never silently booted as an empty fleet that the next save would
// then write over. The alert is logged loudly now and pushed as a notify on the
// first hub connect (the socket is not open yet at this point).
const _sessionsLoad = sessionsStore.loadSessions(SESSIONS_PATH);
let sessions = _sessionsLoad.sessions;
let bootSessionsAlert = _sessionsLoad.alert || null;
if (bootSessionsAlert) console.error(`[bridge] !!!!! SESSIONS STORE: ${bootSessionsAlert} !!!!!`);
// Bumped on every persisted mutation. Lets a reconnecting client say "I already
// have version N" so client.hello can skip re-sending the session list when
// nothing changed — a brief network hiccup shouldn't repay the full snapshot.
let sessionsVersion = 1;
// Atomic: tmp write -> previous good file kept as .bak -> rename over.
const saveSessions = () => {
  sessionsVersion++;
  sessionsStore.saveSessionsFile(SESSIONS_PATH, sessions);
};

/* ---------------- AgentHub agent sessions (slice 0b) ----------------
   A HELD Claude Code session per agent, so the Agent Hub's agents keep
   their context across turns instead of paying a cold `-p` spawn every time.

   Deliberately a SEPARATE registry from `sessions` above: these are not phone
   chat cards. They never appear in sessionList(), never enter the failover
   chain, never roll over, and the app's session machinery (walk-up, hang
   ladder, wrap-it-up, ctx meter) is not applied to them. The ONE thing kept
   here is the CLI's own `--resume` id.

   NO ROLLOVER ON THIS LANE: a held session grows toward the context window and
   nothing here compacts it. `agent.session.reset` is the caller's compaction
   valve — see that case below. */
const AGENT_SESSIONS_PATH = path.join(DATA, 'agent-sessions.json');
let agentSessions = readJsonFile(AGENT_SESSIONS_PATH, {});
if (!agentSessions || typeof agentSessions !== 'object' || Array.isArray(agentSessions)) agentSessions = {};
const saveAgentSessions = () => {
  try { fs.writeFileSync(AGENT_SESSIONS_PATH, JSON.stringify(agentSessions, null, 2)); }
  catch (e) { console.error('[agent-session] save failed:', e.message); }
};
// The key IS the authorisation. Only `agents:<slug>` is allowed, and the
// slug is the only thing that shapes the working directory — a caller can
// never point this lane at an arbitrary folder on the machine.
const AGENT_KEY_RE = /^agents:[a-z][a-z0-9-]{0,31}$/;
// D9: the working folder comes ONLY from bridge/lib/paths.js's fixed
// per-lane allowlist, keyed by the slug already validated by AGENT_KEY_RE
// above — never from anything a caller sends. agentCwd throws (refuses by
// name) rather than falling back to any other path when the lane resolver
// says no.
const agentCwd = (key) => {
  const dir = laneCwd('agents', key.split(':')[1]);
  if (!dir) throw new Error('cwd refused: unknown agent lane');
  return dir;
};
// key -> { runId, startedAt, resetDuring } while a run is in flight. Presence
// IS the lock: a second ask for the same key is refused ('busy'), never queued
// — the caller retries, so nothing silently piles up behind a long turn.
const agentInFlight = new Map();
// D7: carl.ask has no per-key slot (every ask gets its own `carl:<id>` key),
// so nothing capped how many concurrent `claude.exe` children it could spawn.
// Presence in this Set (keyed by the same `carl:<id>` runner key) is the
// live-count source; the cap check lives in bridge/lib/ask-cap.js.
const carlInFlight = new Set();
const CARL_ASK_CAP = Math.max(1, Number(cfg.carlAskCap) > 0 ? Number(cfg.carlAskCap) : askCap.DEFAULT_CAP);
// key -> promise. Serialises the bookkeeping writes so two finishes on
// different keys can't interleave a save of the same file.
const agentChain = new Map();
function agentSerial(key, fn) {
  const prev = agentChain.get(key) || Promise.resolve();
  const next = prev.then(() => fn()).catch((e) => console.error('[agent-session]', key, (e && e.message) || e));
  agentChain.set(key, next);
  next.then(() => { if (agentChain.get(key) === next) agentChain.delete(key); });
  return next;
}
const agentRec = (key) => {
  if (!agentSessions[key] || typeof agentSessions[key] !== 'object') {
    agentSessions[key] = { claudeSessionId: null, cwd: agentCwd(key), created: Date.now(), lastUsed: null, runs: 0 };
  }
  return agentSessions[key];
};

const gatewayRelay = cfg.gatewayRelay === false ? null : require('./lib/gateway-relay').createGatewayRelay({
  stateDir: cfg.gatewayStateDir, marksDir: path.join(DATA, 'gateway-relay'), machine: cfg.machine,
  hubUrl: (cfg.hubUrl && /^https?:\/\//.test(cfg.hubUrl) ? cfg.hubUrl.replace(/\/+$/, '') : ''),
  log: (l) => console.log(l),
});
if (gatewayRelay) gatewayRelay.start();

// Process restart = every child runner is dead. Ghost _active* / hang flags from
// a prior process (or a mid-turn kill) would lie to the UI and burn the hang
// ladder before the next real quiet stretch. Wipe them once at boot — and (S3)
// _bgFollowUp, wrapState:'wrapping' and rolling:true too: only a live process
// clears those, so a restart used to strand the card busy / "saving…" forever.
// The rule lives in lib/boot-clean.js (tested there).
(() => {
  const n = bootClean.cleanBootMarkers(sessions);
  if (n) {
    try { saveSessions(); } catch {}
    console.log(`[bridge] boot: cleared ghost hang/active markers on ${n} session(s)`);
  }
})();

// Default HELM for new sessions: GPT (Codex / ChatGPT) or XAI (Grok) when available —
// Claude is still pickable per-session, but after the 2026-07 Anthropic wall we
// never strand new work on a depleted Claude quota by default.
const DEFAULT_PROVIDER =
  (cfg.defaultProvider && claude.PROVIDERS[cfg.defaultProvider] && claude.available(cfg.defaultProvider))
    ? cfg.defaultProvider
    : (claude.available('codex') ? 'codex'
      : (claude.available('grok') ? 'grok'
        : (claude.available('antigravity') ? 'antigravity'
          : (claude.available('opencode') ? 'opencode' : 'codex'))));

// Default auto-fallback when the helm hits a usage wall.
// First hop is Codex (flat-rate ChatGPT), then Grok or Antigravity (flat-rate agentic Gemini).
// Overridable per-machine via config.json.defaultFallback and per-session via the ⋯ menu.
const DEFAULT_FALLBACK =
  (cfg.defaultFallback && claude.PROVIDERS[cfg.defaultFallback]) ? cfg.defaultFallback
  : (claude.available('codex') ? 'codex'
    : (claude.available('grok') ? 'grok'
      : (claude.available('antigravity') ? 'antigravity' : null)));

// Ordered failover CHAIN after the session's own fallback (Lenny 2026-07-18/19):
//   GPT (Codex) → XAI (Grok) → Anti-Gravity (Gemini flat-rate) → OpenCode-free
// Metered Gemini-API stays off the silent walk (money-guard); Antigravity is the
// Gemini lane. Overridable via config.json.failoverOrder.
// 'local' (Ollama+Qwen) REMOVED from the automatic chain 2026-08-17 (Lenny) and
// from the bridge entirely 2026-09-18 (Ollama uninstalled from Workstation):
// it costs no money but loads a multi-GB model into RAM, and auto-entering it
// wedged the whole machine twice in one day. It is still fully usable — you
// just have to pick it deliberately, and the UI confirms first. Trade-off
// accepted knowingly: the old "the chat never dies" offline floor is gone, so
// with everything else walled a turn now ERRORS instead of silently loading a
// model. An explicit failure beats an unusable machine.
// C2 (slice 9): the default was a fourth hand-typed copy of this list — now
// the one shared default (bridge/lib/failover-order.js), which
// provider-policy.js's SUB_ORDER also derives from.
const FAILOVER_ORDER =
  (Array.isArray(cfg.failoverOrder) && cfg.failoverOrder.length) ? cfg.failoverOrder
  : require('./lib/failover-order').DEFAULT_FAILOVER_ORDER;
let sharedGlobalPolicy = null;
async function syncSharedDefaults(){
  const p=await gatePolicyClient.resolve({workload:'build-sessions',adapters:['anthropic','anthropiccredits','codex','muse','grok','antigravity','opencode']});
  providerPolicy.syncShared(p);sharedGlobalPolicy=p;
  // The subscription Claude lane has its own gate and is never a silent rung.
  // The prepaid-credits lane is (Lenny 2026-10-27), behind claudeLaneOk().
  FAILOVER_ORDER.splice(0,FAILOVER_ORDER.length,...[...new Set(withCreditsRung(p).rungs.map(r=>r.provider))].filter(id=>id!=='anthropiccredits'));
  return p;
}
// Lenny 2026-10-27: "bring them all back to the paid API through the Claude
// subscription window". Every flat-rate lane was capped, Workstation's Claude login
// is a prepaid API org (so the `anthropic` meter refuses), and the hub policy
// has no rung for `anthropiccredits` (so a card pinned to it silently fell
// through to the capped lanes). The credits lane now rides every shared plan
// right behind Claude, or first when the plan pins it.
function withCreditsRung(plan){
  if(!plan||!Array.isArray(plan.rungs)||plan.rungs.some(r=>r.provider==='anthropiccredits'))return plan;
  const i=plan.rungs.findIndex(r=>r.provider==='anthropic');
  if(i<0&&plan.pin!=='anthropiccredits')return plan;
  const rung={...(i>=0?plan.rungs[i]:{model:'sonnet'}),provider:'anthropiccredits'};
  const rungs=[...plan.rungs];
  if(plan.pin==='anthropiccredits')rungs.unshift(rung);else rungs.splice(i+1,0,rung);
  return {...plan,rungs};
}
// The credits meter is a balance check, not a usage window, so it needs no
// 60-second freshness: a readable prepaid org with extra usage off and no
// "credit balance too low" wall is enough. Anything else uses the strict gate.
function claudeLaneOk(p){
  const meter=claude.usageCheck.lastFor(p);
  if(p!=='anthropiccredits')return claude.usageCheck.canUseClaudeSubscription(meter);
  claude.usageCheck.refresh(p,usageCheckOpts()).catch(()=>{});
  return !!(meter&&!meter.error&&meter.capped===false&&meter.extraUsage===false);
}
setTimeout(()=>syncSharedDefaults().catch(e=>console.warn('[shared-policy]',e.message)),1000);
setInterval(()=>syncSharedDefaults().catch(e=>console.warn('[shared-policy]',e.message)),60000);

// USAGE DIET pt.2 (v1.9.0): default Claude model for NEW Mothership sessions.
// Opus/Fable burn ~5x the subscription weight of Sonnet, and most phone-side
// work doesn't need them. Opus stays one tap away (per-session model picker /
// Settings). Overridable via config.json.claudeDefaultModel; set to "" to
// restore the old inherit-the-CLI-default behavior.
// v1.9.29: an explicit id, not the floating `sonnet` alias, so the card shows
// the model it runs (the alias resolved to claude-sonnet-5 on 2026-09-23).
const CLAUDE_DEFAULT_MODEL =
  cfg.claudeDefaultModel !== undefined ? (cfg.claudeDefaultModel || null) : 'claude-sonnet-5';

// Home helm for WALK-UP (v1.8.5 / money-guard 2026-08-11):
// Failover only walks DOWN the free chain (Grok → Antigravity → opencode → local).
// preferred = where the session wants to live for walk-UP after a lower pilot.
// Default home is GROK (flat SuperGrok), NOT Claude — Claude Max plan can sit
// at 100% while "usage credits" still accept calls and burn real $, so auto
// return to anthropic was spending money every day. Claude stays fully pickable
// per-session (manual helm). Overridable via config.json.preferredProvider.
const PREFERRED_PROVIDER =
  (cfg.preferredProvider && claude.PROVIDERS[cfg.preferredProvider])
    ? cfg.preferredProvider
    : (claude.available('grok') ? 'grok' : DEFAULT_PROVIDER);
// After a usage wall on preferred, don't thrash every message (try → wall →
// handoff). Cooldown then probes again so restored free-helm usage is picked up.
const WALKUP_COOLDOWN_MS = Math.max(
  60_000,
  Number(cfg.walkUpCooldownMs) > 0 ? Number(cfg.walkUpCooldownMs) : 10 * 60 * 1000,
);
// Providers that must NEVER receive automatic walk-UP / auto handoff (manual
// helm pick only). Claude: plan wall + usage-credits = "available" but bills $.
// Metered API providers are already excluded from silent failover; block both
// walk-up AND any auto switch TO them (money-guard belt).
// 2026-11-06 (Lenny): Claude's SUBSCRIPTION lane may be an automatic rung again. Extra usage is off on his account.
// The prepaid credits lane stays out of automatic failover (it bills per use), and so do the metered APIs.
const NO_AUTO_WALKUP = new Set(['openai', 'gemini', 'anthropiccredits']);

function isAutoForbidden(provider) {
  if (!provider || !claude.PROVIDERS[provider]) return true;
  if (NO_AUTO_WALKUP.has(provider)) return true;
  try { if (providerPolicy.isKilled(provider)) return true; } catch { /* policy file optional */ }
  try {
    const m = claude.meta(provider);
    // metered = costs money · heavy = costs the machine (loads a multi-GB
    // local model). Both are manual-pick-only; this is the belt to
    // FAILOVER_ORDER's braces, so removing 'local' from the list AND this
    // guard both have to be undone before it can be entered automatically.
    if (m.metered || m.heavy) return true;
  } catch { /* treat unknown as forbidden */ }
  return false;
}

/** First available free/flat helm: preferred (if free) then FAILOVER_ORDER. */
// A brain that just returned a usage wall or a 402. Auto walk skips it until
// the timer; a manual helm pick does not. Empty at boot, so migrations are unchanged.
const providerWallUntil = new Map();
// 1.9.122: a FIRM wall is the vendor's own stated reset time (or a meter that
// confirmed the cap with its reset). The 5-minute re-check cannot release it:
// the credits lane's profile meter can't see the Console spend limit, so it
// said "usage left" and the bridge re-tried a dead lane all day (10-28). Walls
// persist across restarts, so a recycle no longer re-tests every capped brain.
const firmWalls = new Set();
let wallsCleared = false;
const WALLS_FILE = path.join(__dirname, 'data', 'provider-walls.json');
function saveWalls() {
  try {
    const out = {};
    for (const [p, until] of providerWallUntil) if (until > Date.now()) out[p] = { until, firm: firmWalls.has(p) };
    fs.writeFileSync(WALLS_FILE + '.tmp', JSON.stringify(out));
    fs.renameSync(WALLS_FILE + '.tmp', WALLS_FILE);
  } catch (e) { console.warn('[bridge] walls not saved:', e.message); }
}
try {
  const saved = JSON.parse(fs.readFileSync(WALLS_FILE, 'utf8'));
  for (const [p0, w] of Object.entries(saved || {})) {
    const p = p0 === 'antigravity' ? 'antigravity:gemini' : p0;
    if (w && w.until > Date.now()) { providerWallUntil.set(p, w.until); if (w.firm) firmWalls.add(p); }
  }
  if (providerWallUntil.size) console.log(`[bridge] walls restored: ${[...providerWallUntil].map(([p, u]) => `${p} until ${new Date(u).toISOString()}${firmWalls.has(p) ? ' (firm)' : ''}`).join(', ')}`);
} catch { /* first boot: no file */ }
// Antigravity quota is per model group (lib/agy-meter groupFor): a Gemini cap must not wall
// Claude/GPT-OSS on the same login. Walls for it are keyed 'antigravity:gemini' / 'antigravity:3p';
// every other provider keeps its plain provider key.
const AGY_WALL_GROUPS = ['gemini', '3p'];
function agyGroup(model) { return /^(claude[- ]|gpt-oss[- ])/i.test(String(model || '')) ? '3p' : 'gemini'; }
function wallKey(provider, model) { return provider === 'antigravity' ? 'antigravity:' + agyGroup(model) : provider; }
function wallKeysFor(provider, model) {
  if (provider !== 'antigravity') return [provider];
  return model ? [wallKey(provider, model)] : AGY_WALL_GROUPS.map(g => 'antigravity:' + g);
}
function clearWall(provider, model) {
  const keys = String(provider).includes(':') ? [provider] : wallKeysFor(provider, model);
  let any = false;
  for (const k of keys) if (providerWallUntil.delete(k)) { firmWalls.delete(k); any = true; }
  if (!any) return;
  saveWalls();
  wallsCleared = true; // the queue pump retries held requests at once
}
// With a model, Antigravity is walled only for that model's group; without one it is walled
// only when every group is (so the provider is still reachable while any group has room).
function providerWalled(provider, model) {
  const keys = wallKeysFor(provider, model);
  let live = 0;
  for (const k of keys) {
    const until = providerWallUntil.get(k) || 0;
    if (!until) continue;
    if (Date.now() >= until) { clearWall(k); continue; }
    live++;
  }
  return provider === 'antigravity' && !model ? live === keys.length : live > 0;
}
function noteProviderWall(rawProvider, ms, { firm = false, model } = {}) {
  if (!rawProvider || !(ms > 0)) return;
  const provider = String(rawProvider).includes(':') ? rawProvider : wallKey(rawProvider, model);
  const until = Date.now() + ms;
  const prev = providerWallUntil.get(provider) || 0;
  if (until > prev) providerWallUntil.set(provider, until);
  if (firm) firmWalls.add(provider);
  saveWalls();
  console.log(`[bridge] wall ${provider} until ${new Date(Math.max(until, prev)).toISOString()}${firm ? ' (vendor-stated)' : ''}`);
}
// Remember the helm that just failed so the chain cannot walk back onto it,
// and park a quota/402 wall so the next message does not open on it either.
function rememberHelmWall(s, provider, error, wallMs, opts) {
  if (!s) return;
  s._foTried = s._foTried || [];
  if (provider && !s._foTried.includes(provider)) s._foTried.push(provider);
  noteProviderWall(provider, wallMs != null ? wallMs : turnErrors.wallMsFor(error), opts);
}

// v1.9.29: options every usage check needs (the runners' exe resolvers and the
// probe models). Kept here so the done-handler and the re-check share them.
function usageCheckOpts({ antigravityModel } = {}) {
  return {
    ...claude.runnerResolvers,
    models: {
      // Antigravity quota is per model group, so a probe names the model it is judging.
      antigravity: antigravityModel || claude.PROVIDERS.antigravity.cfg.defaultModel,
      opencode: claude.PROVIDERS.opencode.cfg.defaultModel,
    },
  };
}

// A walled brain is re-checked against its meter (or a tiny probe) every
// 5 min and released the moment the vendor says there is usage — not when a
// card's timer guesses. This is how a card comes HOME on evidence.
const WALL_RECHECK_MS = 5 * 60 * 1000;
(() => {
  const t = setInterval(() => {
    for (const [provider] of providerWallUntil) {
      if (!providerWalled(provider)) continue; // expired on its own
      const [baseProvider, grp] = String(provider).split(':');
      const probeOpts = grp ? usageCheckOpts({ antigravityModel: grp === '3p' ? 'claude-sonnet-5-5-medium' : undefined }) : usageCheckOpts();
      claude.usageCheck.check(baseProvider, probeOpts).then((u) => {
        // A firm wall (the vendor's own time) yields only to a meter with real
        // numbers: the credits lane's profile read has none and said "usage
        // left" all day (10-28), while Codex's plan change to "go" opened a
        // fresh window days before its old stated reset.
        const realRoom = [u.pct5h, u.pct7d].some(Number.isFinite);
        if (u.capped === false && (!firmWalls.has(provider) || realRoom)) {
          clearWall(provider);
          console.log(`[usage] ${provider}: wall released — ${u.source} says usage left${u.pct5h != null ? ` (5h ${u.pct5h}%, 7d ${u.pct7d}%)` : ''}`);
        } else if (u.capped === true && u.resetsAt && u.resetsAt > Date.now()) {
          noteProviderWall(provider, u.resetsAt - Date.now(), { firm: true });
        }
      }).catch(() => {});
    }
  }, WALL_RECHECK_MS);
  if (t.unref) t.unref();
})();

function pickFreeHelm(prefer) {
  const order = [];
  if (prefer && !isAutoForbidden(prefer)) order.push(prefer);
  for (const p of FAILOVER_ORDER) {
    if (p && !order.includes(p)) order.push(p);
  }
  for (const p of order) {
    if (isAutoForbidden(p)) continue;
    if (providerWalled(p)) continue;
    if (claude.available(p)) return p;
  }
  return null;
}

// One-time migration: apply the default fallback to every existing session that
// has none set, so the "never hit a wall" preference covers the sessions that
// predate this feature. Guarded by a sentinel so a fallback the user later
// clears isn't silently re-armed on the next boot.
(() => {
  const marker = path.join(DATA, '.fallback-default-applied');
  if (!DEFAULT_FALLBACK || fs.existsSync(marker)) return;
  let n = 0;
  for (const s of Object.values(sessions)) if (!s.fallback) { s.fallback = DEFAULT_FALLBACK; n++; }
  if (n) saveSessions();
  try { fs.writeFileSync(marker, `applied ${DEFAULT_FALLBACK} to ${n} sessions\n`); } catch {}
})();

// One-time: arm s.preferred on existing cards so walk-up has a home.
// Multi-part / stateful forever-chats default home → PREFERRED_PROVIDER (Grok).
// Brand-new single-part cards keep current provider as preferred (no surprise
// jump off an intentional desk).
(() => {
  const marker = path.join(DATA, '.preferred-v185');
  if (fs.existsSync(marker)) return;
  let n = 0;
  for (const s of Object.values(sessions)) {
    if (!s || s.archived || s.preferred) continue;
    const forever = (s.part && s.part > 1) || !!s.persistentState
      || (Array.isArray(s._foTried) && s._foTried.length);
    s.preferred = forever ? PREFERRED_PROVIDER : (s.provider || PREFERRED_PROVIDER);
    n++;
  }
  if (n) saveSessions();
  try {
    fs.writeFileSync(marker,
      `preferred-v185: set preferred on ${n} sessions (home=${PREFERRED_PROVIDER})\n`);
  } catch {}
  console.log(`[mothership] preferred-v185: ${n} sessions → preferred home armed`);
})();

// Money-guard (2026-08-11): rehome sessions that still preferred Claude from the
// v1.8.5 migration / old preferredProvider=anthropic config. Auto walk-up was
// bouncing Grok desks back to Claude and burning usage credits while Max plan
// sat at 100%. Does NOT force-switch the live helm — only the walk-up target.
// Manual Claude pick still sets preferred=anthropic for that card (and walk-up
// still refuses auto-return to Claude — see maybeWalkUp).
(() => {
  const marker = path.join(DATA, '.preferred-v186-grok-home');
  if (fs.existsSync(marker)) return;
  let n = 0;
  const home = claude.available('grok') ? 'grok' : PREFERRED_PROVIDER;
  for (const s of Object.values(sessions)) {
    if (!s || s.archived) continue;
    if (s.preferred !== 'anthropic') continue;
    s.preferred = home;
    // Clear wall stamp so we don't keep a stale Claude-wall timer.
    if (s._preferredWallAt) s._preferredWallAt = null;
    n++;
  }
  if (n) saveSessions();
  try {
    fs.writeFileSync(marker,
      `preferred-v186: rehomed ${n} sessions preferred anthropic → ${home} (no auto walk-up to Claude)\n`);
  } catch {}
  console.log(`[mothership] preferred-v186: ${n} sessions preferred → ${home}`);
})();

// GPT parity v1.9.25: Codex reads AGENTS.md, every other helm reads CLAUDE.md.
// Mirror the house rules into ~/.codex/AGENTS.md at boot and hourly so GPT is
// never the one brain running on defaults. Hand-written notes are preserved.
(() => {
  const run = () => agentsMdSync.sync().then(
    (r) => { if (r.wrote) console.log(`[agents-md] mirrored CLAUDE.md → ~/.codex/AGENTS.md (${r.bytes} bytes)`);
      else if (!r.ok) console.log(`[agents-md] skipped: ${r.reason}`); },
    (e) => console.log(`[agents-md] failed: ${e.message}`),
  );
  setImmediate(run);
  const t = setInterval(run, 60 * 60 * 1000);
  if (t.unref) t.unref();
})();

// Repo-guard v1.9.25: a session whose repo is a TITLE, not a path ("STAGE
// ANIMATION"), spawned every helm with a cwd that does not exist → ENOENT
// naming the exe. normalizeRepo refuses these now; existing cards are repaired
// here to home, which is the full memory bank they wanted in the first place.
(() => {
  const marker = path.join(DATA, '.repo-guard-v1925');
  if (fs.existsSync(marker)) return;
  const home = process.env.USERPROFILE || 'C:\\';
  let n = 0;
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || !s.repo) continue;
    const fixed = normalizeRepo(s.repo);
    if (fixed === s.repo) continue;
    console.log(`[repo-guard] ${key}: repo ${JSON.stringify(s.repo)} → ${fixed}${fixed === home ? ' (not a path)' : ''}`);
    s.repo = fixed;
    n++;
  }
  if (n) saveSessions();
  try { fs.writeFileSync(marker, `repo-guard-v1925: repaired ${n} session(s) ${new Date().toISOString()}\n`); } catch {}
  if (n) console.log(`[mothership] repo-guard: ${n} session(s) had a non-path repo → home`);
})();

// Opus 5 id v1.9.26: the picker stored "opus-5". Claude Code rejects that
// string on every turn. The real flag is claude-opus-5. The runner also maps
// it at spawn, so a phone that still sends the short name works before this
// rewrite is visible.
(() => {
  const marker = path.join(DATA, '.opus5-model-v1926');
  if (fs.existsSync(marker)) return;
  let n = 0;
  for (const s of Object.values(sessions)) {
    if (!s || !s.model) continue;
    const fixed = turnErrors.canonicalClaudeModel(s.model);
    if (fixed === s.model) continue;
    s.model = fixed;
    n++;
  }
  if (n) saveSessions();
  try { fs.writeFileSync(marker, `opus5-model-v1926: rewrote ${n} session model(s) ${new Date().toISOString()}\n`); } catch {}
  if (n) console.log(`[mothership] opus-5 model id: rewrote ${n} session(s) to claude-opus-5`);
})();

// Model family v1.9.28: the phone sent its Claude default (ms_model) on every
// message AND on session.create, so Grok/Codex/Antigravity cards carry a
// Claude id they can never run (56 ledger rows say "opus-5" on Grok/agy).
// Clear a model that does not belong to the card's own brain; the runner's
// default takes over and the picker shows the truth.
(() => {
  const marker = path.join(DATA, '.model-family-v1928');
  if (fs.existsSync(marker)) return;
  let n = 0;
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || !s.model) continue;
    const prov = s.provider || DEFAULT_PROVIDER;
    if (turnModel.fitsProvider(s.model, prov)) continue;
    console.log(`[model-family] ${key}: ${JSON.stringify(s.model)} does not belong to ${prov} → cleared`);
    s.model = null;
    n++;
  }
  if (n) saveSessions();
  try { fs.writeFileSync(marker, `model-family-v1928: cleared ${n} foreign model id(s) ${new Date().toISOString()}\n`); } catch {}
  if (n) console.log(`[mothership] model-family: cleared ${n} foreign model id(s)`);
})();

// Claude alias pin v1.9.29: `opus` / `sonnet` / `haiku` / `opus[1m]` float with
// the CLI (opus meant Opus 4.8 in August, Opus 5.5 today). Pin every Claude
// card to the explicit id its alias resolves to right now, so the picker can
// name what runs and a CLI update cannot silently move a card.
(() => {
  const marker = path.join(DATA, '.claude-alias-v1929');
  if (fs.existsSync(marker)) return;
  let n = 0;
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || !s.model || (s.provider || DEFAULT_PROVIDER) !== 'anthropic') continue;
    const fixed = turnErrors.canonicalClaudeModel(s.model);
    if (fixed === s.model) continue;
    console.log(`[claude-alias] ${key}: ${JSON.stringify(s.model)} → ${fixed}`);
    s.model = fixed;
    n++;
  }
  if (n) saveSessions();
  try { fs.writeFileSync(marker, `claude-alias-v1929: pinned ${n} card(s) ${new Date().toISOString()}\n`); } catch {}
  if (n) console.log(`[mothership] claude-alias: pinned ${n} card(s) to explicit ids`);
})();

// Money-guard v187: v186 only moved preferred home; cards left LIVE on Claude
// (old walk-up) still billed on the next send until walk-up ran. Force live helm
// onto free chain when home is free. Intentional Claude home (preferred=anthropic
// after a manual pick) is left alone.
(() => {
  const marker = path.join(DATA, '.money-guard-v187-leave-claude');
  if (fs.existsSync(marker)) return;
  let n = 0;
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || s.archived) continue;
    const cur = s.provider || DEFAULT_PROVIDER;
    if (!isAutoForbidden(cur)) continue;
    const pref = (s.preferred && claude.PROVIDERS[s.preferred]) ? s.preferred : PREFERRED_PROVIDER;
    // Manual Claude desk — do not yank the helm at boot.
    if (isAutoForbidden(pref)) continue;
    const target = pickFreeHelm(pref);
    if (!target || target === cur) continue;
    try {
      appendTranscript(key, {
        role: 'handoff', from: cur, to: target, auto: true,
        reason: 'money-guard-v187', ts: Date.now(),
      });
    } catch {}
    s.provider = target;
    s.claudeSessionId = null;
    s.handoff = true;
    s.auth = null;
    if (s.model && /opus|sonnet|haiku|claude|fable/i.test(String(s.model))) s.model = null;
    if (!s.fallback || s.fallback === target || isAutoForbidden(s.fallback)) {
      s.fallback = (DEFAULT_FALLBACK && DEFAULT_FALLBACK !== target) ? DEFAULT_FALLBACK
        : (FAILOVER_ORDER.find((p) => p !== target && claude.available(p) && !isAutoForbidden(p)) || null);
    }
    n++;
  }
  if (n) saveSessions();
  try {
    fs.writeFileSync(marker,
      `money-guard-v187: left Claude live helm on ${n} sessions (home free → free chain)\n`);
  } catch {}
  console.log(`[mothership] money-guard-v187: ${n} sessions live helm off Claude`);
})();

// Money-guard v188 (2026-08-11): rehome preferred=Claude/metered → free home on
// EVERY card (live + archived). Archived desks still preferred anthropic from
// the old Claude-default era; unarchive used to walk-up straight onto Claude
// Max + usage credits (no wall error — silent $ burn). Live free-home cards
// also leave any stranded billable helm. Manual Claude pick after boot still
// works (sets preferred again). Includes archived so the next unarchive is safe.
(() => {
  const marker = path.join(DATA, '.money-guard-v188b-rehome-all');
  if (fs.existsSync(marker)) return;
  const home = pickFreeHelm(PREFERRED_PROVIDER) || (claude.available('grok') ? 'grok' : PREFERRED_PROVIDER);
  let nPref = 0;
  let nLive = 0;
  let nFb = 0;
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || typeof s !== 'object') continue;
    let dirty = false;
    // Rehome preferred Claude/metered → free home (live AND archived).
    if (s.preferred === 'anthropic' || (s.preferred && isAutoForbidden(s.preferred))) {
      if (s.preferred !== home) {
        s.preferred = home;
        if (s._preferredWallAt) s._preferredWallAt = null;
        nPref++;
        dirty = true;
      }
    }
    // Billable fallback → free chain only.
    if (s.fallback && isAutoForbidden(s.fallback)) {
      s.fallback = (DEFAULT_FALLBACK && !isAutoForbidden(DEFAULT_FALLBACK) && DEFAULT_FALLBACK !== (s.provider || home))
        ? DEFAULT_FALLBACK
        : (FAILOVER_ORDER.find((p) => p !== (s.provider || home) && claude.available(p) && !isAutoForbidden(p)) || null);
      nFb++;
      dirty = true;
    }
    // Leave live billable helm (skip archived — not running).
    if (!s.archived) {
      const cur = s.provider || DEFAULT_PROVIDER;
      if (isAutoForbidden(cur)) {
        const target = pickFreeHelm(s.preferred || home) || home;
        if (target && target !== cur) {
          try {
            appendTranscript(key, {
              role: 'handoff', from: cur, to: target, auto: true,
              reason: 'money-guard-v188', ts: Date.now(),
            });
          } catch {}
          s.provider = target;
          s.claudeSessionId = null;
          s.handoff = true;
          s.auth = null;
          if (s.model && /opus|sonnet|haiku|claude|fable/i.test(String(s.model))) s.model = null;
          nLive++;
          dirty = true;
        }
      }
    }
    if (dirty && !s.fallback) {
      s.fallback = (DEFAULT_FALLBACK && DEFAULT_FALLBACK !== (s.provider || home) && !isAutoForbidden(DEFAULT_FALLBACK))
        ? DEFAULT_FALLBACK
        : (FAILOVER_ORDER.find((p) => p !== (s.provider || home) && claude.available(p) && !isAutoForbidden(p)) || null);
    }
  }
  if (nPref || nLive || nFb) saveSessions();
  try {
    fs.writeFileSync(marker,
      `money-guard-v188b: preferred rehomed ${nPref}; fallbacks ${nFb}; live left Claude ${nLive} → ${home}\n`);
  } catch {}
  console.log(`[mothership] money-guard-v188b: preferred→${home} on ${nPref}; fb ${nFb}; live off Claude ${nLive}`);
})();

function appendTranscript(key, entry) {
  try { fs.appendFileSync(path.join(TRANSCRIPTS, `${key}.jsonl`), JSON.stringify(entry) + '\n'); } catch {}
}

// ── RESUME-PRIME migration (v1.7.6) ──────────────────────────────────────
// After a Claude quota wall / bridge bounce, multi-part sessions were left as:
//   provider=grok, claudeSessionId=null, handoff=false
// → next message started a EMPTY Grok session (no transcript, no state).
// That silently killed 14–16-part forever-chats. This migration + the permanent
// startRun re-prime rule below make that impossible: every live card is forced
// onto Grok with handoff=true so the next user message re-primes from the
// Mothership transcript + persistentState. Transcripts on disk are never touched.
(() => {
  const marker = path.join(DATA, '.resume-prime-v176');
  if (fs.existsSync(marker)) return;
  let n = 0;
  const target = claude.available('grok') ? 'grok' : DEFAULT_PROVIDER;
  const fb = (DEFAULT_FALLBACK && DEFAULT_FALLBACK !== target) ? DEFAULT_FALLBACK
    : (claude.available('antigravity') ? 'antigravity'
      : (claude.available('opencode') ? 'opencode' : null));
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || s.archived) continue;
    const from = s.provider || DEFAULT_PROVIDER;
    const needsPrime =
      from !== target
      || !s.claudeSessionId
      || s.handoff
      || (s.part && s.part > 1)
      || !!s.persistentState
      || (Array.isArray(s._foTried) && s._foTried.length);
    if (!needsPrime && from === target) {
      if (!s.fallback || s.fallback === target) s.fallback = fb;
      continue;
    }
    if (from !== target) {
      try {
        appendTranscript(key, {
          role: 'handoff', from, to: target, auto: true,
          reason: 'resume-prime-v176', ts: Date.now(),
        });
      } catch {}
    }
    s.provider = target;
    s.claudeSessionId = null; // next send re-primes; never lose the card
    s.handoff = true;         // startRun injects state + verbatim tail
    s.auth = null;
    s.rolling = false;
    s._foTried = [];
    s._resumeRetried = false;
    // Claude model names (opus[1m] etc.) are meaningless on Grok/agy — clear so
    // the runner picks its own default. User can re-set per-session later.
    if (s.model && /opus|sonnet|haiku|claude|fable/i.test(String(s.model))) s.model = null;
    s.fallback = fb;
    n++;
  }
  if (n) saveSessions();
  try {
    fs.writeFileSync(marker,
      `resume-prime-v176: primed ${n} sessions onto ${target} (fallback=${fb || 'none'})\n`);
  } catch {}
  console.log(`[mothership] resume-prime-v176: ${n} sessions → ${target}, handoff re-prime armed`);
})();
// Reads only the tail bytes needed for `limit` lines instead of the whole file.
// Grows backward in 64KB steps until it has passed `limit` newlines (or hit
// byte 0), concatenating raw Buffers BEFORE decoding so a multibyte UTF-8
// character split across a chunk boundary never gets mangled. Some forever-chat
// transcripts run 1MB+; readTranscript() used to load and JSON.parse the ENTIRE
// file on every session open AND for every session during boot rehydrate —
// synchronous main-thread work at the exact moments the bridge most needs its
// event loop free to answer the WS heartbeat (2026-08-14/15).
function tailLines(filePath, limit, maxBytes = Infinity) {
  const CHUNK = 65_536;
  let fd;
  try { fd = fs.openSync(filePath, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    let position = size;
    let newlineCount = 0;
    let bytesRead = 0;
    const bufs = [];
    while (position > 0 && newlineCount <= limit && bytesRead < maxBytes) {
      const readSize = Math.min(CHUNK, position, maxBytes - bytesRead);
      bytesRead += readSize;
      position -= readSize;
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, position);
      for (let i = 0; i < buf.length; i++) if (buf[i] === 10) newlineCount++;
      bufs.unshift(buf);
    }
    let lines = Buffer.concat(bufs).toString('utf8').split('\n');
    // position > 0 means we stopped mid-file — the first entry is a partial
    // line from before our window, not a real record. Drop it.
    if (position > 0) lines = lines.slice(1);
    return lines.filter(Boolean);
  } catch {
    return [];
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}
function readTranscript(key, limit = 200) {
  try {
    const lines = tailLines(path.join(TRANSCRIPTS, `${key}.jsonl`), limit);
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean).slice(-limit);
  } catch { return []; }
}

// The workers CARL spawned himself (lib/fleet/carl-workers.js): he may close
// them without Lenny's words and change their model. Required inside a net: a
// broken file costs only that (CARL then owns nothing — fail closed).
let carlWorkers = null;
try {
  carlWorkers = require('./lib/fleet/carl-workers').createCarlWorkers({
    file: path.join(DATA, 'fleet', 'carl-workers.json'), log: (line) => console.log(line),
    // The live card's own creation stamp: ownership is of that instance only.
    instanceOf: (id) => (id && id.lane === 'card' && sessions[id.key] ? sessions[id.key].created : null),
  });
} catch (e) { console.warn(`[fleet] carl-workers OFF: ${e.message}`); }
const fleetCards = require('./lib/fleet/cards').createCardReader({
  sessions: () => [...Object.values(sessions).filter((s) => !RETIRED_DESK_KEYS.has(s.key))], busy: isSessionBusy, machineId: cfg.machine,
  carlOwned: (key) => !!(carlWorkers && carlWorkers.owns({ lane: 'card', key })),
  readTranscript: (key, limit) => {
    // Only a known in-memory key reaches this reader; malformed/missing
    // transcript data is named rather than reported as an empty success.
    if (!/^[a-zA-Z0-9_.-]+$/.test(key) || key === '.' || key === '..') throw new Error('invalid card key');
    const file = path.join(TRANSCRIPTS, `${key}.jsonl`);
    if (!fs.existsSync(file)) return [];
    const raw = tailLines(file, limit, 512 * 1024).slice(-limit);
    if (!raw.length && fs.statSync(file).size) throw new Error('no complete readable rows in the latest 512 KB');
    return raw.map(line => JSON.parse(line));
  },
});

/* Verbatim recent transcript for priming a rolled-over session.
   Lenny's call (2026-07-17): carry the ACTUAL conversation forward, not a
   lossy <brief> summary. The raw turns are cheap ("we're not writing that
   much") and keep every detail the successor needs. Walk from newest back,
   accumulating real user/assistant turns until the char budget is hit, so
   it's the most-recent slice and can't grow without bound across parts. */
const ROLLOVER_TAIL_BUDGET = 140_000; // ~35k tokens of verbatim tail
function buildRolloverTranscript(key, budget = ROLLOVER_TAIL_BUDGET, currentPrompt) {
  // The prompt being sent is appended verbatim after the tail as "[The user's
  // newest message follows]" — never carry it twice (v1.9.19).
  const turns = primeHistory.withoutTrailingPrompt(readTranscript(key, 500), currentPrompt);
  const out = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    let line;
    if (t.role === 'user') line = `USER: ${(t.text || '').trim()}`;
    else if (t.role === 'assistant') line = `ASSISTANT: ${(t.text || '').trim()}`;
    else if (t.role === 'rollover') line = `— part ${t.part} —`;
    else continue;
    if (!line.slice(line.indexOf(' ') + 1)) continue; // skip empty turns
    used += line.length + 2;
    if (used > budget && out.length) break;
    out.push(line);
  }
  return out.reverse().join('\n\n');
}

/* Full-conversation index for re-prime after host restart / handoff.
   The verbatim tail only holds ~35k tokens of RECENT turns. Multi-part
   forever-chats (20–45 parts) drop older gates, URLs, and step lists —
   which is exactly how a restarted agent "forgets" mid-checklist details.
   Walk the ENTIRE jsonl once and build a compact map: every user headline
   + every absolute URL. Agent still uses recall.mjs for full turn bodies. */
const HISTORY_INDEX_BUDGET = 80_000;
const URL_RE = /https?:\/\/[^\s<>"'`)\]},]+/gi;
// Keyed by (key, budget, mtimeMs, size): a repeated re-prime burst (retries,
// flapping handoffs) used to re-walk the same multi-hundred-KB jsonl each
// time even when nothing had been appended since the last walk. Cache is
// invalidated automatically the instant the file's mtime/size changes — never
// serves a stale index, just skips the reparse when the file is unchanged.
const historyIndexCache = new Map();
function buildHistoryIndex(key, budget = HISTORY_INDEX_BUDGET) {
  const file = path.join(TRANSCRIPTS, `${key}.jsonl`);
  let st;
  try { st = fs.statSync(file); } catch { st = null; }
  const cacheKey = `${key}::${budget}`;
  if (st) {
    const cached = historyIndexCache.get(cacheKey);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.result;
  }
  const result = buildHistoryIndexUncached(key, budget);
  if (st) historyIndexCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}
function buildHistoryIndexUncached(key, budget) {
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(TRANSCRIPTS, `${key}.jsonl`), 'utf8').split('\n').filter(Boolean);
  } catch { return ''; }
  const urls = new Set();
  const byPart = new Map(); // part -> { users: string[], notes: string[] }
  let part = 1;
  let userN = 0;
  let asstN = 0;
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.role === 'rollover') { part = e.part || part + 1; continue; }
    if (e.role === 'handoff') {
      const bucket = byPart.get(part) || { users: [], notes: [] };
      bucket.notes.push(`handoff ${e.from || '?'}→${e.to || '?'}${e.auto ? ' (auto)' : ''}`);
      byPart.set(part, bucket);
      continue;
    }
    if ((e.role !== 'user' && e.role !== 'assistant') || !e.text) continue;
    const text = String(e.text);
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(text)) !== null) {
      const u = m[0].replace(/[.,;:!?)]+$/, '');
      if (u.length > 12 && u.length < 500) urls.add(u);
      if (urls.size >= 100) break;
    }
    if (e.role === 'user') {
      userN++;
      const head = text.replace(/\s+/g, ' ').trim().slice(0, 220);
      if (!head) continue;
      // Skip pure system rehydrate breadcrumbs so the index stays signal-dense.
      if (/^\[system rehydrate/i.test(head)) continue;
      const bucket = byPart.get(part) || { users: [], notes: [] };
      bucket.users.push(head);
      byPart.set(part, bucket);
    } else asstN++;
  }
  if (!userN && !urls.size) return '';
  const out = [];
  out.push(
    `FULL CONVERSATION INDEX — ${userN} user turns · ${asstN} assistant turns · ${Math.max(1, byPart.size)} part(s). `
    + `This is the MAP of the entire archive (not just the recent tail). `
    + `If a detail below is truncated, run recall.mjs — never invent or claim you forgot.`
  );
  if (urls.size) {
    out.push('');
    out.push('URLS (raw, copy-pasteable — every absolute link seen in this chat):');
    for (const u of urls) out.push(`  ${u}`);
  }
  const parts = [...byPart.keys()].sort((a, b) => a - b);
  const blocks = [];
  for (const p of parts) {
    const b = byPart.get(p);
    const lines2 = [`part ${p}:`];
    for (const n of b.notes) lines2.push(`  · ${n}`);
    let i = 0;
    for (const u of b.users) {
      i++;
      lines2.push(`  U${i}: ${u}`);
    }
    blocks.push(lines2.join('\n'));
  }
  // Prefer newer parts when over budget (oldest drop first).
  let used = out.join('\n').length;
  const kept = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const t = blocks[i];
    if (used + t.length + 2 > budget && kept.length) break;
    kept.push(t);
    used += t.length + 2;
  }
  kept.reverse();
  if (kept.length < blocks.length) {
    out.push('');
    out.push(`(index truncated: showing last ${kept.length}/${blocks.length} parts — older parts still on disk via recall.mjs)`);
  }
  if (kept.length) {
    out.push('');
    for (const t of kept) out.push(t);
  }
  return out.join('\n').slice(0, budget);
}

// USAGE DIET (v1.8.17): delta re-prime support. When a session returns to a
// provider whose native session id was stashed at switch-away time, we resume
// that native session and inject ONLY the turns that happened while another
// brain held the helm — instead of the full ~220k-char archive prime.
function transcriptLineCount(key) {
  // Byte-scan instead of decode+split+filter — same result (verified against
  // all 113 real transcripts byte-for-byte before shipping), no giant string/
  // array allocation for a number that's thrown away immediately.
  try {
    const buf = fs.readFileSync(path.join(TRANSCRIPTS, `${key}.jsonl`));
    let count = 0;
    let sawContent = false;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10 /* \n */) {
        if (sawContent) count++;
        sawContent = false;
      } else {
        sawContent = true;
      }
    }
    if (sawContent) count++; // trailing line with no final newline
    return count;
  } catch { return 0; }
}

const DELTA_PRIME_MAX = 60_000; // chars — a bigger missed slice falls back to the full re-prime
// Returns the missed-turns text ('' = nothing missed), or null = fall back to
// a full re-prime (unreadable file or slice over budget). currentPrompt (the
// user turn that triggered this run) is already in the jsonl — exclude its
// last occurrence so the model doesn't see it twice.
function buildDeltaTranscript(key, fromLine, currentPrompt) {
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(TRANSCRIPTS, `${key}.jsonl`), 'utf8').split('\n').filter(Boolean);
  } catch { return null; }
  const from = Math.max(0, Number(fromLine) || 0);
  if (from >= lines.length) return '';
  const entries = [];
  for (let i = from; i < lines.length; i++) {
    let t; try { t = JSON.parse(lines[i]); } catch { continue; }
    entries.push(t);
  }
  // Drop the trailing occurrence of the current user prompt (appended pre-run).
  if (currentPrompt) {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].role === 'user' && entries[i].text === currentPrompt) {
        entries.splice(i, 1);
        break;
      }
    }
  }
  const out = [];
  let used = 0;
  for (const t of entries) {
    let line;
    if (t.role === 'user' && t.text) line = `USER: ${String(t.text).trim()}`;
    else if (t.role === 'assistant' && t.text && t.ok !== false) {
      line = `ASSISTANT${t.provider ? ` (${t.provider})` : ''}: ${String(t.text).trim()}`;
    } else if (t.role === 'handoff') line = `— helm ${t.from || '?'} → ${t.to || '?'} —`;
    else continue;
    used += line.length + 2;
    if (used > DELTA_PRIME_MAX) return null; // too much missed — full re-prime is safer
    out.push(line);
  }
  return out.join('\n\n');
}

/* ---- usage ledger (v1.9.0) ----
   Every completed turn's token usage lands in data/usage.jsonl so the phone
   can SHOW the burn (Usage view). This is what made the 39.6k-token recap tax
   and the 640k-context sessions invisible for a month — never again. */
const USAGE_PATH = path.join(DATA, 'usage.jsonl');
const { usageRow } = require('./lib/usage-row');
function logUsage(key, provider, model, ev) {
  try {
    const row = usageRow(key, provider, model, ev);
    if (!row) return;
    // P3: rotate at write time (5 MB, .1 kept) so this file is bounded even
    // if nobody opens the Usage view for weeks — the old lazy-prune below
    // only ever fired on a read.
    rotate.appendRotating(USAGE_PATH, JSON.stringify(row) + '\n', { maxBytes: 5 * 1024 * 1024 });
  } catch { /* never let accounting break a turn */ }
}
function usageStats(days = 30) {
  let lines = [];
  try { lines = fs.readFileSync(USAGE_PATH, 'utf8').split('\n').filter(Boolean); } catch {}
  const cutoff = Date.now() - days * 86_400_000;
  const rows = [];
  for (const l of lines) { try { const r = JSON.parse(l); if (r && r.ts >= cutoff) rows.push(r); } catch {} }
  // Lazy prune: still here as a belt-and-braces backstop for anything the
  // write-time rotation above missed (e.g. a row written before this slice).
  try {
    if (lines.length > 50_000) fs.writeFileSync(USAGE_PATH, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  } catch {}
  const dayKey = (ts) => new Date(ts).toISOString().slice(0, 10);
  const byDay = {}; const byProvider = {}; const bySession = {};
  const empty = () => ({ turns: 0, tokens: 0, fresh: 0, cost: 0, unknownTurns: 0, turnMs: 0 });
  const add = (v, r, total, fresh, known) => {
    v.turns++;
    if (known) { v.tokens += total; v.fresh += fresh; } else v.unknownTurns++;
    v.turnMs += Number(r.turnMs) || 0;
    v.cost += Number(r.cost) || 0;
  };
  for (const r of rows) {
    const known = r.tokenKnown !== false && [r.in, r.cc, r.cr, r.out].some((n) => n != null);
    const total = (r.in || 0) + (r.cc || 0) + (r.cr || 0) + (r.out || 0);
    const fresh = (r.in || 0) + (r.cc || 0) + (r.out || 0); // cache reads are the cheap part
    const d = (byDay[dayKey(r.ts)] ||= {});
    const dp = (d[r.provider] ||= empty()); add(dp, r, total, fresh, known);
    const p = (byProvider[r.provider] ||= { ...empty(), byModel: {} }); add(p, r, total, fresh, known);
    const m = (p.byModel[r.model || 'unknown'] ||= { ...empty(), in: 0, cc: 0, cr: 0, out: 0, cachedSubset: 0, missingCacheBreakdown: 0 });
    add(m, r, total, fresh, known);
    if (known) {
      m.in += r.in || 0; m.cc += r.cc || 0; m.cr += r.cr || 0; m.out += r.out || 0;
      if ((r.provider === 'codex' || r.provider === 'openai') && r.cachedSubset == null) m.missingCacheBreakdown++;
      else m.cachedSubset += r.cachedSubset || 0;
    }
    const s = (bySession[r.key] ||= { ...empty(), provider: r.provider, ts: 0 });
    add(s, r, total, fresh, known);
    if (r.ts > s.ts) { s.ts = r.ts; s.provider = r.provider; }
  }
  const topSessions = Object.entries(bySession)
    .map(([k, v]) => ({ key: k, name: k === 'operator-carl' ? 'CARL' : sessions[k]?.name || k, archived: !!sessions[k]?.archived, ...v }))
    .sort((a, b) => b.tokens - a.tokens).slice(0, 12);
  return { days, byDay, byProvider, topSessions, rows: rows.length };
}

/* ---- recall search (v1.9.0) — recall.mjs logic, JSON shape for the phone ---- */
function recallSearch(key, query, { any = false, part = null, limit = 8, context = 1 } = {}) {
  let lines = [];
  try { lines = fs.readFileSync(path.join(TRANSCRIPTS, `${key}.jsonl`), 'utf8').split('\n').filter(Boolean); }
  catch { return { matches: [], totalTurns: 0, error: 'no transcript' }; }
  const turns = [];
  let p = 1;
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.role === 'rollover') { p = e.part || p + 1; continue; }
    if ((e.role !== 'user' && e.role !== 'assistant') || !e.text) continue;
    turns.push({ idx: turns.length, part: p, role: e.role, text: e.text, ts: e.ts || null });
  }
  const terms = (String(query).toLowerCase().match(/"[^"]+"|\S+/g) || []).map((t) => t.replace(/^"|"$/g, ''));
  if (!terms.length) return { matches: [], totalTurns: turns.length };
  const scoreOf = (text) => { const low = text.toLowerCase(); let h = 0; for (const t of terms) if (low.includes(t)) h++; return h; };
  const pool = turns.filter((t) => (part ? t.part === part : true));
  let matches = pool.map((t) => ({ t, score: scoreOf(t.text) }))
    .filter((m) => (any ? m.score > 0 : m.score === terms.length));
  let relaxed = false;
  if (!matches.length && !any) {
    relaxed = true;
    matches = pool.map((t) => ({ t, score: scoreOf(t.text) })).filter((m) => m.score > 0);
  }
  matches.sort((a, b) => b.score - a.score || b.t.idx - a.t.idx);
  matches = matches.slice(0, Math.min(20, limit));
  const trim = (s, n) => (s.length > n ? `${s.slice(0, n)} …[+${s.length - n} chars]` : s);
  return {
    totalTurns: turns.length,
    relaxed,
    terms: terms.length,
    matches: matches.map(({ t, score }) => ({
      part: t.part, idx: t.idx, role: t.role, ts: t.ts, score,
      text: trim(t.text, 1600),
      around: turns.slice(Math.max(0, t.idx - context), Math.min(turns.length, t.idx + context + 1))
        .filter((a) => a.idx !== t.idx)
        .map((a) => ({ idx: a.idx, role: a.role, text: trim(a.text, 300) })),
    })),
  };
}

// Recent transcript as chat history for the stateless REST providers (they
// have no native --resume; the bridge feeds them the conversation each turn).
function providerHistory(key) {
  return readTranscript(key, 30)
    .filter((t) => (t.role === 'user' || t.role === 'assistant') && t.text)
    .map((t) => ({ role: t.role, text: t.text }));
}
function lastUserPrompt(key) {
  const turns = readTranscript(key, 60);
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'user' && turns[i].text) return turns[i].text;
  return null;
}

// Trailing unanswered user turn(s) after the last SUCCESSFUL assistant/recap.
// Used to unstick cards that queued forever after a Claude wall (v1.7.7) and
// after hard runner failures (agy timeout etc.) that left a red error bubble
// but never actually answered the user. Failed assistants do NOT count as a
// reply — otherwise stuck recovery skips the turn and the chat is dead.
// Returns { texts, anyQueued, lastTs }.
function trailingUnansweredUsers(key) {
  const turns = readTranscript(key, 80);
  if (!turns.length) return { texts: [], anyQueued: false, lastTs: 0 };
  const texts = [];
  let anyQueued = false;
  let lastTs = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (!t) continue;
    if (t.role === 'user' && t.text) {
      texts.push(t.text);
      if (t.queued) anyQueued = true;
      if (t.ts && t.ts > lastTs) lastTs = t.ts;
      continue;
    }
    // Soft failover markers and pure-error assistants are not answers.
    if (t.role === 'assistant') {
      if (t.ok === false || t.soft) continue;
      break;
    }
    if (t.role === 'recap' || t.role === 'walk') break;
  }
  return { texts: texts.reverse(), anyQueued, lastTs };
}
// "Anthropic is tapped out" heuristic for opt-in auto-failover.
const isQuotaError = turnErrors.isQuotaError;
// Runner/process died without a usable answer (agy print-timeout, network blip,
// kill from hang watchdog, Codex stream drop after its own 5 reconnects).
// Not a "usage wall", but the chat must still walk to the next helm instead
// of painting a red timeout and stranding the turn.
const isTransientRunnerError = turnErrors.isTransientRunnerError;
// Anthropic blocked a tool Write/Edit (often one giant source file). NOT a
// usage wall and NOT a reason to walk to Grok — same-provider strategic retry.
const isContentFilterError = turnErrors.isContentFilterError;
// Claude Code rejected --model. Same-provider retry on the account default,
// not a walk to another brain — the user picked Claude.
const isBadModelError = turnErrors.isBadModelError;
// Any error that should trigger the auto-failover chain (soft UI + re-run).
// Content-filter and a bad model id are deliberately excluded.
const isFailoverError = turnErrors.isFailoverError;
// Strategic re-prompt after a content-filter kill (v1.8.8).
const CONTENT_FILTER_RETRY_PROMPT =
  '[SYSTEM — content filter blocked a tool Write]\n'
  + 'Your previous turn hit Anthropic content filtering (usually one giant Write of a large source file).\n'
  + 'RETRY STRATEGY (mandatory):\n'
  + '1) Do NOT re-attempt one giant Write of the full file.\n'
  + '2) Use Edit / multi-step smaller Writes — roughly 80–120 lines max per write.\n'
  + '3) If creating a new file: Write a minimal stub first, then Edit in chunks until complete.\n'
  + '4) Continue the same goal from where you left off. No apology essay — just do the work.\n'
  + '5) If still blocked after smaller chunks, report BLOCKED with the exact path and stop.';
// LOOP auto-continue (v1.8.8): after a successful headless turn on a LOOP card,
// re-kick without waiting for Lenny. Cap burns; STOP button / halt phrases end it.
const LOOP_CONTINUE_MAX = Math.max(1, Number(cfg.loopContinueMax) > 0 ? Number(cfg.loopContinueMax) : 40);
const LOOP_CONTINUE_PROMPT = (n) =>
  `[SYSTEM — LOOP auto-continue #${n}]\n`
  + 'Previous turn finished successfully. Continue the LOOP without waiting for the user.\n'
  + '1) Read STATE.md and SAFEGUARDS.md first.\n'
  + '2) Pick the top unfinished item in TARGETS.md and proceed through the iteration cycle.\n'
  + '3) Chunk large file writes (Edit in pieces — never one giant Write of a full screen).\n'
  + '4) If BLOCKED, STOP THE LOOP, or all targets are done and verified — say so clearly in one line and stop.\n'
  + 'No permission prompts. No status-only essays — do the next unit of work.';
// Native --resume failed (stale/foreign session id after a bounce or provider
// switch). Auto-clear + re-prime from the Mothership transcript instead of
// leaving the card dead.
const isResumeError = (e) => /session not found|unknown session|invalid session|no such session|could not (find|load|resume)|failed to (find|load|resume)|resume.*(fail|error|invalid)|conversation not found|not a valid session|unable to resume|session.*(expired|missing|gone)/i.test(String(e || ''));

const PROVIDER_RE = /^[a-z][a-z0-9]{1,20}$/;
// Hand a session to a different LLM mid-stream. The native (Claude) session id
// can't carry across providers, so it's dropped and the successor is re-primed
// from the Mothership transcript (verbatim for agentic Claude, as chat history
// for the REST providers). The chat scrolls seamlessly — only a divider shows.
function sessionPreferred(s) {
  if (!s) return PREFERRED_PROVIDER;
  if (s.preferred && claude.PROVIDERS[s.preferred]) return s.preferred;
  return PREFERRED_PROVIDER;
}

function preferredWallFresh(s) {
  if (!s || !s._preferredWallAt) return false;
  return (Date.now() - Number(s._preferredWallAt)) < WALKUP_COOLDOWN_MS;
}

// Walk UP to the session's preferred helm when free usage may be back.
// Failover only walks down; without this, a card stuck on opencode/local never
// climbs back to Grok. Returns true if helm changed.
// NEVER call from inside a failover/hang retry — that would thrash wall→up→wall.
// MONEY-GUARD: never auto walk-up to Claude (or metered APIs). Claude Max at
// 100% plan + usage-credits-on still accepts calls and bills $ — available()
// is true, so the old walk-up Grok→Claude path spent ~$10/day. Claude is
// manual helm pick only; failover still walks DOWN off Claude on a hard wall.
function maybeWalkUp(key, { force } = {}) {
  const s = sessions[key];
  if (!s || s.archived) return false;
  if (gateSession().isGoverned(key)) return false; // governed: no climb, no re-home — the gate holds the position
  const preferred = sessionPreferred(s);
  if (!preferred || !claude.PROVIDERS[preferred]) return false;
  const cur = s.provider || DEFAULT_PROVIDER;
  if (cur === preferred) return false;
  // Auto never climbs to Claude / metered — UNLESS the user put this card's
  // home on Claude with their own finger (v1.9.28: preferredManual, set only
  // by a manual helm pick or an explicit create). That card was walked off by
  // a real cap; when the cooldown ends it comes home, exactly like a Grok
  // home does. Legacy Claude-preferred cards without the flag stay guarded.
  const manualHome = !!s.preferredManual && preferred === 'anthropic';
  if (!force && !manualHome && isAutoForbidden(preferred)) {
    return false;
  }
  if (manualHome && providerPolicy.isKilled(preferred)) return false;
  if (!claude.meta(preferred).available) return false;
  // After a usage wall on preferred, wait out the cooldown so every message
  // doesn't re-probe a still-dead free helm. force=true skips cooldown.
  // providerWalled covers a cap that outlasts this card's own timer, and a
  // Grok 402 that every card would otherwise re-hit.
  if (!force && (preferredWallFresh(s) || providerWalled(preferred))) return false;
  try {
    const ok = switchProvider(key, preferred, { auto: true, reason: 'walk-up', allowBillable: manualHome });
    if (ok) console.log(`[bridge] walk-up ${key}: ${cur} → ${preferred}${manualHome ? ' (manual Claude home)' : ''}`);
    return !!ok;
  } catch (e) {
    console.error(`[bridge] walk-up failed ${key}:`, e.message);
    return false;
  }
}

// If live helm is Claude/metered, leave for the free chain (Grok → Antigravity
// → opencode → local). Complements maybeWalkUp: covers cards stranded ON Claude
// after old walk-ups, and Claude Max + usage-credits where available() is true
// so no wall error ever fires (silent $ burn).
//
// Manual Claude home (preferred=anthropic after an explicit helm pick) is left
// alone ONLY when preferred still points at Claude — that is Lenny choosing to
// spend. v188 rehomed legacy preferred-Claude cards to Grok so they leave.
function maybeLeaveBillable(key) {
  const s = sessions[key];
  if (!s || s.archived) return false;
  if (gateSession().isGoverned(key)) return false; // governed: a pin may legitimately sit on a paid pool
  const cur = s.provider || DEFAULT_PROVIDER;
  if (!isAutoForbidden(cur)) return false;
  const preferred = sessionPreferred(s);
  // Claude-SUB switch ON: don't exempt a manual Claude home — evacuate on the
  // next turn exactly like a usage wall would, via this SAME money-guard
  // handoff (no new mechanism). claude.available('anthropic') is already
  // false while cut, so the "target = preferred" branch below naturally
  // no-ops for a cut Claude home too.
  const subCut = cur === 'anthropic' && claude.subSwitch.isOff();
  if (!subCut && isAutoForbidden(preferred)) return false; // manual Claude/metered home
  // Prefer home when available and not cooling; else next free in chain.
  let target = null;
  if (preferred && claude.available(preferred) && !preferredWallFresh(s)) {
    target = preferred;
  }
  if (!target) target = pickFreeHelm(preferred);
  if (!target || target === cur) return false;
  try {
    const reason = subCut ? 'claude-sub-switch' : 'money-guard';
    const ok = switchProvider(key, target, { auto: true, reason });
    if (ok) console.log(`[bridge] ${reason} ${key}: ${cur} → ${target}`);
    return !!ok;
  } catch (e) {
    console.error(`[bridge] money-guard leave failed ${key}:`, e.message);
    return false;
  }
}

function switchProvider(key, provider, { auto, elapsedSec, reason, allowBillable, governed } = {}) {
  const s = sessions[key];
  if (!s) return false;
  if (!claude.meta(provider).available) throw new Error(`${provider} not available (missing key?)`);
  const from = s.provider || DEFAULT_PROVIDER;
  if (from === provider) return false;
  // MONEY-GUARD: auto never hands the helm to Claude / metered APIs.
  // Failover + walk-up + stuck-recovery all go through here — one choke point.
  // Manual helm pick (auto falsy) still allows Claude when Lenny chooses it.
  // allowBillable is set ONLY by maybeWalkUp returning a card to the Claude
  // home its owner picked by hand (v1.9.28).
  if (auto && !governed && !allowBillable && isAutoForbidden(provider)) {
    console.error(`[bridge] money-guard blocked auto switch ${from} → ${provider} (${reason || 'auto'})`);
    return false;
  }
  s.provider = provider;
  // Model/effort belong to a provider; never send GPT settings to Grok or vice versa.
  s.model = null;
  s.effort = null;
  // USAGE DIET (v1.8.17): stash the departing helm's native session id so a
  // later return (walk-up, manual pick, failover-back) can RESUME it and prime
  // only the missed turns — instead of dropping native resume and paying the
  // full archive re-prime every time the helm changes.
  s.nativeIds = (s.nativeIds && typeof s.nativeIds === 'object') ? s.nativeIds : {};
  if (s.claudeSessionId && claude.meta(from).agentic) {
    s.nativeIds[from] = { id: s.claudeSessionId, tlen: transcriptLineCount(key), ts: Date.now() };
  }
  const back = claude.meta(provider).agentic ? s.nativeIds[provider] : null;
  if (back && back.id) {
    // Cheap return: resume the stashed native session; startRun injects only
    // the turns missed while away (falls back to full re-prime if too many, or
    // via the isResumeError retry if the stashed id turns out stale).
    s.claudeSessionId = back.id;
    s._deltaFrom = back.tlen;
    delete s.nativeIds[provider];
  } else {
    s.claudeSessionId = null; // fresh native session; transcript carries context
    s._deltaFrom = null;
  }
  s.handoff = true;
  s.auth = null;
  // New helm = new skill/tool catalog. Recalibrate the conversation meter so
  // the successor's first turn cannot inherit the previous CLI's cache floor
  // (or fire a wrap because the old helm was already near the cap).
  ctxMeter.resetHelm(s);
  s.ctx = null;
  // Loop prevention must survive auto handoffs (Claude→Grok→agy…). Only wipe
  // _foTried on manual helm change or a successful turn — auto switch used to
  // clear it here, so the chain could re-try the same depleted provider forever.
  if (!auto) {
    s._foTried = [];
    // Manual pick = new home. Clear wall cooldown so the user can land on
    // Claude the moment they say they have usage again.
    s.preferred = provider;
    s.preferredManual = true; // v1.9.28: a home picked by hand stays (walk-up may return to it, boot/unarchive never rehome it)
    s._preferredWallAt = null;
    s._transientRetried = false;
    s._spawnRetried = false;
  }
  s._resumeRetried = false;
  // Drop Claude-only model tags so the successor picks its own default.
  if (s.model && /opus|sonnet|haiku|claude|fable/i.test(String(s.model))
    && provider !== 'anthropic' && provider !== 'anthropiccredits') s.model = null;
  // If the session's fallback points at the new helm (or is empty), arm the
  // next hop so Grok→Antigravity→local actually walks. Never arm Claude/metered.
  if (!s.fallback || s.fallback === provider || isAutoForbidden(s.fallback)) {
    s.fallback = (DEFAULT_FALLBACK && DEFAULT_FALLBACK !== provider && !isAutoForbidden(DEFAULT_FALLBACK))
      ? DEFAULT_FALLBACK
      : (FAILOVER_ORDER.find((p) => p !== provider && claude.available(p) && !isAutoForbidden(p)) || null);
  }
  saveSessions();
  const fromShort = claude.meta(from).short;
  const toShort = claude.meta(provider).short;
  const elapsed = (elapsedSec != null && elapsedSec >= 0) ? elapsedSec : null;
  const walkUp = reason === 'walk-up';
  appendTranscript(key, {
    role: 'handoff', from, to: provider, auto: auto || undefined,
    reason: reason || undefined,
    elapsedSec: elapsed != null ? elapsed : undefined, ts: Date.now(),
  });
  send({
    type: 'claude.event', key,
    ev: {
      kind: 'handoff', from, to: provider, auto: auto || undefined,
      reason: reason || undefined,
      elapsedSec: elapsed != null ? elapsed : undefined,
    },
  });
  send({ type: 'sessions', sessions: sessionList() });
  // Handoff truth: one-line wall story for lock-screen + chat divider.
  const timeBit = elapsed != null
    ? ` · ${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
    : '';
  send({
    type: 'notify',
    title: walkUp
      ? `⬆ ${toShort} back · ${s.name}`
      : auto
        ? `🔀 ${fromShort} wall → ${toShort}${timeBit}`
        : `🔀 ${s.name} → ${toShort}`,
    body: walkUp
      ? `Usage restored — ${toShort} took the helm again, conversation intact.`
      : auto
        ? `${fromShort} hit a wall — ${toShort} took the helm, conversation intact.`
        : `Handed to ${claude.meta(provider).label}.`,
    tag: `handoff-${key}`,
  });
  return true;
}

// Does this card have anything worth re-priming from? Used when native resume
// is missing so we never open an empty agentic session on a multi-part chat.
function hasPrimableHistory(key) {
  const s = sessions[key];
  if (!s) return false;
  if (s.persistentState || s.pendingBrief || s.handoff || s.handover) return true;
  if (s.part && s.part > 1) return true;
  try {
    // v1.9.19 (fresh-eyes #6): runPrompt appends the user's line BEFORE
    // startRun, so the trailing unanswered user line(s) are the prompt about
    // to be sent, not history. A brand-new card's turn 1 must open plain —
    // not as "[SEAMLESS CONTINUATION — part 1]" around nothing.
    return primeHistory.hasPrimableTurns(readTranscript(key, 20));
  } catch { return false; }
}

const SAFE_KEY = /^[a-z0-9][a-z0-9-]{0,47}$/;

// Repo default + normalization: blank → the user's home folder (NOT C:\ root).
// Claude Code keys its persistent memory + project context off the session cwd;
// home matches Lenny's desk sessions so Mothership sessions share the same
// memory bank (Lenny's call 2026-07-17). A bare drive letter ("C:") would
// otherwise resolve to the *bridge's* cwd on Windows, so expand it to the root.
// A repo that is NOT an existing folder is home too (2026-09-19). Windows
// reports a missing cwd as ENOENT *naming the exe*, so typing a session title
// ("STAGE ANIMATION") into Repo read as "failed to spawn codex: …codex.exe
// ENOENT" and looked for all the world like a missing binary. Every helm dies
// the same way on it, so the guard lives here at the one choke point.
function normalizeRepo(repo) {
  const home = process.env.USERPROFILE || 'C:\\';
  const r = String(repo || '').trim();
  if (!r) return home;
  if (/^[A-Za-z]:$/.test(r)) return r + '\\';
  // NOTE: no fs call here — normalizeRepo is sync and a repo can live on G:\,
  // which is exactly the mount v1.9.1 forbids touching synchronously. A typed
  // title is not an absolute path, which is all the test this needs.
  if (!path.isAbsolute(r)) return home; // a name, not a path
  return r;
}

/* ---------------- uploads (phone → machine, base64 chunks over WS) ---------------- */

const uploadRules = require('./lib/uploads');
const { uploadHome } = require('./lib/upload-home'); // 2026-11-03: a chat attachment lands where its agent can read it
const UPLOADS = path.join(DATA, 'uploads');
const MAX_UPLOAD = uploadRules.MAX_UPLOAD;
const uploads = new Map(); // uploadId -> {fd, path, received, timer}

// P2 (2026-09-24): UPLOADS had a per-file cap but no total/age prune — docs/
// loop-facts.md measured it at 849 MB live and growing. Once a day, oldest
// first: age (default 30 days) then total size (default 500 MB). Runs once
// shortly after boot too, so a box that's rarely restarted isn't waiting a
// full day for its first sweep.
(() => {
  const run = () => pruneUploads(UPLOADS, { log: (l) => console.log(l) });
  setTimeout(run, 60_000);
  const t = setInterval(run, 24 * 3600_000);
  if (t.unref) t.unref();
})();

function uploadCleanup(uploadId, removeFile) {
  const u = uploads.get(uploadId);
  if (!u) return;
  clearTimeout(u.timer);
  try { fs.closeSync(u.fd); } catch {}
  if (removeFile) { try { fs.unlinkSync(u.path); } catch {} }
  uploads.delete(uploadId);
}
function touchUpload(uploadId) {
  const u = uploads.get(uploadId);
  clearTimeout(u.timer);
  u.timer = setTimeout(() => uploadCleanup(uploadId, true), 120_000); // stalled → drop partial file
}

/* ---------------- file downloads (machine → phone, streamed via the DO) ---------------- */

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  json: 'application/json', csv: 'text/csv', log: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript',
};
const fileSends = new Map(); // fileId -> {stream, timer}

function armFileTimer(fileId) {
  const f = fileSends.get(fileId);
  if (!f) return;
  clearTimeout(f.timer);
  // no ack for 60s = the DO/phone is gone — stop reading, release the handle
  f.timer = setTimeout(() => { try { f.stream.destroy(); } catch {} fileSends.delete(fileId); }, 60_000);
}

/* Single `Range: bytes=…` header → {start,end} against a known size.
   null = no usable range (send the whole file); {unsatisfiable:true} = 416.
   Video is the reason this exists: without byte ranges a <video> can't seek,
   and iOS refuses to play a media response that ignores its probe range. */
function parseByteRange(header, total) {
  if (!header || !Number.isFinite(total) || total <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  let start, end;
  if (rawStart === '') {
    if (rawEnd === '') return null;
    const len = parseInt(rawEnd, 10);
    if (!len) return { unsatisfiable: true };
    start = Math.max(0, total - len);
    end = total - 1;
  } else {
    start = parseInt(rawStart, 10);
    end = rawEnd === '' ? total - 1 : Math.min(parseInt(rawEnd, 10), total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return { unsatisfiable: true };
  }
  return { start, end };
}

function startFileSend(msg) {
  const fileId = msg.fileId;
  let st;
  const abs = path.resolve(String(msg.path || ''));
  try { st = fs.statSync(abs); } catch (e) { return send({ type: 'file.meta', fileId, error: e.message }); }
  if (!st.isFile()) return send({ type: 'file.meta', fileId, error: 'not a file' });
  const ext = path.extname(abs).slice(1).toLowerCase();
  const range = parseByteRange(msg.range, st.size);
  if (range && range.unsatisfiable) {
    return send({ type: 'file.meta', fileId, error: 'range not satisfiable', unsatisfiable: true, size: st.size });
  }
  // size is always the FULL file; rangeStart/rangeEnd describe the slice sent.
  send({
    type: 'file.meta',
    fileId,
    name: path.basename(abs),
    size: st.size,
    mime: MIME[ext] || 'application/octet-stream',
    ...(range ? { rangeStart: range.start, rangeEnd: range.end } : {}),
  });
  // 384KB binary → ~512KB base64, safely under the 1 MiB WS message cap.
  // One chunk in flight at a time: pause after each, resume on the DO's ack.
  const stream = fs.createReadStream(abs, {
    highWaterMark: 384 * 1024,
    ...(range ? { start: range.start, end: range.end } : {}),
  });
  fileSends.set(fileId, { stream, timer: null });
  armFileTimer(fileId);
  stream.on('data', (buf) => {
    stream.pause();
    send({ type: 'file.chunk', fileId, data: buf.toString('base64') });
  });
  stream.on('end', () => {
    const f = fileSends.get(fileId);
    if (f) { clearTimeout(f.timer); fileSends.delete(fileId); }
    send({ type: 'file.chunk', fileId, done: true });
  });
  stream.on('error', (e) => {
    const f = fileSends.get(fileId);
    if (f) { clearTimeout(f.timer); fileSends.delete(fileId); }
    send({ type: 'file.chunk', fileId, error: e.message });
  });
}

/* ---------------- hub connection ---------------- */

const wsBase = `${cfg.hubUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/bridge/${cfg.machine}`;
const wsUrl = cfg.token ? `${wsBase}?token=${encodeURIComponent(cfg.token)}` : wsBase;
let ws = null;
let backoff = 1000;

// H3 (slice 6): every outbound frame routes through a bounded ring
// (lib/outbox.js, default 500, `outboxCap` in config.json overrides). While the
// hub socket is down frames are kept instead of dropped, and they flush in
// order on reconnect (right after `hello`). Critical frames (notify, every RPC
// `res` incl. carl.ask replies, agent.session.done, a claude.event `done`) are
// the last to be evicted when the ring is full.
function wsIsOpen() { return !!(ws && ws.readyState === WebSocket.OPEN); }
function wsWrite(data) { ws.send(data); }
const outbox = createOutbox({
  isOpen: wsIsOpen,
  write: wsWrite,
  cap: Number(cfg.outboxCap) > 0 ? Number(cfg.outboxCap) : undefined,
  onEvict: ({ evicted }) => {
    if (evicted && evicted.critical) console.log(`[outbox] ring full — evicted a critical ${evicted.type} frame`);
  },
});
function send(obj) {
  if (obj && obj.type === 'sessions' && !obj.busy) {
    obj.busy = sessionList().filter((s) => isSessionBusy(s.key)).map((s) => s.key);
  }
  if (obj && obj.type === 'sessions' && obj.v == null) obj.v = sessionsVersion;
  outbox.send(obj);
  if (obj && obj.type === 'sessions') {
    // Non-Claude card runners have no Claude registry hook. Their existing
    // state broadcast must also refresh the read-only fleet view.
    fleetAgents.invalidate();
    outbox.send({ type: 'fleet.changed', machine: cfg.machine, at: Date.now(), source: 'cards' });
  }
}
// Slice 6: an in-process caller (the spawner's createCard / sendCard, the
// card.* verbs) hands a `_reply` function and gets the same payload a phone
// would. A hub frame is parsed JSON, so it can never carry a function.
const reply = (msg, payload) => (msg && typeof msg._reply === 'function'
  ? msg._reply(payload)
  : send({ type: 'res', id: msg.id, clientId: msg.clientId, ...payload }));

function info() {
  return {
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    node: process.version,
    claude: claude.claudeVersion(),
    bridgeVersion: require('./package.json').version,
    user: os.userInfo().username,
    // M2 (slice 4): the Claude child's spawn env has ANTHROPIC_API_KEY
    // deleted (lib/claude.js, same pattern as codex-cli.js dropping
    // OPENAI_API_KEY) — every headless run rides the logged-in claude.ai
    // subscription no matter what the bridge's OWN parent env happens to
    // hold, so this can never key on process.env.ANTHROPIC_API_KEY again.
    auth: 'subscription',
    // C2 (slice 9): the live failover order, so the phone (sessions.js)
    // reads it instead of keeping its own hand-typed copy.
    failoverOrder: FAILOVER_ORDER,
    sharedPolicy:sharedGlobalPolicy?{revision:sharedGlobalPolicy.revision,status:sharedGlobalPolicy.policyStatus,defaultProvider:sharedGlobalPolicy.rungs[0]?.provider,defaultModel:sharedGlobalPolicy.rungs[0]?.model}:null,
    // C3 (slice 9): the machine's real folders, so browser code that used to
    // spell out `C:\Users\operator` / `C:\MothershipDrive` itself (Files tab shortcuts,
    // the Harvest agent brief) reads them from the bridge that actually
    // knows where it's running instead.
    homeDir: paths.homeDir,
    vaultRoot: paths.vaultRoot,
    envMasterPath: paths.envMasterPath,
  };
}

function connect() {
  console.log(`[bridge] connecting → ${cfg.hubUrl} as "${cfg.machine}"`);
  ws = new WebSocket(wsUrl);

  // protocol-level heartbeat: CF answers ping frames at the edge without waking the DO,
  // so a missing pong means the link is actually dead — terminate to trigger fast reconnect
  let pongDeadline = null;
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try { ws.ping(); } catch {}
    if (!pongDeadline) pongDeadline = setTimeout(() => { console.log('[bridge] heartbeat lost — reconnecting'); try { ws.terminate(); } catch {} }, 15_000);
  }, 20_000);
  ws.on('pong', () => { clearTimeout(pongDeadline); pongDeadline = null; });

  ws.on('open', () => {
    backoff = 1000;
    console.log('[bridge] connected');
    // hello goes out FIRST, straight to the socket (never behind kept frames),
    // then H3's ring flushes everything kept while the socket was down.
    try { wsWrite(JSON.stringify({ type: 'hello', info: info() })); } catch {}
    const kept = outbox.size();
    const flushed = outbox.flush();
    if (kept) console.log(`[outbox] flushed ${flushed}/${kept} frame(s) kept while disconnected`);
    // S2: a corrupt/missing sessions.json found at boot is pushed ONCE, on the
    // first connect after it (the socket did not exist when it was found).
    if (bootSessionsAlert) {
      send({ type: 'notify', title: '⚠ Sessions file recovered at boot', body: bootSessionsAlert, tag: 'sessions-store' });
      bootSessionsAlert = null;
    }
    // Once per process: unstick forever-chats that still have trailing user
    // messages with no assistant reply (queued-to-death after Claude walls).
    scheduleStuckRecovery();
    // After host/process restart: force every multi-part forever-chat to
    // re-prime from the full Mothership archive (index + state + tail) so
    // agents stop "forgetting" gates/links that lived outside the token window.
    scheduleBootRehydrate();
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    try { dispatch(msg); } catch (e) {
      console.error('[bridge] dispatch error', msg.type, e.message);
      if (msg.id) reply(msg, { error: e.message });
    }
  });

  ws.on('close', () => {
    clearInterval(heartbeat);
    clearTimeout(pongDeadline);
    console.log(`[bridge] disconnected — retry in ${backoff / 1000}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60_000);
  });
  ws.on('error', (e) => console.error('[bridge] ws error:', e.message));
}

// How many sessions currently have a live runner process (any provider).
// Read-only counter — no queue, no throttling. A prior attempt at a real
// concurrency CAP here would have had to intercept every startRun() call site
// (user send, schedule fire, stuck recovery, walk-up, failover, boot rehydrate)
// and correctly re-drain each one later; getting that wrong risks a session
// silently stuck forever, a worse bug than the resource contention it would
// guard against. This gives visibility into concurrent load (surfaced to every
// client + logged past a threshold) so a future cap can be scoped from
// evidence instead of a guess. Cheap: reads existing in-memory busy state only.
// S4 (2026-09-23): counts EVERY live key, not only phone sessions — a carl:
// ask, a agents: agent turn (incl. its pre-spawn agentInFlight hold), a
// second-brain or assist run all used to be invisible here, so bridgeIdle()
// said idle while they ran. Union rule + test: lib/run-count.js.
function activeRunCount() {
  return runCount.countActiveRuns({
    sessionKeys: Object.keys(sessions),
    isSessionBusy,
    runnerKeys: claude.busyKeys(),
    inFlightKeys: agentInFlight.keys(),
  }) + operatorBusyCount();
}
// CARL counts only while a TURN is in flight, never while idle-held (D8): an
// idle CARL must not starve recaps, the digest pool or the nightly recycle.
function operatorBusyCount() {
  try { return opBrain ? Number(opBrain.busyCount()) || 0 : 0; } catch { return 0; }
}
// Background one-shots (the recap after every reply, the digest pool) used to
// compete with live phone turns for the same flat-rate helms — 426/day, ~95%
// killed by their own timeout (fresh-eyes #7). They now run only while NO
// session run is live. This is a gate on background work only; there is
// no global semaphore across unrelated runtime lanes. Durable session requests
// have their own bounded slots below; retries keep the same slot.
function bridgeIdle() { return activeRunCount() === 0; }
// Resolves true once idle (polled), false after maxWaitMs.
function waitForIdle(maxWaitMs = 10 * 60_000, everyMs = 5_000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (bridgeIdle()) return resolve(true);
      if (Date.now() - t0 >= maxWaitMs) return resolve(false);
      const h = setTimeout(tick, everyMs);
      if (h && h.unref) h.unref();
    };
    tick();
  });
}
const ACTIVE_RUN_WARN_THRESHOLD = 8;
let _lastRunCountWarnAt = 0;
function statsWithLoad(cb) {
  sys.stats((s) => {
    const activeRuns = activeRunCount();
    if (activeRuns >= ACTIVE_RUN_WARN_THRESHOLD && Date.now() - _lastRunCountWarnAt > 5 * 60_000) {
      _lastRunCountWarnAt = Date.now();
      console.log(`[bridge] load watch: ${activeRuns} concurrent runner processes active`);
    }
    cb({ ...s, activeRuns });
  });
}

setInterval(() => {
  statsWithLoad((s) => send({ type: 'ping', stats: s }));
}, 30_000);

/* ---------------- claude session plumbing ---------------- */

// Fields the client never reads but every session accumulates: persistentState
// (a re-prime ledger, up to ~24k) and pendingBrief (up to 24,000 chars) alone
// were ~95% of a session's wire bytes. sessionList()/archivedList() feed every
// 'sessions'/'snapshot' broadcast — the ONLY consumers (grepped web/js) — so
// this strip is purely a wire-format trim; sessions[key] on disk/in memory is
// untouched. Cut a 35-session snapshot from 365KB to ~15KB (2026-08-14).
const WIRE_DROP = new Set(['persistentState', 'pendingBrief', 'claudeSessionId', 'nativeIds', 'rolling', 'handover']);
function toWire(s) {
  const out = {};
  for (const k in s) {
    if (k.charCodeAt(0) === 95 /* '_' */ || WIRE_DROP.has(k)) continue;
    out[k] = s[k];
  }
  return out;
}
function sessionList() {
  return Object.values(sessions)
    .filter((s) => !s.archived && !RETIRED_DESK_KEYS.has(s.key))
    .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))
    .map(toWire);
}
function archivedList() {
  return Object.values(sessions)
    .filter((s) => s.archived && !RETIRED_DESK_KEYS.has(s.key))
    .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))
    .map(toWire);
}

// prompts sent while a run is active queue here and feed the NEXT run
// (mirrors the CLI: keep typing + Enter, next helm reads them when free)
const durableQueue = require('./lib/durable-queue').openQueue(path.join(DATA, 'pending-work.json'), {
  maxActive: Number.isInteger(cfg.queueConcurrency) && cfg.queueConcurrency >= 1 && cfg.queueConcurrency <= 32 ? cfg.queueConcurrency : 8,
});
const queues = durableQueue.queues;
const queuePreview = (item) => ({
  id: item.id,
  prompt: String(item.prompt || ''),
  model: item.model || null,
  ts: item.ts || null,
  state: item.state || 'waiting',
  reason: item.reason || null,
});
const emitQueue = (key) => {
  const items = (queues[key] || []).map(queuePreview);
  send({ type: 'claude.event', key, ev: { kind: 'queue', items } });
};
const newQueueId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ── ACTIVITY FEED + MODE PROMPTS + HANG WATCH ───────────────────────────
let promptsCache = modePrompts.load(DATA);
const hangTimers = new Map(); // key -> interval handle
// v1.9.28 (2026-09-23): silence is not a wall. Grok's stream never names its
// tool calls and Antigravity prints ONE object at the end, so a long tool
// call on either is 90 s of nothing. The watchdog killed a live Grok turn at
// 100 s (rir-story-scanner, 01:51Z) and walked it onto a Codex that had
// capped 13 minutes earlier. Every helm now gets the home patience, and a
// hang never changes the helm — it re-primes the SAME brain (below).
const HANG_IDLE_MS = 720_000;
// Home helm (Fable/Opus) goes legitimately silent for long stretches on big
// goals/loops. Was 4 min — too aggressive: killed live turns, orphaned bg
// agents, painted ✓ done while work continued. 12 min before first recovery.
const HANG_IDLE_PREFERRED_MS = 720_000;
const HANG_TICK_MS = 12_000;

function emitActivity(key, item) {
  const entry = activityFeed.push(key, item);
  if (entry) send({ type: 'claude.event', key, ev: { kind: 'activity.feed', item: entry } });
  return entry;
}
function clearHangWatch(key) {
  const t = hangTimers.get(key);
  if (t) clearInterval(t);
  hangTimers.delete(key);
  const s = sessions[key];
  if (s && s.hangFlag) { s.hangFlag = false; send({ type: 'sessions', sessions: sessionList() }); }
}
function armHangWatch(key, runId, touch) {
  clearHangWatch(key);
  const state = { lastAct: Date.now(), hung: false, runId };
  hangTimers.set(key, setInterval(() => {
    if (!claude.isBusy(key)) { clearHangWatch(key); return; }
    const s = sessions[key];
    const provider = s ? (s._activeProvider || s.provider || DEFAULT_PROVIDER) : DEFAULT_PROVIDER;
    // Home helm = the session's preferred / manually-chosen pilot. Deep-reasoning
    // models (Fable 5 / Opus) go legitimately silent for minutes on a big prompt,
    // and a quiet stretch is NOT a usage wall — so the home helm gets 4 min of
    // patience and is NEVER walked down on a mere silence (real walls arrive as
    // an ERROR on the done-path, which owns the walk-down). This is the fix for
    // "plenty of Claude/Fable usage but it keeps dropping me to Grok".
    const onHome = !!(s && s.preferred && provider === s.preferred);
    const threshold = onHome ? HANG_IDLE_PREFERRED_MS : HANG_IDLE_MS;
    const idle = Date.now() - state.lastAct;
    if (idle < threshold) return;
    if (state.hung) return; // one signal per quiet stretch; touch() clears hung
    state.hung = true;
    // Persisted (not `_`-prefixed, so it survives toWire()) — the hang chip in
    // the chat view is ephemeral DOM, invisible to any other screen. This is
    // the only place cross-session triage can see "this one's stuck" without
    // having every card's chat open at once.
    if (s && !s.hangFlag) { s.hangFlag = true; send({ type: 'sessions', sessions: sessionList() }); }
    const idleSec = Math.round(idle / 1000);

    // Auto-recovery: kill stuck runner, soft-handoff to next helm (or same-
    // provider re-prime). Mark _hangKill so the stop()'s done event is
    // swallowed soft — without this, agy exit painted a red timeout AND the
    // done-path failover raced hang's scheduleStart → multiple timeout bubbles.
    //
    // v1.8.7: NEVER kill when there is no recovery path. Old code always
    // claude.stop()'d first, then fell into "no recovery" — that painted ✓ done
    // (or a red fail) while orphaned background Task agents kept working on
    // the machine with no channel to report back.
    //
    // v1.8.10 (poisoned-resume death loop — 2026-07-26 PlayLtr New ×2):
    // Home-helm hang used to retry with the SAME --resume id. Grok headless
    // can hang silent forever on a poisoned native id; kill+same-resume fails;
    // after one hang-retry _hangRetried stuck true → watchdog "no kill" forever.
    // Fix: same-provider hang recovery ALWAYS drops claudeSessionId + arms
    // handoff re-prime (Mothership transcript is the memory). One first retry
    // (_hangRetried) + one escalated re-prime (_hangEscalated); only then warn.
    // Success / claude.stop clear both counters so the next turn can recover.
    const prompt = s ? s._activePrompt : null;
    // v1.9.28: a hang NEVER changes the helm, home or not. The only thing a
    // quiet process proves is that it is quiet. Recovery is always the SAME
    // provider, re-primed (never poisoned-resume). Real walls arrive as an
    // ERROR on the done-path, which owns the walk.
    const next = null;
    const canFailover = false;
    const canRetry = !!(prompt && s && !s._hangRetried);
    const canEscalate = !!(prompt && s && s._hangRetried && !s._hangEscalated);

    if (!canFailover && !canRetry && !canEscalate) {
      // Still alive, just quiet — warn the UI, keep the runner, re-arm hang
      // so we can warn again after another full idle window (don't thrash).
      console.log(`[watchdog] ${key}: quiet ${idleSec}s — no kill (prompt=${!!prompt} retried=${!!(s && s._hangRetried)} escalated=${!!(s && s._hangEscalated)} home=${onHome})`);
      send({ type: 'claude.event', key, ev: { kind: 'hang', idleSec, idleMs: idle } });
      // Allow another hang signal after a full threshold of continued silence.
      state.lastAct = Date.now() - Math.floor(threshold * 0.15);
      state.hung = false;
      return;
    }

    console.log(`[watchdog] session ${key} quiet ${idleSec}s${onHome ? ' (home helm — staying put)' : ''}. Recovering...`);

    if (s) s._hangKill = true; // done-handler: soft swallow, no second failover
    // Capture poisoned resume BEFORE stop/clear so we can log it; stop may keep
    // the id on disk until we explicitly null it below.
    const poisonedSid = s && s.claudeSessionId ? String(s.claudeSessionId) : null;
    try { claude.stop(key); } catch {}
    cancelPendingStart(key);

    if (canRetry || canEscalate) {
      // Same-provider recovery: DROP poisoned --resume, re-prime from transcript.
      // First attempt sets _hangRetried; second sets _hangEscalated; third = no kill.
      if (canRetry) s._hangRetried = true;
      else s._hangEscalated = true;
      if (poisonedSid) {
        console.log(`[watchdog] ${key}: dropping poisoned resume ${poisonedSid.slice(0, 12)}… before ${canRetry ? 'retry' : 'escalate'} re-prime`);
      }
      s.claudeSessionId = null;
      s.handoff = true;
      saveSessions();
      const label = canRetry ? 'retry · re-prime' : 'escalate · re-prime';
      console.log(`[watchdog] auto-recovering ${key}: ${label} on ${provider}`);
      scheduleStart(key, 450, 'failover', () => {
        try {
          startRun(key, prompt, { noWalkUp: true });
          emitActivity(key, {
            kind: 'run',
            label: `${label} · ${claude.meta(provider).short}`,
            provider,
          });
        } catch (e) {
          clearSlotReserve(key);
          console.error(`[watchdog] recovery ${canRetry ? 'retry' : 'escalate'} failed:`, e.message);
          appendTranscript(key, {
            role: 'assistant', text: '', ok: false,
            error: `auto-recovery ${canRetry ? 'retry' : 'escalate'} failed: ${e.message}`,
            provider, ts: Date.now(),
          });
          send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `auto-recovery ${canRetry ? 'retry' : 'escalate'} failed: ${e.message}`, provider } });
          drainQueue(key);
        }
      });
      send({
        type: 'notify',
        title: canRetry
          ? `🔄 ${s.name}: hang recovery (re-prime)`
          : `🔄 ${s.name}: escalated hang recovery`,
        body: poisonedSid
          ? 'Native session went quiet — dropping resume id and reloading chat context.'
          : 'Runner went quiet — reloading chat context and retrying.',
        tag: `hang-recover-${key}`,
      });
    }
  }, HANG_TICK_MS));
  return () => {
    state.lastAct = Date.now();
    state.hung = false;
    const s = sessions[key];
    if (s && s.hangFlag) { s.hangFlag = false; send({ type: 'sessions', sessions: sessionList() }); }
    if (typeof touch === 'function') try { touch(); } catch {}
  };
}

// Dual-helm OPINION-ONLY: second brain comments after primary done.
// Uses a sibling runner key so the primary session is never dual-written /
// never blocked for queue drain. No file edits requested; tools discouraged.
function pickOpinionProvider(s) {
  const helm = s.provider || DEFAULT_PROVIDER;
  const want = s.secondBrain;
  if (want && want !== helm && claude.PROVIDERS[want] && claude.available(want)) return want;
  // Auto pick: free/flat agentic only — never Claude or metered (money-guard).
  const order = ['codex', 'grok', 'antigravity', 'opencode'];
  for (const p of order) {
    if (p === helm) continue;
    if (isAutoForbidden(p)) continue;
    if (claude.available(p)) return p;
  }
  for (const p of Object.keys(claude.PROVIDERS)) {
    if (p === helm) continue;
    if (isAutoForbidden(p)) continue;
    if (claude.available(p)) return p;
  }
  return null;
}

function startOpinion(key, { primaryText, userPrompt, primaryProvider }) {
  const s = sessions[key];
  if (!s || !s.secondBrain) return; // must be explicitly enabled (provider id or true)
  // secondBrain can be true (auto) or a provider id string
  if (s.secondBrain === false || s.secondBrain === null) return;
  const brain = (typeof s.secondBrain === 'string' && s.secondBrain !== 'auto')
    ? (claude.available(s.secondBrain) && s.secondBrain !== (s.provider || DEFAULT_PROVIDER)
      ? s.secondBrain : pickOpinionProvider(s))
    : pickOpinionProvider(s);
  if (!brain) return;
  // D10: the model Lenny picked for a forced second brain (null on the
  // auto path — the runner's own default runs). Captured once here so
  // the run and the governed gate receipt record the SAME pick.
  const forcedModel = (typeof s.secondBrain === 'string' && s.secondBrain !== 'auto' && s.secondBrain === brain)
    ? (s.secondBrainModel || null)
    : null;
  const opinionT0 = Date.now();
  const okey = `${key}__opinion`;
  try { claude.stop(okey); } catch {}
  const primary = String(primaryText || '').slice(0, 6000);
  const asked = String(userPrompt || '').slice(0, 2000);
  if (!primary.trim()) return;
  const prompt =
    `[SECOND BRAIN — OPINION ONLY. You are a second reviewer, NOT the pilot.\n`
    + `Rules: Do NOT edit files, do NOT run shell that changes state, do NOT commit/push, `
    + `do NOT take the helm. Read-only tools only if essential. Output a concise second opinion `
    + `(~120–220 words) in markdown. Structure:\n`
    + `## Second brain (${claude.meta(brain).short})\n`
    + `- Agree: …\n- Risk / miss: …\n- Better move: …\n- One next step: …\n`
    + `No greetings. No tool theater.]\n\n`
    + `[USER ASKED]\n${asked || '(see primary)'}\n\n`
    + `[PRIMARY (${primaryProvider || 'helm'}) REPLY]\n${primary}`;

  emitActivity(key, {
    kind: 'opinion.start',
    label: `second brain · ${claude.meta(brain).short}`,
    provider: brain,
  });
  send({
    type: 'claude.event', key,
    ev: { kind: 'opinion.start', provider: brain },
  });

  try {
    claude.run({
      key: okey,
      provider: brain,
      // Forced second brain may pin a model; auto path uses provider default
      model: forcedModel,
      prompt,
      cwd: s.repo,
      // no resume — opinion is always a one-shot side comment
      history: undefined,
      onEvent: (ev) => {
        if (ev.kind === 'delta' && ev.text) {
          send({ type: 'claude.event', key, ev: { kind: 'opinion.delta', text: ev.text, provider: brain } });
        }
        if (ev.kind === 'done') {
          const text = (ev.text || '').trim();
          appendTranscript(key, {
            role: 'opinion', text, ok: !!ev.ok, provider: brain,
            error: ev.ok ? undefined : (ev.error || undefined),
            ts: Date.now(),
          });
          send({
            type: 'claude.event', key,
            ev: {
              kind: 'opinion', text, ok: !!ev.ok, provider: brain,
              error: ev.ok ? undefined : (ev.error || undefined),
            },
          });
          emitActivity(key, {
            kind: 'opinion',
            label: ev.ok ? `opinion · ${claude.meta(brain).short}` : `opinion failed · ${claude.meta(brain).short}`,
            provider: brain,
            ok: !!ev.ok,
          });
          // GOVERNED (D10): Second Opinion is the gate's caller-specified,
          // owner-picked routing mode — for a governed session the settled
          // opinion is receipted to the counting gate under mothership-bridge
          // with the picked model recorded (lib/gate-session.js). The helper
          // itself refuses for ungoverned sessions, so their path is unchanged;
          // a gate failure loses only the receipt, never the opinion.
          try {
            gateSession().secondOpinionReceipt(key, {
              provider: brain, model: forcedModel,
              usage: ev.usage || null, modelUsage: ev.modelUsage || null,
              outcome: ev.ok ? 'ok' : 'error',
              ms: ev.durationMs || (Date.now() - opinionT0),
            }).then((r) => {
              if (r && r.seq) console.log(`[gate-session] ${key}: second-opinion receipt seq ${r.seq} (${brain}/${forcedModel || 'runner-default'})`);
            }).catch((e) => console.error(`[gate-session] ${key}: second-opinion receipt failed:`, e.message));
          } catch (e) { console.error(`[gate-session] ${key}: second-opinion receipt failed:`, e.message); }
        }
      },
    });
  } catch (e) {
    send({
      type: 'claude.event', key,
      ev: { kind: 'opinion', text: '', ok: false, provider: brain, error: e.message },
    });
  }
}

// ── LOOP AUTO-CONTINUE (v1.8.8) ────────────────────────────────────────
// Headless `claude -p` = one burst per user message. LOOP.md expects
// unattended multi-iteration marathons. After a successful LOOP turn, inject
// a system continue (capped) until STOP / BLOCKED / targets done / max.
function isLoopSession(s, key, prompt) {
  if (!s) return false;
  // Manual ◼ stop always wins until the next real user message re-arms.
  if (s._loopStopped) return false;
  if (s.loop === false || s.loop === 'off' || s.loop === 0) return false;
  if (s.loop === true || s.loop === 'auto' || s.loop === 'on') return true;
  if (/\bLOOP\b/i.test(String(s.name || '')) || /-loop-/i.test(String(key || ''))) return true;
  if (/LOOP\.md|#\s*LOOP\b|Master Controller \(run this on repeat\)|unattended,?\s*no permission/i.test(String(prompt || ''))) {
    return true;
  }
  return false;
}
function loopShouldHalt(text) {
  const t = String(text || '');
  if (/\bSTOP\s+THE\s+LOOP\b/i.test(t)) return true;
  if (/\bLOOP\s*(COMPLETE|DONE|FINISHED)\b/i.test(t)) return true;
  if (/\bBLOCKED\b/i.test(t) && /(cannot proceed|gate|SAFEGUARDS|3-strike|hard stop)/i.test(t)) return true;
  if (/all targets (are )?(done|complete|finished)/i.test(t)) return true;
  if (/no unfinished (item|target)/i.test(t)) return true;
  return false;
}
function armLoopContinue(key) {
  const s = sessions[key];
  if (!s || s._loopStopped) return false;
  if (isSessionBusy(key) && claude.isBusy(key)) return false;
  if ((queues[key] || []).length) return false; // real user queue wins
  // D2: hitting the cap now ALSO sets _loopStopped (same flag a manual ◼
  // stop sets) — without it, _loopContinues stayed pinned at the cap and the
  // next real user send (which only resets on _loopStopped) never re-armed
  // it, so the very next success paused a second time instead of continuing.
  const decision = loopPolicy.nextLoopContinue(s, LOOP_CONTINUE_MAX);
  if (!decision.allow) {
    console.log(`[bridge] loop ${key}: hit max auto-continues (${LOOP_CONTINUE_MAX})`);
    Object.assign(s, decision.patch);
    saveSessions();
    send({
      type: 'notify',
      title: `⏸ ${s.name}: loop pause`,
      body: `Hit auto-continue cap (${LOOP_CONTINUE_MAX}). Send any message or tap ➤ to resume.`,
      tag: `loop-max-${key}`,
    });
    return false;
  }
  const n = decision.n;
  Object.assign(s, decision.patch);
  saveSessions();
  const follow = LOOP_CONTINUE_PROMPT(n);
  console.log(`[bridge] loop auto-continue #${n} for ${key}`);
  appendTranscript(key, { role: 'user', text: follow, system: true, ts: Date.now() });
  send({ type: 'claude.event', key, ev: { kind: 'user', text: follow } });
  scheduleStart(key, 600, 'drain', () => {
    try {
      startRun(key, follow, { noWalkUp: true });
      emitActivity(key, { kind: 'run', label: `loop · continue #${n}` });
    } catch (e) {
      clearSlotReserve(key);
      console.error(`[bridge] loop continue startRun ${key}:`, e.message);
    }
  });
  send({
    type: 'notify',
    title: `↻ ${s.name}: loop continue #${n}`,
    body: 'Auto-kicking next iteration (◼ stop cancels).',
    tag: `loop-cont-${key}`,
  });
  return true;
}
function maybeArmLoopAfterBg(key) {
  const s = sessions[key];
  if (!s || !s._loopAfterBg) return;
  s._loopAfterBg = false;
  saveSessions();
  if (s._loopStopped || isSessionBusy(key) || (queues[key] || []).length) {
    if ((queues[key] || []).length) drainQueue(key);
    return;
  }
  if (isLoopSession(s, key, '')) armLoopContinue(key);
}

// ── BACKGROUND AGENT FOLLOW-UP (v1.8.7) ────────────────────────────────
// Headless Claude can still spawn Task/Bash with run_in_background despite
// the append-system-prompt policy. When it does, result fires, UI paints
// ✓ done, and orphans keep working with no reply path. Poll `claude agents
// --json` for the session cwd; when busy count drops to 0 after having been
// >0, auto-send a resume turn so results land in the chat.
const bgFollowUps = new Map(); // key -> interval
function toolsLookBackground(tools) {
  if (!Array.isArray(tools) || !tools.length) return false;
  return tools.some((t) => {
    const n = String(t?.name || t || '');
    const inp = String(t?.input || '');
    return /Task|Agent/i.test(n) || /run_in_background|background\s*[:=]\s*true/i.test(inp);
  });
}
function listClaudeAgents(cwd) {
  try {
    const out = execSync('claude agents --json --all', {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
      cwd: cwd || process.env.USERPROFILE,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const j = JSON.parse(out || '[]');
    return Array.isArray(j) ? j : [];
  } catch { return []; }
}
function clearBackgroundFollowUp(key) {
  const t = bgFollowUps.get(key);
  if (t) clearInterval(t);
  bgFollowUps.delete(key);
  const s = sessions[key];
  if (s && s._bgFollowUp) {
    s._bgFollowUp = false;
    try { saveSessions(); } catch {}
  }
}
function armBackgroundFollowUp(key, cwd) {
  clearBackgroundFollowUp(key);
  const s = sessions[key];
  if (!s) return;
  s._bgFollowUp = true;
  saveSessions();
  send({
    type: 'claude.event', key,
    ev: { kind: 'activity', phase: 'background', name: 'agents' },
  });
  // Keep the card looking mid-run so Lenny doesn't think it's idle.
  reserveSlot(key, 'rehydrate'); // long hold; re-armed each tick while waiting
  let sawBusy = false;
  let ticks = 0;
  const MAX_TICKS = 120; // 120 × 15s = 30 min
  const handle = setInterval(() => {
    ticks += 1;
    if (ticks > MAX_TICKS) {
      clearBackgroundFollowUp(key);
      clearSlotReserve(key);
      send({
        type: 'claude.event', key,
        ev: { kind: 'hang', idleSec: ticks * 15, idleMs: ticks * 15_000 },
      });
      return;
    }
    if (isSessionBusy(key) && claude.isBusy(key)) {
      // A real user turn / failover took the slot — abandon silent follow-up.
      clearBackgroundFollowUp(key);
      return;
    }
    const agents = listClaudeAgents(cwd);
    const here = cwd
      ? agents.filter((a) => {
          const ac = String(a.cwd || '').replace(/[\\/]+$/, '').toLowerCase();
          const cc = String(cwd).replace(/[\\/]+$/, '').toLowerCase();
          return ac === cc || ac.startsWith(cc + '\\') || ac.startsWith(cc + '/');
        })
      : agents;
    const busyN = here.filter((a) => /busy|running|active/i.test(String(a.status || ''))).length;
    if (busyN > 0) {
      sawBusy = true;
      reserveSlot(key, 'rehydrate');
      send({
        type: 'claude.event', key,
        ev: { kind: 'activity', phase: 'background', name: `${busyN} agent(s)` },
      });
      // sessions broadcast so list shows running via slot hold
      send({ type: 'sessions', sessions: sessionList() });
      return;
    }
    if (!sawBusy && ticks < 4) {
      // Agents may not register instantly — wait ~1 min before giving up.
      reserveSlot(key, 'rehydrate');
      return;
    }
    // Settled (or never appeared). Drop hold and, if we saw work, ask for the report.
    clearBackgroundFollowUp(key);
    clearSlotReserve(key);
    if (!sawBusy) {
      send({ type: 'sessions', sessions: sessionList() });
      // No bg agents after all — still may owe a LOOP continue.
      maybeArmLoopAfterBg(key);
      return;
    }
    if (isSessionBusy(key)) return;
    // Report turn owns the next done; clear deferred loop (report success re-arms).
    {
      const ss = sessions[key];
      if (ss && ss._loopAfterBg) { ss._loopAfterBg = false; saveSessions(); }
    }
    const follow = '[SYSTEM — background agents finished]\n'
      + 'One or more background agents/tasks you started have completed. '
      + 'Summarize their results, fold anything useful into this chat, and continue the user\'s goal. '
      + 'Do not re-launch the same background work.';
    console.log(`[bridge] bg-followup ${key}: agents settled — auto-resuming for report`);
    appendTranscript(key, {
      role: 'user', text: follow, system: true, ts: Date.now(),
    });
    send({ type: 'claude.event', key, ev: { kind: 'user', text: follow } });
    scheduleStart(key, 400, 'drain', () => {
      try {
        startRun(key, follow, { noWalkUp: true });
        emitActivity(key, { kind: 'run', label: 'bg agents done · report' });
      } catch (e) {
        clearSlotReserve(key);
        console.error(`[bridge] bg-followup startRun ${key}:`, e.message);
      }
    });
  }, 15_000);
  bgFollowUps.set(key, handle);
  console.log(`[bridge] bg-followup armed for ${key}`);
}

// ── INTER-RUN SLOT RESERVATION (v1.8.1) ─────────────────────────────────
// After wall `done` / queue splice, runners clear isBusy before the delayed
// successor startRun (failover 450ms, drain 300ms, resume-retry 400ms).
// Without a hold, phone claude.send takes the free slot → wall'd turn dropped
// or queued items start as a parallel race. Reserve until startRun (or stop).
// pendingStart holds the setTimeout handle so claude.stop can cancel the
// successor before it fires (stop must mean stop — not "stop then re-run").
const slotReserve = new Map(); // key -> { until, reason, ttlTimer }
const pendingStart = new Map(); // key -> timeout handle
const SLOT_TTL = {
  failover: 2500,  // 450ms delay + start lag
  drain: 2000,     // 300ms delay + start lag
  resume: 2000,    // 400ms re-prime retry
  stuck: 6000,     // staggered stuck-recovery can be delayed
  rehydrate: 14000, // boot full-archive reread (staggered)
  unstuck: 4000,   // manual phone-side unstick re-prime
  unstuckScan: 22000, // H2: held while the async orphan scan runs (PowerShell ≤20 s)
  diffstat: 6000,  // H2: held while the async post-turn git strip runs (≤4 s)
  attachments: 90000, // Bounded media snapshot + optional Shelf upload before done.
  usage: 180000,   // v1.9.29: a cap is verified (meter read or a tiny probe, ≤150 s) before the turn re-runs or walks
};
function clearSlotReserve(key) {
  const prev = slotReserve.get(key);
  if (prev?.ttlTimer) clearTimeout(prev.ttlTimer);
  slotReserve.delete(key);
}
function cancelPendingStart(key) {
  const t = pendingStart.get(key);
  if (t) clearTimeout(t);
  pendingStart.delete(key);
}
function scheduleStart(key, delayMs, reason, fn, _waits = 0) {
  cancelPendingStart(key);
  reserveSlot(key, reason);
  const handle = setTimeout(() => {
    pendingStart.delete(key);
    // v1.9.19: a stopped run releases its busy slot on the CLI's close (~300 ms
    // after the tree-kill). Never start the successor into 'session busy' —
    // wait it out in 100 ms steps, bounded at 4 s, slot still held.
    if (claude.isStopping && claude.isStopping(key) && _waits < 40) {
      scheduleStart(key, 100, reason, fn, _waits + 1);
      return;
    }
    try { fn(); }
    catch (e) {
      clearSlotReserve(key);
      console.error(`[bridge] scheduleStart ${reason} ${key}:`, e.message || e);
    }
  }, delayMs);
  pendingStart.set(key, handle);
}
function reserveSlot(key, reason) {
  const ms = SLOT_TTL[reason] || 2500;
  const until = Date.now() + ms;
  const prev = slotReserve.get(key);
  if (prev?.ttlTimer) clearTimeout(prev.ttlTimer);
  // Keep the later deadline if already reserved longer (e.g. failover then drain).
  const holdUntil = prev && prev.until > until ? prev.until : until;
  const remain = Math.max(50, holdUntil - Date.now());
  const ttlTimer = setTimeout(() => {
    const cur = slotReserve.get(key);
    if (cur && Date.now() >= cur.until) slotReserve.delete(key);
  }, remain + 30);
  slotReserve.set(key, { until: holdUntil, reason, ttlTimer });
}
function isSlotHeld(key) {
  const r = slotReserve.get(key);
  if (!r) return false;
  if (Date.now() > r.until) { clearSlotReserve(key); return false; }
  return true;
}
// Session "busy" for send/queue/snapshot: live run OR reserved inter-run gap
// OR waiting on orphaned background agents (v1.8.7 follow-up poll).
function isSessionBusy(key) {
  const s = sessions[key];
  return claude.isBusy(key) || isSlotHeld(key) || !!(s && s._bgFollowUp);
}

// H2 (slice 6): the post-run change strip (git diff name-status + --stat +
// --name-only, status fallback), the repo.diff patch peek and the unstick
// orphan scan all live in lib/async-exec.js now — async execFile under a
// timeout (git <=4 s, PowerShell <=20 s), never on the main thread, and the git
// reads are skipped outright when the repo sits on a non-system drive (G:
// Drive mounts are where git hangs). Same output shapes as the old execSync
// versions (see that file).

// Peek the next failover target without switching (used to soft-mark quota done events).
// MONEY-GUARD: never offer Claude / metered as a silent next hop (even as
// explicit s.fallback — billable fallback must be a manual helm pick only).
function peekFailoverNext(s, provider) {
  s._foTried = s._foTried || [];
  return turnErrors.nextHelm(s.sharedPolicy?.rungs?.map(r=>r.provider)||[s.fallback, ...FAILOVER_ORDER], {
    current: provider,
    tried: s._foTried,
    accept: (p) => !!(p && claude.PROVIDERS[p] && !isAutoForbidden(p)
      && !providerWalled(p) && claude.meta(p).available
      && (p !== 'anthropiccredits' || claudeLaneOk(p))),
  });
}

/* ---- context tracking + seamless rollover ----
   Every run's result carries token usage. When a session crosses
   ROLLOVER_PCT we auto-run the wrap-it-up close-out in the OLD context
   (vault save + continuation brief), then the next user message silently
   starts a FRESH claude session primed with the VERBATIM recent transcript
   (the brief rides along only as orientation for older context). The Mothership
   transcript is ours (per-key JSONL), so the chat scrolls seamlessly
   across parts — s.part counts the stitched claude sessions (the ticks). */

const ROLLOVER_PCT = 92; // fire before the CLI's own ~95% auto-compact beats us to it
// Carried-state budgets (fresh-eyes #9): the same sizes as the old bare
// .slice(0, 14_000) / .slice(0, 24_000), now in tokens and cut per heading at
// line boundaries by lib/carried-state.js — never mid-sentence.
const STATE_TOKEN_BUDGET = 3_500;
const BRIEF_TOKEN_BUDGET = 6_000;

// USAGE DIET (v1.8.17 + v1.9.10): cap CONVERSATION at a token budget, not a
// % of the model window. 1M-context models used to move the 92% roll point
// to ~920k; the 160k cap keeps forever-chats at the economics the design
// assumed. v1.9.10: do NOT count a CLI's skill/tool prompt-cache toward that
// cap (Grok was rolling every turn on 500k–780k cache_read of the catalog).
// Measurement + turn-1/helm-change guards live in lib/ctx-meter.js. Config:
// rolloverTokenCap.
// v1.9.19 (fresh-eyes #2): the 160k cap is now PER HELM. It stays the cap for
// metered helms — and for Claude, whose subscription usage windows are the diet
// this cap was built for (a 1M Claude model must NOT cap at 920k). Flat-rate
// helms (Grok 500k, Antigravity 1M, opencode) roll at 92% of their own window:
// Grok used to roll every 2.2 user turns against 160k. An explicit
// rolloverTokenCap in config.json still overrides both (null = per-helm).
const ROLLOVER_TOKEN_CAP = Number(cfg.rolloverTokenCap) > 0
  ? Math.max(60_000, Number(cfg.rolloverTokenCap))
  : null;
function isMeteredHelm(provider) {
  if (provider === 'anthropic' || provider === 'anthropiccredits') return true;
  let m = null;
  try { m = claude.meta(provider); } catch {}
  return !!(m && m.metered);
}

// Conversation size for helms with no readable native session file. The
// estimate itself (and its calibration) lives in lib/ctx-meter.js so it is
// unit-tested; here we just supply this part's turns and carried preamble.
function estimateFillFromTranscript(key, session) {
  return ctxMeter.estimateFill(readTranscript(key, 400), session && session._ctxPrimedChars);
}

// The measurement ladder. Best available source wins; every rung returns a
// SIZE, never spend. Rungs, in order:
//
//   1. Claude's own session jsonl        exact, and the only helm with a
//                                        readable harness floor to subtract
//   2. the helm's own store              lib/ctx-sources.js — Grok's
//                                        signals.json, opencode's sqlite,
//                                        gemini-cli's chat log, plus a
//                                        generic discovery pass so a helm we
//                                        have never seen still gets measured
//   3. runner says it is already a fill   single-call REST helms and opencode
//                                        report a size, not a sum
//   4. turnInputSum / apiCalls           universal; median 1.00 against
//                                        ground truth over 228 real turns
//   5. our transcript estimate           chars + tools, leans low
//
// Falling off the end leaves computeCtx on the spend heuristic, which is
// display-only and can never trigger a rollover.
function measureFill(ev, key, session) {
  const s = session || {};
  const helm = s.provider || DEFAULT_PROVIDER;
  let window = 0;
  try { window = ctxMeter.windowLimit(ev || {}); } catch { window = 0; }
  const opts = {
    helm,
    sessionId: (ev && ev.sessionId) || s.claudeSessionId || null,
    cwd: s.repo || null,
    window,
    session: s,
  };
  try {
    const native = ctxMeter.measureNative(session, ev, {});
    if (native) return native;
  } catch { /* unreadable native file — fall through */ }
  try {
    const own = ctxSources.nativeFill(helm, opts);
    if (own) return own;
  } catch { /* helm store missing or unreadable — fall through */ }
  try {
    const exact = ctxSources.exactFill(ev, opts);
    if (exact) return exact;
  } catch { /* runner did not claim an exact fill — fall through */ }
  try {
    const byCalls = ctxSources.callsFill(ev, s, opts);
    if (byCalls) return byCalls;
  } catch { /* no call count — fall through */ }
  try {
    return estimateFillFromTranscript(key, session);
  } catch { return null; }
}

// Agent Core slice 26 (Q3): the build-session memory line. Claude 500k on
// every Claude model; every other helm 92% of its real window (registry, or
// the window the helm itself reported when the registry has none). Agent Core
// loads asynchronously at boot; until it has, there is no line (no roll, the
// CLI's own compaction stays the backstop) and the gauge keeps its old reading.
function agentCore() {
  const core = carlMemory.coreSync();
  if (!core) carlMemory.loadCore().catch((e) => console.error(`[rollover] Agent Core did not load: ${e.message}`));
  return core;
}
agentCore();
function sessionLine(helm, model, window) {
  const core = agentCore();
  if (!core) return null;
  try { return rollover.lineForSession(core, { provider: helm, model, window }); }
  catch (e) { console.error(`[rollover] no line for ${helm}/${model || 'default'}: ${e.message}`); return null; }
}

function computeCtx(ev, session, key, provider) {
  const helm = provider || (ev && ev.provider) || (session && session.provider) || DEFAULT_PROVIDER;
  const fill = measureFill(ev, key, session);
  const ctx = ctxMeter.computeCtx(ev, session, {
    rolloverTokenCap: ROLLOVER_TOKEN_CAP,
    metered: isMeteredHelm(helm),
    fill,
  });
  if (!ctx) return ctx;
  return rollover.withLine(ctx, sessionLine(helm, session && session.model, rollover.reportedWindow(ev, fill)));
}

// Sequential drain: one queue item → one run. Never smash-join with "\n\n"
// (multi-step away work used to fuse into a single fused prompt). After each
// run finishes, the done-handler calls drainQueue again for the next item.
// Edit/cancel/clear stay valid on remaining items while the current one runs.
function finishQueuedWork(key, outcome, reason) {
  const item = durableQueue.active(key);
  if (item) durableQueue.finish(key, item.id, outcome, reason);
  emitQueue(key);
}
function drainQueue(key) {
  if (isSessionBusy(key)) return;
  // A retry that could not start must retain its request, never skip ahead.
  if (durableQueue.active(key)) {
    finishQueuedWork(key, 'uncertain', 'The runner ended without a completion receipt. Review prior results and external actions before retrying.');
    return;
  }
  const item = durableQueue.claim(key);
  if (!item) return;
  emitQueue(key);
  scheduleStart(key, 300, 'drain', async () => {
    if (sessions[key]) sessions[key]._tRecv = item.tRecv || item.ts || Date.now();
    try {
      if (sessions[key]?.sharedRouting || sessions[key]?.sharedPolicy) {
        reserveSlot(key, 'usage');
        await prepareSharedSession(key, { reserved: true });
      }
      // Stop/archive while the meter is being read must remain final. A newer
      // lease for the same request is a different attempt and owns its launch.
      if (!sessions[key] || sessions[key].archived || durableQueue.active(key)?.lease?.id !== item.lease.id) return;
      startRun(key, item.prompt, { model: item.model || undefined, explicitModel: item.explicitModel, fresh: item.fresh });
    }
    catch (e) {
      clearSlotReserve(key);
      if (durableQueue.active(key)?.lease?.id !== item.lease.id) return;
      finishQueuedWork(key, e.queueOutcome || 'failed', e.message);
      send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `queued run failed: ${e.message}` } });
    }
  });
}

// Wake requests waiting for another conversation's slot, even when their own
// chat has no further events. A held request never blocks the ones behind it
// (1.9.121); a capacity hold re-enters the line every 10 minutes, six times.
const CAPACITY_RETRY_MS = 10 * 60 * 1000;
const queuePump = setInterval(() => {
  try {
    for (const key of durableQueue.requeueCapacity(CAPACITY_RETRY_MS)) emitQueue(key);
    // 1.9.122: a brain just came back → held requests go now, not in 10 min.
    if (wallsCleared) { wallsCleared = false; for (const key of durableQueue.requeueCapacity(0, 50)) emitQueue(key); }
    for (const key of durableQueue.pendingKeys()) {
      if (!durableQueue.hasCapacity()) break;
      if (sessions[key] && !sessions[key].archived) drainQueue(key);
    }
  } catch (e) { console.error('[queue] drain retained work:', e.message); }
}, 1000);
queuePump.unref();
const queueHeartbeat = setInterval(() => {
  try { for (const key of durableQueue.maintain(isSessionBusy)) emitQueue(key); }
  catch (e) { console.error('[queue] heartbeat failed; work retained:', e.message); }
}, 15000);
queueHeartbeat.unref();

// ── STUCK-QUEUE RECOVERY (v1.7.7) ────────────────────────────────────────
// After a Claude spend-limit wall, isBusy stayed true while claude.exe
// lingered → every phone message was marked queued:true. Bridge restarts
// wipe the in-memory queue, so the card sat "Still dead" forever even though
// the user turns were on disk. On first connect each process, re-fire those
// trailing unanswered users (combined) with handoff re-prime armed.
let _stuckRecoveryArmed = false;
function scheduleStuckRecovery() {
  if (_stuckRecoveryArmed) return;
  _stuckRecoveryArmed = true;
  setTimeout(() => {
    try { recoverStuckSessions(); }
    catch (e) { console.error('[bridge] stuck recovery failed:', e.message); }
  }, 2500);
}
// ── BOOT REHYDRATE (v1.8.4, lazy by default since v1.8.13) ───────────────
// Host/process restarts wipe agent working memory. On every bridge boot we
// arm handoff re-prime so the NEXT real user turn injects full archive
// (index + state + tail). We do NOT auto-fire silent rehydrate runs across
// the whole fleet — that stampeded ~40 CLIs, flapped the hub WS, and made
// every chat look like it was "restarting" (2026-07-28 thrash after recycle).
// Opt-in: config.bootRehydrateAutoMax = N (0 default) + bootRehydrateRecentMs.
let _bootRehydrateArmed = false;
function scheduleBootRehydrate() {
  if (_bootRehydrateArmed) return;
  _bootRehydrateArmed = true;
  setTimeout(() => {
    try { bootRehydrateSessions(); }
    catch (e) { console.error('[bridge] boot rehydrate failed:', e.message); }
  }, 4000); // after stuck recovery (2500) starts scheduling
}
// Batched: a restart with 25-35 live sessions used to walk all of them in one
// synchronous pass (each doing a transcript read) at the exact moment the
// bridge most needs its event loop free to answer the WS heartbeat. Even with
// readTranscript() now tail-reading, a handful of setImmediate breaks costs
// nothing and removes the failure mode entirely — the heartbeat/ping timers
// and any incoming RPC get a turn between batches instead of waiting for all
// 30-odd sessions to finish first.
const BOOT_REHYDRATE_BATCH = 5;
function bootRehydrateSessions() {
  const skipKey = /e2e|recap-e2e|queue-e2e/i;
  const entries = Object.entries(sessions);
  let armed = 0;
  let i = 0;
  const processBatch = () => {
    const end = Math.min(i + BOOT_REHYDRATE_BATCH, entries.length);
    for (; i < end; i++) {
      const [key, s] = entries[i];
      // Per-item try/catch: the original single-pass loop let one bad session
      // abort the whole rehydrate; batching across setImmediate ticks means the
      // outer try/catch in scheduleBootRehydrate only covers the FIRST batch, so
      // this is now the safety net for every batch, not a behavior change.
      try {
        if (!s || s.archived) continue;
        if (skipKey.test(key) || skipKey.test(s.name || '')) continue;
        if (!hasPrimableHistory(key)) continue;
        const multi = (s.part && s.part > 1) || !!s.persistentState;
        if (!multi) {
          // Brand-new cards: only force re-prime when native resume is already gone.
          if (!s.claudeSessionId) s.handoff = true;
          continue;
        }
        // USAGE DIET (v1.8.17): native --resume sessions live ON DISK and survive
        // bridge/host restarts — the old unconditional `s.handoff = true` here threw
        // away a perfectly valid resume and re-paid a ~50k-token full-archive prime
        // on EVERY multi-part card after EVERY bounce. Arm the re-prime only when
        // the native id is already gone; a stale/poisoned id is caught at run time
        // by the isResumeError retry (drops id → full re-prime) and the hang ladder.
        const rearmed = !s.claudeSessionId;
        if (rearmed) s.handoff = true;
        s._resumeRetried = false;
        s.rolling = false;
        // Halt LOOP auto-continues across a host bounce — user must re-enable by sending.
        if (isLoopSession(s, key, '')) {
          s._loopStopped = true;
          s._loopAfterBg = false;
          s._loopContinues = 0;
        }
        if (rearmed) armed++;
      } catch (e) {
        console.error(`[bridge] boot rehydrate ${key} failed:`, e.message);
      }
    }
    if (i < entries.length) { setImmediate(processBatch); return; }
    finishMainPass();
  };
  const finishMainPass = () => {
    try {
      saveSessions();
      console.log(`[bridge] boot rehydrate: armed lazy handoff on ${armed} session(s) (native resume kept where valid)`);
      bootRehydrateAutoPass();
    } catch (e) {
      console.error('[bridge] boot rehydrate final pass failed:', e.message);
    }
  };
  processBatch();
}
function bootRehydrateAutoPass() {
  const skipKey = /e2e|recap-e2e|queue-e2e/i;
  // Auto silent rereads are opt-in and capped. Default 0 = phone stays calm.
  const autoMax = Math.max(0, Number(cfg.bootRehydrateAutoMax) || 0);
  if (!autoMax) {
    console.log('[bridge] boot rehydrate: lazy only (bootRehydrateAutoMax=0) — next user turn re-primes');
    return;
  }
  const recentMs = Math.max(60_000, Number(cfg.bootRehydrateRecentMs) > 0
    ? Number(cfg.bootRehydrateRecentMs)
    : 48 * 3600_000);
  const cutoff = Date.now() - recentMs;
  const candidates = [];
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || s.archived) continue;
    if (skipKey.test(key) || skipKey.test(s.name || '')) continue;
    if (!(s.part > 1 || s.persistentState)) continue;
    if (isLoopSession(s, key, '')) continue; // never auto-kick LOOP cards
    if ((s.lastUsed || 0) < cutoff) continue;
    if (isSessionBusy(key) || isSlotHeld(key) || pendingStart.has(key)) continue;
    const { texts } = trailingUnansweredUsers(key);
    if (texts.length) continue; // stuck recovery owns these
    if (!hasPrimableHistory(key)) continue;
    candidates.push([key, s]);
  }
  candidates.sort((a, b) => (b[1].lastUsed || 0) - (a[1].lastUsed || 0));
  const pick = candidates.slice(0, autoMax);

  let r = 0;
  for (const [key] of pick) {
    const delay = 5000 + r * 8000; // wider stagger than the old 6s stampede
    const uiLine = '[system rehydrate after host restart — reloading full conversation archive]';
    const rehydratePrompt =
      '[SYSTEM REHYDRATE AFTER HOST/PROCESS RESTART — your working memory was cleared. '
      + 'The preamble above is your full memory reload: PERSISTENT STATE + FULL CONVERSATION INDEX + VERBATIM RECENT TRANSCRIPT. '
      + 'Ingest them completely. Reply with EXACTLY one short line, nothing else:\n'
      + '`✓ rehydrated · part N · next: <one-line current task from state/index>`\n'
      + 'Do NOT re-do work. Do NOT greet. Do NOT dump a long summary. Do NOT claim you lack earlier context — the archive is in the preamble and recall.mjs.]';

    console.log(`[bridge] boot rehydrate: schedule ${key} in ${delay}ms (auto ${r + 1}/${pick.length})`);
    scheduleStart(key, delay, 'rehydrate', () => {
      try {
        appendTranscript(key, { role: 'user', text: uiLine, system: true, ts: Date.now() });
        send({ type: 'claude.event', key, ev: { kind: 'user', text: uiLine } });
        startRun(key, rehydratePrompt, { rehydrate: true });
      } catch (e) {
        clearSlotReserve(key);
        console.error(`[bridge] boot rehydrate startRun ${key}:`, e.message);
      }
    });
    r++;
  }
  if (r) console.log(`[bridge] boot rehydrate: scheduled ${r} silent reread run(s) (capped)`);
  else console.log('[bridge] boot rehydrate: no auto-runs needed');
}

// Orphan CLI kill (PowerShell scan + taskkill) moved to lib/async-exec.js
// killOrphanCliForSession — async, PowerShell <=20 s (H2, slice 6).

// Operator-triggered unstick (phone "Session stuck" button).
// Same medicine as tools/unstuck-session.mjs + hang re-prime:
// stop → orphan kill → drop poisoned resume → handoff re-prime → recovery turn.
async function manualUnstuck(key, { recover = true } = {}) {
  const s = sessions[key];
  if (!s) return { error: 'unknown session' };
  const poisonedSid = s.claudeSessionId ? String(s.claudeSessionId) : null;
  const activePrompt = s._activePrompt || null;
  // Capture unanswered work BEFORE the system breadcrumb is written.
  const { texts: trailing } = trailingUnansweredUsers(key);
  const wasBusy = isSessionBusy(key);
  const provider = s.provider || DEFAULT_PROVIDER;

  // 1) Stop live runner + pending work (mirrors claude.stop cleanup).
  durableQueue.clear(key, { includeActive: true });
  cancelPendingStart(key);
  clearSlotReserve(key);
  clearHangWatch(key);
  try { clearBackgroundFollowUp(key); } catch {}
  try { claude.stop(key); } catch {}
  try { claude.stop(`${key}__opinion`); } catch {}

  // 2) Drop poisoned --resume; Mothership transcript is the memory.
  // H2 (slice 6): this now runs BEFORE the orphan scan, which is async (it used
  // to be a PowerShell execSync that froze the whole bridge for up to 20 s) —
  // nothing that starts while the scan runs may reuse the poisoned id, and the
  // slot stays reserved for the scan so a phone send in that window queues.
  s.claudeSessionId = null;
  s.handoff = true;
  s._activePrompt = null;
  s._activeProvider = null;
  s._activeRunId = null;
  s._hangRetried = false;
  s._hangEscalated = false;
  s._hangKill = false;
  s._resumeRetried = false;
  s._loopStopped = true;
  s._loopAfterBg = false;
  s.rolling = false;
  saveSessions();
  emitQueue(key);

  // 3) Kill orphans still holding the native id (stop alone can leave them).
  reserveSlot(key, 'unstuckScan');
  let killed = [];
  try { killed = await asyncExec.killOrphanCliForSession(poisonedSid); } catch {}
  if (!sessions[key]) { clearSlotReserve(key); return { error: 'unknown session' }; }

  send({ type: 'claude.event', key, ev: { kind: 'stopped', reason: 'unstuck' } });
  emitActivity(key, {
    kind: 'stop',
    label: poisonedSid
      ? `unstuck · dropped resume · killed ${killed.length}`
      : `unstuck · re-prime · killed ${killed.length}`,
  });

  const uiLine = '[system — operator unstuck: runner stopped, native resume cleared, re-priming]';
  try {
    appendTranscript(key, { role: 'user', text: uiLine, system: true, ts: Date.now() });
    send({ type: 'claude.event', key, ev: { kind: 'user', text: uiLine } });
  } catch {}

  let recovery = null;
  if (recover) {
    const body = (activePrompt && String(activePrompt).trim())
      || (trailing.length ? trailing.filter((t) => !/^\[system /i.test(t)).join('\n\n') : null)
      || null;
    const cleanBody = body && String(body).trim() ? String(body).trim() : null;
    const recoveryPrompt = cleanBody
      ? ('[SYSTEM — operator tapped Session stuck in Mothership. Unstick complete '
        + '(runner stopped; poisoned native resume dropped; re-primed from Mothership transcript). '
        + 'Continue the work below NOW. Be concise on status if mid-loop; do not restart a finished multi-hour job.]\n\n'
        + cleanBody)
      : ('[SYSTEM — operator tapped Session stuck in Mothership. Unstick complete '
        + '(runner stopped; poisoned native resume dropped; re-primed from Mothership transcript). '
        + 'Answer NOW with brief status: what you were doing, whether anything is still running, and what happens next. '
        + 'Prefer continue existing work; do not invent a new plan.]');
    recovery = cleanBody ? 'replay' : 'status';
    console.log(`[unstuck] ${key}: recover=${recovery} provider=${provider} killed=${killed.length} sid=${poisonedSid ? poisonedSid.slice(0, 12) + '…' : 'none'}`);
    scheduleStart(key, 500, 'unstuck', () => {
      try {
        startRun(key, recoveryPrompt, { noWalkUp: true });
        emitActivity(key, {
          kind: 'run',
          label: `unstuck · ${recovery} · ${claude.meta(provider).short}`,
          provider,
        });
      } catch (e) {
        clearSlotReserve(key);
        console.error(`[unstuck] startRun ${key}:`, e.message);
        appendTranscript(key, {
          role: 'assistant', text: '', ok: false,
          error: `unstuck recovery failed: ${e.message}`,
          provider, ts: Date.now(),
        });
        send({
          type: 'claude.event', key,
          ev: { kind: 'done', ok: false, error: `unstuck recovery failed: ${e.message}`, provider },
        });
        drainQueue(key);
      }
    });
  } else {
    console.log(`[unstuck] ${key}: stop-only (no recover) killed=${killed.length}`);
    // Release the scan's hold; a turn the phone sent while it ran was queued.
    clearSlotReserve(key);
    try { drainQueue(key); } catch {}
  }

  send({
    type: 'notify',
    title: `🔄 ${s.name}: unstuck`,
    body: recovery
      ? (poisonedSid
        ? 'Stopped, dropped native resume, re-priming recovery turn.'
        : 'Stopped and re-priming recovery turn.')
      : 'Stopped and cleared native resume.',
    tag: `unstuck-${key}`,
  });
  send({ type: 'sessions', sessions: sessionList() });

  return {
    ok: true,
    key,
    name: s.name,
    wasBusy,
    killed,
    droppedSid: !!poisonedSid,
    recovery,
    provider,
  };
}

const STUCK_MAX_REPLAYS = 2;
function recoverStuckSessions() {
  let n = 0;
  const now = Date.now();
  for (const [key, s] of Object.entries(sessions)) {
    if (!s || s.archived) continue;
    if (isSessionBusy(key)) continue;
    // Durable jobs own their recovery; interrupted work stays held for review.
    if (durableQueue.has(key)) { emitQueue(key); drainQueue(key); continue; }
    const { texts: trailing, anyQueued, lastTs } = trailingUnansweredUsers(key);
    if (!trailing.length) continue;
    // Only recover cards that look "dead after a wall" — not a brand-new
    // session where the user just typed and a run is about to start.
    // Signals: queued:true user, prior assistant/handoff/rollover, multi-part
    // forever-chat, handoff/state armed, OR the last user turn is >90s old
    // (missed run — safe to re-fire without racing a live send).
    const recent = readTranscript(key, 30);
    const hasPriorWork = recent.some((t) => t && (
      t.role === 'assistant' || t.role === 'handoff' || t.role === 'rollover'
      || (t.role === 'user' && t.queued)
    ));
    const staleEnough = lastTs && (now - lastTs) > 90_000;
    if (!anyQueued && !hasPriorWork && !(s.part > 1) && !s.persistentState && !s.handoff && !staleEnough) continue;

    const combined = trailing.join('\n\n');
    // Bounded (fresh-eyes #10): boot recovery used to replay the same failed
    // turn on EVERY boot with no counter — one session was replayed on nine
    // boots. Persisted per session, keyed by the stuck content so a new stuck
    // turn gets its own two tries; any ok turn clears it (done handler).
    const stuckSig = crypto.createHash('sha1').update(combined).digest('hex').slice(0, 12);
    if (s._stuckSig === stuckSig) s._stuckAttempts = (s._stuckAttempts || 0) + 1;
    else { s._stuckSig = stuckSig; s._stuckAttempts = 1; }
    if (s._stuckAttempts > STUCK_MAX_REPLAYS) {
      const err = `stuck recovery gave up: replayed ${STUCK_MAX_REPLAYS}× across boots without a reply`;
      console.warn(`[bridge] stuck recovery: ${key} — ${err}; marking the turn failed`);
      s.handoff = true; // whatever runs next still re-primes from the transcript
      s._stuckAttempts = 0;
      s._stuckSig = null;
      saveSessions();
      // The failed assistant row ends the trailing-unanswered run, so the next
      // boot sees nothing to replay; the phone shows a red bubble, not silence.
      appendTranscript(key, { role: 'assistant', text: '', ok: false, error: err, provider: s.provider || undefined, ts: Date.now() });
      send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: err, provider: s.provider || DEFAULT_PROVIDER } });
      send({ type: 'notify', title: `✗ ${s.name}: stuck turn abandoned`, body: 'Replayed twice across restarts with no reply. Send it again to retry.', tag: `stuck-${key}` });
      continue;
    }
    s.handoff = true; // force re-prime from transcript + state
    s.claudeSessionId = null;
    s._resumeRetried = false;
    s.rolling = false;
    // Money-guard first (leave stranded Claude), then walk-up to free home.
    // Never re-fire stuck turns on Claude when a free helm is available.
    try { maybeLeaveBillable(key); } catch {}
    try { maybeWalkUp(key); } catch {}
    if (isAutoForbidden(s.provider || DEFAULT_PROVIDER)
      && !isAutoForbidden(sessionPreferred(s))) {
      const target = pickFreeHelm(sessionPreferred(s));
      if (target && target !== s.provider) {
        try {
          switchProvider(key, target, { auto: true, reason: 'stuck-recovery-money-guard' });
        } catch (e) {
          console.error(`[bridge] stuck recovery leave-claude ${key}:`, e.message);
        }
      }
    }
    saveSessions();
    // Stagger so 7 dead forever-chats don't all spawn Grok at once.
    const delay = n * 4000;
    console.log(`[bridge] stuck recovery: ${key} → replaying ${trailing.length} unanswered user turn(s) on ${s.provider} in ${delay}ms (attempt ${s._stuckAttempts}/${STUCK_MAX_REPLAYS})`);
    scheduleStart(key, delay, 'stuck', () => {
      // noWalkUp: we already decided helm above (walk-up or forced flat-rate).
      try { startRun(key, combined, { noWalkUp: true }); }
      catch (e) {
        clearSlotReserve(key);
        console.error(`[bridge] stuck recovery startRun ${key}:`, e.message);
      }
    });
    n++;
  }
  if (n) console.log(`[bridge] stuck recovery: scheduled ${n} session(s)`);
  else console.log('[bridge] stuck recovery: nothing stuck');
}

// Runtime wiring rather than a require, so bridge.js and ms-sweep.js do not
// have to require each other. Deliberately handed the SAME archive and wrap
// functions the buttons call — a sweep that used its own copies would drift
// from what a single tap does.
msSweep.configure({
  dataDir: DATA,
  getSessions: () => sessions,
  saveSessions: () => saveSessions(),
  isSessionBusy: (k) => isSessionBusy(k),
  archiveSession: (key, cb) => cb(archiveSession(key)),
  wrapSession: (key, done) => wrapMothershipSession(
    key,
    (r) => { if (r && r.error) done(r); },
    done,
  ),
});

/** Put a chat away: stop it, hide the card, keep everything. Reversible. */
function archiveSession(key) {
  const s = sessions[key];
  if (!s) return { error: 'unknown session' };
  durableQueue.clear(key, { includeActive: true });
  cancelPendingStart(key);
  clearSlotReserve(key);
  claude.stop(key);
  s.archived = true;
  saveSessions();
  send({ type: 'sessions', sessions: sessionList() });
  return { ok: true };
}

/**
 * Wrap one Mothership chat into the vault.
 *
 * `cb` acknowledges the START. `onDone` — optional — fires when the turn has
 * finished AND its claimed vault files have been checked on disk, which is the
 * only signal the sweep is allowed to archive on. A wrap that "succeeded" but
 * cannot name a page it wrote comes back `unverified`, and unverified chats
 * stay exactly where they are.
 */
function wrapMothershipSession(key, cb, onDone) {
  const s = sessions[key];
  if (!s) return cb({ error: 'unknown session' });
  if (isSessionBusy(key)) return cb({ error: 'session is busy' });
  if (s.wrapState === 'wrapping') return cb({ ok: true, already: true });
  const wrapStartedAt = Date.now();

  s.wrapState = 'wrapping';
  s.wrapError = null;
  saveSessions();
  send({ type: 'sessions', sessions: sessionList() });

  const nextPart = (s.part || 1) + 1;
  const wrapPrompt =
    `[MANUAL CONTEXT WRAP-UP — run the wrap-it-up skill on this conversation now:]\n`
    + `1. Wrap it up: run the full close-out per the global CLAUDE.md rules (update the vault project page, log entry, chat summary).\n`
    + `2. Output the PERSISTENT STATE between <state> and </state> tags — a compact LOSSLESS ledger that survives EVERY future rollover, so nothing important can silently drop. Carry the prior persistent state forward and UPDATE it; never remove an item unless it's actually resolved. Headings: PLANS (named, with current step), OPEN TODOS, DECISIONS (dated), KEY FILES/PATHS, POINTERS (where a live value lives — e.g. "meta token: read from .env.master / the worker" — NEVER paste the value; a copied secret goes stale and becomes a confidently-wrong answer), DEAD ENDS (what was tried + why abandoned, so it isn't retried). Stamp volatile facts "as of part ${nextPart - 1}"; a newer fact overrides an older one.\n`
    + `3. Output the continuation brief between <brief> and </brief> tags: the project, repo/paths, the exact current task and its state, decisions made, in-flight work, next steps, and gotchas. `
    + `Everything the next session needs to continue mid-stride. No greetings, nothing outside the tags.
`
    + `4. Finish with one line, exactly this shape, and nothing after it:
`
    + `   WRAPPED <comma-separated list of every vault file you created or appended to, as vault-relative paths>
`
    + `   If you wrote nothing at all the line is still required — write "WRAPPED nothing" and say why above it. `
    + `A missing WRAPPED line is treated as a failed save, and a chat whose save cannot be proven is never archived.`;

  const provider = s.provider || DEFAULT_PROVIDER;
  const agentic = claude.meta(provider).agentic;
  const sharedRung=s.sharedPolicy?.rungs?.find(r=>r.provider===provider);
  if(sharedRung&&(s.sharedDefaults||s.sharedPolicy.source==='override'||s.sharedPolicy.modelSource==='override'||s.sharedPolicy.pin)){
    s.model=sharedRung.model;s.effort=sharedRung.effort||null;
  }
  let wrapFinal = wrapPrompt;
  let wrapResume = agentic ? claudeResumeOrNull(key, provider, s.claudeSessionId) : null;
  if (agentic && !wrapResume && hasPrimableHistory(key)) {
    const tail = buildRolloverTranscript(key);
    wrapFinal =
      (s.persistentState ? `[PERSISTENT STATE — current truth for this wrap:]\n${s.persistentState}\n\n` : '')
      + (tail ? `[VERBATIM RECENT TRANSCRIPT:]\n${tail}\n[End transcript.]\n\n` : '')
      + wrapPrompt;
  }

  try {
    claude.run({
      key, provider, prompt: wrapFinal, cwd: s.repo, model: s.model,
      resumeSessionId: wrapResume,
      history: agentic ? undefined : providerHistory(key),
      onEvent: (ev) => {
        if (ev.kind !== 'done') return;
        // GOVERNED (C12): receipt the wrap turn to the counting gate
        // (purpose 'wrap', its own usage + ms) — until now governed
        // wraps receipted only to the live meter, leaving the counting
        // gate's C12 measurement set at zero. The helper in
        // lib/gate-session.js refuses for ungoverned sessions (no gate
        // call, their path unchanged) and fails open: a gate outage
        // loses only the receipt, never the wrap. Wrap content and
        // authorship are untouched — this only receipts the turn.
        try {
          gateSession().wrapReceipt(key, {
            provider, model: s.model,
            usage: ev.usage || null, modelUsage: ev.modelUsage || null,
            outcome: ev.ok ? 'ok' : 'error',
            ms: ev.durationMs || ev.turnMs || (Date.now() - wrapStartedAt),
          }).then((r) => {
            if (r && r.seq) console.log(`[gate-session] ${key}: wrap receipt seq ${r.seq} (${provider}/${s.model || 'runner-default'})`);
          }).catch((e) => console.error(`[gate-session] ${key}: wrap receipt failed:`, e.message));
        } catch (e) { console.error(`[gate-session] ${key}: wrap receipt failed:`, e.message); }
        if (ev.ok) {
          const text = ev.text || '';
          const ms = text.match(/<state>([\s\S]*?)<\/state>/);
          const st = ms && carriedState.truncateByHeadings(ms[1], STATE_TOKEN_BUDGET);
          if (st) s.persistentState = st;
          const m = text.match(/<brief>([\s\S]*?)<\/brief>/);
          s.pendingBrief = carriedState.truncateByHeadings(m ? m[1] : text, BRIEF_TOKEN_BUDGET) || null;
          s.part = nextPart;
          s.claudeSessionId = null;
          s.handoff = true;
          s.ctx = null;
          ctxMeter.resetPart(s);
          logUsage(key, provider, s.model, { ...ev, wrap: true });
          // "The turn finished" is not "it saved". Check the pages it named are
          // really on disk before anything downstream believes it.
          msSweep.verdictForWrap(text, wrapStartedAt).then((v) => {
            s.wrapState = v.state === 'saved' || v.state === 'empty' ? 'done' : 'error';
            s.wrapError = s.wrapState === 'error' ? (v.reason || 'save could not be proven') : null;
            s.wrapVerdict = {
              state: v.state,
              reason: v.reason || null,
              at: Date.now(),
              artifacts: (v.artifacts || []).map((a) => a.path),
            };
            saveSessions();
            appendTranscript(key, {
              role: 'system',
              text: s.wrapState === 'done'
                ? `Wrapped up to the vault — ${v.reason}.`
                : `Wrap did NOT save: ${v.reason}.`,
              ts: Date.now(),
            });
            send({ type: 'sessions', sessions: sessionList() });
            send({
              type: 'notify',
              title: `🧠 ${s.name}: ${s.wrapState === 'done' ? 'wrap complete' : 'wrap not saved'}`,
              body: v.reason || '',
              tag: `wrap-${key}`,
            });
            if (onDone) onDone({ ok: true, text, verdict: v });
          }).catch((e) => {
            s.wrapState = 'error';
            s.wrapError = String(e.message || e);
            saveSessions();
            send({ type: 'sessions', sessions: sessionList() });
            if (onDone) onDone({ error: s.wrapError });
          });
        } else {
          s.wrapState = 'error';
          s.wrapError = ev.error || 'wrap failed';
          s.wrapVerdict = { state: 'error', reason: s.wrapError, at: Date.now(), artifacts: [] };
          saveSessions();
          send({ type: 'sessions', sessions: sessionList() });
          if (onDone) onDone({ error: s.wrapError });
        }
      }
    });
    cb({ ok: true, started: true });
  } catch (e) {
    s.wrapState = 'error';
    s.wrapError = e.message;
    saveSessions();
    send({ type: 'sessions', sessions: sessionList() });
    cb({ error: e.message });
    if (onDone) onDone({ error: e.message });
  }
}

// R1/R2 (slice 3): the wrap lives in lib/rollover.js, under a wall-clock
// timeout (config rolloverWrapTimeoutMs, default 12 min) and the hang watch,
// after the money-guard. Agent Core slice 26 (Q3): at the memory line the
// auto-wrap skill runs INSIDE the old session (Claude must call the skill;
// every other helm gets its text word for word), its result block and saved
// files are checked on disk, and only a verified wrap rolls the card. The old
// paraphrased close-out and the two-phase roll (R3) are gone. This builder only
// says WHICH session to wrap: its native id, or, when the native session is
// gone, the host's own record (persistent state + verbatim tail), which Agent
// Core fences as data.
function buildRolloverWrap(key, s, nextPart, provider) {
  const agentic = claude.meta(provider).agentic;
  const resume = agentic ? claudeResumeOrNull(key, provider, s.claudeSessionId) : null;
  let transcript = null;
  if (agentic && !resume && hasPrimableHistory(key)) {
    const tail = buildRolloverTranscript(key);
    transcript = [
      s.persistentState ? `[PERSISTENT STATE]\n${s.persistentState}` : '',
      tail || '',
    ].filter(Boolean).join('\n\n') || null;
  }
  return {
    resumeSessionId: resume, transcript, cwd: s.repo, model: s.model,
    history: agentic ? undefined : providerHistory(key),
  };
}

// The money-guard's facts for one automatic wrap (the rule itself is
// rollover.rolloverRefusal — pure, tested).
function rolloverGuard(s, provider) {
  let killed = false;
  let extraUsage = false;
  try { killed = providerPolicy.isKilled(provider); } catch { /* policy file optional */ }
  try { extraUsage = !!providerPolicy.load().extraUsage; } catch {}
  let m = {};
  try { m = claude.meta(provider); } catch {}
  return rollover.rolloverRefusal({
    provider,
    label: m.label || provider,
    home: sessionPreferred(s),
    killed,
    subOff: provider === 'anthropic' && claude.subSwitch.isOff(),
    metered: !!m.metered,
    billable: isAutoForbidden(provider),
    extraUsage,
  });
}

const rolloverCore = rollover.createRollover({
  get sessions() { return sessions; },
  isBusy: (key) => isSessionBusy(key),
  run: (opts) => claude.run(opts),
  stop: (key) => claude.stop(key),
  guard: rolloverGuard,
  buildWrap: buildRolloverWrap,
  armHang: (key, runId) => armHangWatch(key, runId),
  clearHang: (key) => clearHangWatch(key),
  send: (m) => send(m),
  saveSessions: () => saveSessions(),
  appendTranscript: (key, row) => appendTranscript(key, row),
  sessionList: () => sessionList(),
  logUsage: (key, provider, model, ev) => logUsage(key, provider, model, ev),
  // GOVERNED (C12): the Lane A rollover wrap turn gets the same
  // counting-gate wrap receipt as a manual wrap (see
  // wrapMothershipSession). Governed-only and fail-open inside
  // lib/gate-session.js; ungoverned rollovers are unchanged.
  wrapReceipt: (key, provider, model, ev) => {
    try {
      gateSession().wrapReceipt(key, {
        provider, model,
        usage: ev.usage || null, modelUsage: ev.modelUsage || null,
        outcome: ev.ok ? 'ok' : 'error',
        ms: ev.durationMs || ev.turnMs || 0,
      }).then((r) => {
        if (r && r.seq) console.log(`[gate-session] ${key}: wrap receipt seq ${r.seq} (${provider}/${model || 'runner-default'})`);
      }).catch((e) => console.error(`[gate-session] ${key}: wrap receipt failed:`, e.message));
    } catch (e) { console.error(`[gate-session] ${key}: wrap receipt failed:`, e.message); }
  },
  resetPart: (s) => ctxMeter.resetPart(s),
  drain: (key) => drainQueue(key),
  get defaultProvider() { return DEFAULT_PROVIDER; },
  timeoutMs: Number(cfg.rolloverWrapTimeoutMs) > 0 ? Number(cfg.rolloverWrapTimeoutMs) : rollover.AUTO_WRAP_TIMEOUT_MS,
  // Agent Core (Q3): the line, the fresh skill read, the result parser and the disk check.
  core: () => agentCore(),
  label: (p) => { try { return claude.meta(p).label || p; } catch { return p; } },
  isAgentic: (p) => { try { return !!claude.meta(p).agentic; } catch { return false; } },
  onLaunch: (rec) => console.log(`[rollover] ${rec.key} auto-wrap on ${rec.provider} (${rec.delivery}, ${rec.route}) skill ${rec.skill.sha256.slice(0, 12)} message ${rec.message.sha256.slice(0, 12)}`),
});

function startRollover(key) {
  return rolloverCore.startRollover(key);
}

// Refuse overlap BEFORE changing the epoch: otherwise a rejected second
// launch fences off the first run's eventual reply. Synchronous launch errors
// must survive reload just like asynchronous runner failures.
function startRun(key, prompt, options = {}) {
  if (claude.isBusy(key)) throw new Error('session busy');
  try { return startRunInner(key, prompt, options); }
  catch (e) {
    const s = sessions[key];
    // A failure after a runner acquired the slot must not erase its ownership.
    if (s && !claude.isBusy(key)) {
      clearHangWatch(key);
      clearSlotReserve(key);
      s._activePrompt = null;
      s._activeProvider = null;
      s._activeRunId = null;
      s._tRecv = null;
      s.lastUsed = Date.now();
      const ev = { kind: 'done', ok: false, text: '', error: e.message || String(e),
        provider: s.provider || DEFAULT_PROVIDER, model: s.model || null, phase: 'launch' };
      appendTranscript(key, { ...ev, role: 'assistant', ts: s.lastUsed });
      saveSessions();
      send({ type: 'claude.event', key, ev });
      send({ type: 'sessions', sessions: sessionList() });
    }
    throw e;
  }
}

// 1.9.125: a Claude helm may only --resume a conversation Claude itself owns.
// 2026-10-28 session-m1x3 carried a Codex thread id (01a1826f…, a file in
// ~/.codex/sessions) onto Claude, and every wrap died in 24 s with
// "error_during_execution". Claude keeps each conversation as
// ~/.claude/projects/<folder>/<id>.jsonl; no file = not a Claude conversation.
function claudeOwnsSession(id) {
  if (!id || !/^[0-9a-f-]{36}$/i.test(String(id))) return false;
  try {
    const root = path.join(os.homedir(), '.claude', 'projects');
    return fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, `${id}.jsonl`)));
  } catch { return true; } // unreadable store: let the CLI decide, as before
}
function claudeResumeOrNull(key, provider, id) {
  if (!id || (provider !== 'anthropic' && provider !== 'anthropiccredits')) return id;
  if (claudeOwnsSession(id)) return id;
  console.log(`[bridge] ${key}: ${id} is not a Claude conversation — re-priming from the transcript instead of resuming it`);
  const s = sessions[key]; if (s && s.claudeSessionId === id) { s.claudeSessionId = null; s.handoff = true; }
  return null;
}

function startRunInner(key, prompt, { model, fresh, rehydrate, noWalkUp, explicitModel, progressRecovery } = {}) {
  const s = sessions[key];
  // New user/queued turn — a prior ◼ stop only applies to the killed run.
  if (s) s._userStopped = false;
  // Successor run owns the slot — drop any inter-run reservation.
  clearSlotReserve(key);
  // Walk UP to preferred free helm (Grok) when usage may be back — user turns,
  // queue drain, and boot rehydrate. Never auto-climbs to Claude (money-guard).
  // Also leave any stranded Claude/metered live helm when home is free.
  // Failover/hang/resume retries pass noWalkUp so we never thrash wall→up→wall.
  if (s.sharedRouting || s.sharedPolicy) {
    if (s._sharedRoutingBlocked || !s.sharedPolicy?.rungs?.some(r => r.provider === s.provider)
      || providerWalled(s.provider, s.model) || !claude.meta(s.provider).available
      || ((s.provider === 'anthropic' || s.provider === 'anthropiccredits') && !claudeLaneOk(s.provider))) {
      throw Object.assign(new Error(s._sharedRoutingBlocked || 'No verified subscription capacity; request retained'), { queueOutcome: 'capacity' });
    }
  } else if (!noWalkUp && !fresh) {
    try { maybeLeaveBillable(key); } catch {}
    try { maybeWalkUp(key); } catch {}
  }
  const startedAt = Date.now();
  // Timing ledger (fresh-eyes #1): t_recv was stamped by runPrompt / drainQueue;
  // a retry/failover/rehydrate start has none and counts from spawn.
  const timing = turnTiming.begin({ tRecv: s._tRecv, tSpawn: startedAt });
  s._tRecv = null;
  const provider = s.provider || DEFAULT_PROVIDER;
  const agentic = claude.meta(provider).agentic;
  // v1.9.28: the card's model is the truth; a per-turn `model` is honoured only
  // when explicit (schedule/template) and it belongs to this brain. The phone's
  // Settings default can no longer ride every message onto a card.
  const resolved = turnModel.resolveTurnModel({
    provider, cardModel: s.model, requestedModel: model, explicit: !!(model && explicitModel),
  });
  const turnModelId = resolved.model;
  if (resolved.ignored) console.log(`[turn-model] ${key} on ${provider}: ignored ${JSON.stringify(resolved.ignored)} (${resolved.source})`);
  s._spawnedModel = null;
  let finalPrompt = prompt;
  let resume = fresh ? null : claudeResumeOrNull(key, provider, s.claudeSessionId);
  if (fresh) { s.pendingBrief = null; s.handover = null; s.persistentState = null; s.handoff = false; s._deltaFrom = null; s.nativeIds = {}; s._ctxPrimedChars = 0; }
  // PERMANENT re-prime rule (v1.7.6): if there's no native resume id but the
  // card has history (multi-part forever-chat, persistentState, transcript),
  // always inject state + verbatim tail. Never open an empty agentic session
  // on a card that already has work — that was the dead-session bug after the
  // Claude→Grok wall. handoff / pendingBrief still force re-prime even WITH a
  // resume id (model switch / rollover). Boot rehydrate always re-primes.
  // USAGE DIET (v1.8.17): cheap return-to-helm. switchProvider stashed this
  // provider's native session id + transcript position at switch-away time —
  // resume it and inject ONLY the turns another brain handled in the meantime.
  // Falls back to the full archive re-prime when the missed slice is over
  // budget/unreadable; a stale restored id is caught by the isResumeError
  // retry below (which drops the id and full-re-primes).
  let deltaPrimed = false;
  if (!fresh && agentic && s.handoff && resume && s._deltaFrom != null
    && !rehydrate && !s.pendingBrief) {
    const delta = buildDeltaTranscript(key, s._deltaFrom, prompt);
    if (delta != null) {
      finalPrompt = delta
        ? '[SEAMLESS CONTINUATION — while you were away, another assistant temporarily held this conversation. '
          + 'The turns below happened in the meantime; ingest them as part of the SAME single chat. '
          + 'The user sees one continuous conversation: do NOT greet, recap, or mention any model switch.]\n'
          + `${delta}\n[End of missed turns.]\n\n`
          + `[The user's newest message follows — just continue.]\n\n${prompt}`
        : prompt;
      deltaPrimed = true;
      // Carried preamble, for the transcript-based context estimate.
      s._ctxPrimedChars = Math.max(0, finalPrompt.length - prompt.length);
    }
  }
  const needsReprime = !deltaPrimed && !fresh && agentic && (
    rehydrate || s.pendingBrief || s.handoff || s.handover
    || (!resume && hasPrimableHistory(key))
  );
  if (needsReprime) {
    // Seamless continuation (rollover OR model handoff OR lost-native-id OR boot rehydrate):
    // (1) PERSISTENT STATE — durable ledger across every part
    // (2) <brief> orientation
    // (3) FULL CONVERSATION INDEX + VERBATIM TAIL — or, when the forever-
    //     memory spine (bridge/lib/forever/spine.js) is enabled and already
    //     has data for this key, its bounded briefing (charter + summary
    //     ladder + recent turns, <=12k tokens) stands in for both.
    // (4) RECALL mandate — never invent / never "I forgot"
    // Rehydrate uses a smaller verbatim budget so the index (the map) fits.
    const briefing = foreverSpine ? foreverSpine.getBriefing(key, {}) : null;
    let historyBlock;
    if (briefing) {
      historyBlock = `[${briefing}]\n\n`;
      console.log(`[forever] briefing ${Math.round(briefing.length / 1000)}k chars replaced index+tail for ${key}`);
    } else {
      const tailBudget = rehydrate ? 60_000 : ROLLOVER_TAIL_BUDGET;
      const indexBudget = rehydrate ? 80_000 : HISTORY_INDEX_BUDGET;
      const tail = buildRolloverTranscript(key, tailBudget, prompt);
      const index = buildHistoryIndex(key, indexBudget);
      historyBlock = (index ? `[${index}]\n\n` : '')
        + (tail ? `[VERBATIM RECENT TRANSCRIPT — the actual conversation so far; continue from where it leaves off:]\n${tail}\n[End transcript.]\n\n` : '');
    }
    const recallCmd = `node "${path.join(ROOT, 'recall.mjs')}" --key "${key}" --query "<keywords>"`;
    finalPrompt =
      `[SEAMLESS CONTINUATION — part ${(s.part || 1)} of one ongoing conversation. `
      + `The user sees a single continuous chat: do NOT greet, recap, or mention any rollover${s.handoff || rehydrate ? ' or model switch' : ''}.]\n`
      + (s.persistentState ? `[PERSISTENT STATE — a lossless ledger carried across ALL parts; treat as current truth. Any value here is a POINTER: read the live copy at its source, never trust a pasted secret/token as current.]\n${s.persistentState}\n\n` : '')
      + (s.pendingBrief ? `[Summary of earlier context, orientation only:]\n${s.pendingBrief}\n\n` : '')
      + rollover.handoverBlock(s.handover)
      + historyBlock
      + `[RECALL — every earlier turn of this whole conversation is archived on disk. `
      + `If the user asks for gates/steps/checklists/links/details that are incomplete in the INDEX or TRANSCRIPT above, you MUST immediately run: ${recallCmd} `
      + `(add --any to widen, --part N to scope, --limit 20 for more hits). `
      + `Do NOT say you forgot, do NOT invent, do NOT give a partial list when the archive has more. `
      + `It returns the past turns verbatim with citations.]\n\n`
      + `[The user's newest message follows — just continue.]\n\n${prompt}`;
    // A re-prime opens a NEW context carrying this preamble - that is the
    // part's starting occupancy, not zero.
    s._ctxPrimedChars = Math.max(0, finalPrompt.length - prompt.length);
    resume = null;
  }
  if (!agentic) resume = null; // REST providers have no native session — history carries context
  s.pendingBrief = null;
  if (needsReprime) s.handover = null; // Q3: the auto-wrap handover rides exactly one re-prime
  s.handoff = false;
  s._deltaFrom = null; // consume-once: full re-prime path must never reuse a stale delta marker
  saveSessions();

  // Shared completion contract for every helm. Several providers otherwise
  // end a turn after narrating the first step, which looks like a finished
  // answer in the hub. Keep this in the common runner path so model switches
  // inherit it without provider-specific prompt drift.
  finalPrompt += '\n\n[COMPLETION RULE: Do the requested work in this turn. Do not finish with a progress update such as “I’m checking…” or “I’m pulling…”; continue through the work and give the result. If blocked, state the concrete blocker and what remains incomplete.]';

  // REST providers get the recent conversation as message history; Claude uses
  // its native --resume (or the verbatim preamble above on a re-prime).
  const history = agentic ? undefined : providerHistory(key);
  // let (not const): Grok/agy/opencode/gemini-cli fire onEvent({kind:'init'})
  // SYNCHRONOUSLY inside run() before it returns. `const runId = claude.run(...)`
  // put runId in the TDZ when that callback closed over it → every stuck-recovery
  // (and any live Grok turn) died with "Cannot access 'runId' before initialization".
  let runId;
  let markAct = () => {};
  s._activePrompt = prompt;
  s._activeProvider = provider;
  // Run epoch (fresh-eyes #5): every startRun on a key bumps it; the onEvent
  // fence below drops anything from an earlier epoch (a killed/superseded run
  // whose stdout pipe outlived it) and anything stamped with a foreign runId.
  const epoch = (s._runEpoch = (s._runEpoch || 0) + 1);
  // H2: the async post-turn git strip's result + the done event it belongs to.
  let postStrip = null;
  let postStripEv = null;
  runId = claude.run({
    key, provider,
    prompt: finalPrompt + chatMedia.promptHint(),
    cwd: s.repo,
    model: turnModelId,
    effort: s.effort || undefined,
    resumeSessionId: resume,
    history,
    onEvent: function onRunEvent(ev) {
      if (s._runEpoch !== epoch || (runId && ev && ev.runId && ev.runId !== runId)) return; // stale run
      const stripResumed = !!ev && ev === postStripEv;
      if (!stripResumed) turnTiming.onEvent(timing, ev);
      // H2 (slice 6): an ok agentic turn in a repo gets its change strip (git
      // diff) BEFORE the done is processed — but asynchronously now, under a
      // 4 s timeout, skipped on a non-system drive. The slot is held while git
      // runs so a phone send in that window queues (the done below drains it),
      // then this same handler re-enters with the strip attached.
      if (ev && ev.kind === 'done' && !stripResumed) {
        postStripEv = ev;
        clearHangWatch(key);
        reserveSlot(key, 'attachments');
        Promise.all([
          ev.ok && agentic && s.repo && !s._userStopped ? asyncExec.repoPostTurnStrip(s.repo).catch(() => null) : null,
          s._userStopped ? [] : chatMedia.collect(ev.text, { cwd: s.repo || paths.homeDir, machine: cfg.machine, dataDir: DATA,
            runId: runId || ev.runId, hubUrl: cfg.hubUrl, token: cfg.token }).catch(() => []),
        ])
          .then(([r, attachments]) => {
            if (s._runEpoch !== epoch) return;
            ev.attachments = attachments;
            postStrip = r || { diffStat: null, changedFiles: [] };
            const hold = slotReserve.get(key);
            if (hold && hold.reason === 'attachments') clearSlotReserve(key);
            try { onRunEvent(ev); } catch (e) { console.error(`[bridge] post-turn done ${key}:`, (e && e.message) || e); }
          });
        return;
      }
      // User tapped ◼ Stop. The runner's close looks like "exited (N)" /
      // SIGTERM, which matches isTransientRunnerError and used to failover
      // the SAME prompt onto the next helm — so Stop never actually stuck.
      if (s._userStopped) {
        if (ev.kind === 'done') {
          s._userStopped = false;
          try { clearHangWatch(key); } catch {}
          // The busy slot is released on the runner's close (v1.9.19); a turn
          // typed in that window queued — run it now.
          try { drainQueue(key); } catch {}
        }
        return;
      }
      // A one-line promise to check something is not a completed answer. Give
      // every helm one bounded same-provider follow-through before exposing a
      // final response. If it still stops at status, report that honestly.
      if (ev.kind === 'done' && ev.ok && progressOnly.isProgressOnly(ev.text)) {
        if (!progressRecovery) {
          emitActivity(key, { kind: 'run', label: 'following through', provider });
          const continuation = progressOnly.followThroughPrompt(prompt, ev.text);
          scheduleStart(key, 400, 'failover', () => {
            try { startRun(key, continuation, { model, explicitModel, noWalkUp: true, progressRecovery: true }); }
            catch (e) {
              clearSlotReserve(key);
              appendTranscript(key, { role: 'assistant', text: 'I could not complete the requested work because the follow-through run could not start.', ok: false, error: e.message || String(e), provider, ts: Date.now() });
              send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: 'Follow-through run could not start.', provider } });
              drainQueue(key);
            }
          });
          return;
        }
        ev.ok = false;
        ev.error = 'The model stopped after a progress update without completing the requested work.';
        ev.text = 'I could not complete the requested work in this run. The model returned only a progress update, so I have no verified result to report.';
      }
      // Hang watchdog: any live signal resets the quiet clock — including
      // thinking/reasoning tokens, so a long silent Fable/Opus think isn't
      // mistaken for a hang. D5: an Antigravity `activity` heartbeat is NOT
      // a live signal — it fires on a fixed timer regardless of whether the
      // run is stuck (see hang-policy.js) — so it does not reset the clock.
      if (hangPolicy.isHangResetKind(ev.kind)) {
        markAct();
      }
      // Activity rail: tools / vault / spend (not every delta).
      if (ev.kind === 'tool') {
        emitActivity(key, { kind: 'tool', label: ev.name || 'tool', name: ev.name });
      } else if (ev.kind === 'tool_input') {
        const c = activityFeed.classifyTool(ev.name, ev.input);
        emitActivity(key, {
          kind: c.kind,
          label: c.kind === 'vault' ? (c.vault[0] || c.name) : (c.paths[0] || c.name),
          name: c.name,
          paths: c.paths,
          vault: c.vault,
        });
      }

      if (ev.kind === 'done') {
        clearHangWatch(key);
        ev.part = s.part || 1;
        ev.provider = provider;
        // Hang watchdog already owns recovery (killed the runner + scheduled
        // successor). Swallow this done as soft so we don't paint a red timeout
        // AND race a second failover from the normal chain.
        // Flag on the event (not a block-local) so the post-send done handler
        // can skip the failover chain without a TDZ / scope error.
        // D4: a hang-owned done never carries failoverTo — v1.9.28 hang
        // recovery never changes helm (see the watchdog's own `next = null;
        // canFailover = false;`), so painting a handoff chip here would lie
        // about what actually happened. A real cap/error handoff is decided
        // below (only runs when hangKill is false).
        if (s._hangKill) {
          s._hangKill = false;
          hangPolicy.decorateHangOwnedDone(ev, true);
        }
        // v1.9.28: ONE decision per failed turn — lib/turn-errors helmDecision.
        // Only a real usage cap walks to another brain. Everything else
        // (Grok 402, a dropped Codex stream, an exe that moved, a rejected
        // model id, a content filter) retries the SAME helm once, then paints
        // red and stays put. Off-home transient deaths still walk: that card
        // is already in the chain. The stale-resume case keeps its own
        // handler after send (it re-primes silently).
        if (!ev.ok && !ev.soft) {
          const onHome = provider === sessionPreferred(s);
          const kind = turnErrors.classifyTurnError(ev.error);
          const retried = ({
            'stale-balance': !!s._grokBalanceRetried,
            transient: !!s._transientRetried,
            spawn: !!s._spawnRetried,
            'bad-model': !!s._badModelRetried || !turnModelId,
            'content-filter': !!s._contentFilterRetried,
            resume: true, // handled below, never soft-marked here
          })[kind] || false;
          const decision = turnErrors.helmDecision({ error: ev.error, onHome, retried });
          ev.helm = { kind: decision.kind, action: decision.action, reason: decision.reason };
          // 1.9.122: the vendor named its reset time → no meter read, no
          // same-helm retry: park it until then and walk this second.
          const stated = kind === 'cap' ? turnErrors.statedResetAt(ev.error) : null;
          if (kind !== 'resume') {
            if (decision.action === 'walk' && stated) {
              rememberHelmWall(s, provider, ev.error, stated - Date.now(), { firm: true, model: turnModelId });
              const next = peekFailoverNext(s, provider);
              ev.failoverTo = next || null;
              if (next) { ev.soft = true; ev._walkTo = next; }
            } else if (decision.action === 'walk' && (kind === 'cap' || kind === 'stale-balance') && !s._capVerified) {
              // v1.9.29: a cap is VERIFIED before it moves the helm. Codex and
              // Claude publish a real meter; Grok/agy/opencode get a tiny
              // headless probe on the same login. If the meter says "usage
              // left", the error was noise and the SAME helm runs the turn
              // again. Only a confirmed wall walks, and it walls until the
              // vendor's own reset time. See the post-send handler below.
              ev.soft = true;
              ev._verifyCap = true;
              ev.failoverTo = 'checking usage';
            } else if (decision.action === 'walk') {
              // Remember the helm that failed BEFORE peeking, or the next hop
              // walks back onto it (Codex cap → dead Grok → Codex).
              rememberHelmWall(s, provider, ev.error, null, { model: turnModelId });
              const next = peekFailoverNext(s, provider);
              if (next) { ev.soft = true; ev.failoverTo = next; ev._walkTo = next; }
            } else if (decision.action === 'retry') {
              ev.soft = true;
              ev._retryKind = decision.kind;
              if (decision.kind === 'stale-balance') { ev._grokBalanceRetry = true; ev.failoverTo = 'grok retry'; }
              else if (decision.kind === 'content-filter') { ev._contentFilterRetry = true; ev.failoverTo = 'retry · smaller edits'; }
              else if (decision.kind === 'bad-model') { ev._badModelRetry = true; ev.failoverTo = 'default model'; }
              else if (decision.kind === 'spawn') { ev.failoverTo = 'retry · relaunch'; }
              else { ev.failoverTo = 'retry · same brain'; }
            }
            if (decision.action !== 'none') {
              console.log(`[helm] ${key} ${provider}${onHome ? ' (home)' : ''}: ${decision.kind} → ${decision.action}${ev.failoverTo ? ` (${ev.failoverTo})` : ''} — ${String(ev.error || '').replace(/\s+/g, ' ').slice(0, 140)}`);
            }
          }
        }
        if (ev.ok && !rehydrate && !ev.soft) ctxMeter.noteOkTurn(s);
        const ctx = computeCtx(ev, s, key, provider);
        if (ctx) { s.ctx = ctx; ev.ctx = ctx; }
        // Change-review strip: name-status + --stat; also surface file list when
        // tools never emitted paths (Grok/agy silence).
        // H2: computed async before this handler re-entered (see top).
        if (ev.ok && agentic && s.repo && postStrip) {
          if (postStrip.diffStat) ev.diffStat = postStrip.diffStat;
          if ((postStrip.changedFiles || []).length) ev.changedFiles = postStrip.changedFiles;
        }
        if (ev.cost != null) {
          emitActivity(key, {
            kind: 'spend',
            label: `$${Number(ev.cost).toFixed(4)}`,
            cost: ev.cost,
            provider,
          });
        }
        if ((ev.changedFiles || []).length) {
          emitActivity(key, {
            kind: 'write',
            label: `${ev.changedFiles.length} file(s) changed`,
            paths: ev.changedFiles.slice(0, 8),
          });
        }
      }
      // Phone meta line reads queued/helm/steps off the done event itself.
      if (ev.kind === 'done') {
        const d = turnTiming.derive(timing);
        ev.timing = { queued_ms: d.queued_ms, helm_ms: d.helm_ms, to_first_text_ms: d.to_first_text_ms, steps: timing.steps, tool_calls: timing.tool_calls };
        ev.model = s._spawnedModel || turnModelId || null;
        ev.provider = provider;
      }
      send({ type: 'claude.event', key, runId, ev });
      if (ev.kind === 'done') turnTiming.markSent(timing);
      // The model the CLI actually reported at spawn (Claude: system.init
      // `model`; Codex/Grok/agy/opencode: the id the runner passed). The ledger
      // records THIS, not what the phone asked for (v1.9.28).
      if (ev.kind === 'init' && ev.model && !s._spawnedModel) s._spawnedModel = String(ev.model);
      if (ev.kind === 'init' && ev.sessionId) {
        if (agentic) {
          s.claudeSessionId = ev.sessionId;
          if (ev.apiKeySource !== undefined) s.auth = ev.apiKeySource && ev.apiKeySource !== 'none' ? 'api' : 'subscription';
          saveSessions();
        }
      }
      if (ev.kind === 'done') {
        const turnRec = turnTiming.record(timing, {
          key, provider, model: s._spawnedModel || turnModelId || null, runId, part: s.part || 1,
          ok: ev.ok, soft: ev.soft, reprime: needsReprime || deltaPrimed,
          promptChars: prompt.length, primedChars: needsReprime || deltaPrimed ? (s._ctxPrimedChars || 0) : 0,
          textChars: (ev.text || '').length, cost: ev.cost, durationMs: ev.durationMs, error: ev.error,
        });
        rotate.rotateIfNeeded(TURNS_PATH, { maxBytes: 5 * 1024 * 1024 }); // P3: rotate at write time, not only when a view reads
        turnTiming.append(TURNS_PATH, turnRec);
        console.log(`[turn] ${key} ${provider} ok=${turnRec.ok} queued=${turnRec.queued_ms}ms first_text=${turnRec.to_first_text_ms}ms helm=${turnRec.helm_ms}ms steps=${turnRec.steps} tools=${turnRec.tool_calls}`);
        s.lastUsed = Date.now();
        if (agentic && ev.sessionId) s.claudeSessionId = ev.sessionId;
        s.summary = (ev.text || '').slice(0, 160);
        // Drop ghost "active run" markers so a bridge bounce can't re-fire a
        // completed (or timed-out) turn from stale _active* fields, and so the
        // sessions list never looks mid-run when the runner is gone.
        s._activePrompt = null;
        s._activeProvider = null;
        s._activeRunId = null;
        saveSessions();
        send({ type: 'sessions', sessions: sessionList() });
        appendTranscript(key, {
          role: 'assistant', text: ev.text, tools: ev.tools, ok: ev.ok,
          attachments: ev.attachments?.length ? ev.attachments : undefined,
          // Soft failover: store no scary error — the handoff divider is the truth.
          error: ev.soft ? null : ev.error,
          soft: ev.soft || undefined,
          // agy soft tool ERROR after a full answer (late Read glitch) — keep flag
          // so transcript reload never re-paints red Failed after a good harvest.
          softPromote: ev.softPromote || undefined,
          failoverTo: ev.failoverTo || undefined,
          cost: ev.cost, durationMs: ev.durationMs,
          diffStat: ev.diffStat || undefined,
          changedFiles: ev.changedFiles || undefined,
          timing: turnRec,
          provider: provider !== 'anthropic' ? provider : undefined, ts: Date.now(),
        });
        // Usage ledger (v1.9.0): make the burn visible on the phone.
        logUsage(key, provider, s._spawnedModel || turnModelId, ev);

        // ★ Harvestor Harry: if the agent wrote a vault page but skipped
        // POST /events, fill harvest_events so OS + Mothership carousels update.
        // Fire-and-forget — never blocks recap / failover / drain.
        if ((ev.ok || ev.softPromote) && harvestAuto.isHarvestSession(key, s)) {
          Promise.resolve()
            .then(() => harvestAuto.maybeLogHarvestEvent({
              key,
              session: s,
              text: ev.text,
              prompt,
              ok: ev.ok,
              softPromote: ev.softPromote,
            }))
            .then((r) => {
              if (r && r.ok) {
                try {
                  appendTranscript(key, {
                    role: 'system',
                    text: `◎ bridge auto-logged harvest_events · ${r.vault_page || 'ok'}`,
                    system: true,
                    ts: Date.now(),
                  });
                  send({
                    type: 'claude.event',
                    key,
                    ev: {
                      kind: 'activity',
                      phase: 'harvest-events',
                      label: 'history logged (bridge)',
                    },
                  });
                } catch { /* non-fatal */ }
              } else if (r && r.skipped && r.skipped !== 'agent-already-logged' && r.skipped !== 'not-harvest-session') {
                console.log(`[harvest-auto] skip ${key}: ${r.skipped}${r.error ? ' · ' + r.error : ''}`);
              }
            })
            .catch((e) => console.warn('[harvest-auto]', e.message || e));
        }

        // Stale --resume id (bridge bounce / foreign provider id): drop it,
        // re-prime from transcript, re-run THIS turn once. Never leave the
        // card dead because a native session id went stale.
        if (!ev.ok && !ev.soft && resume && isResumeError(ev.error) && !s._resumeRetried) {
          s._resumeRetried = true;
          s.claudeSessionId = null;
          s.handoff = true;
          saveSessions();
          send({
            type: 'notify',
            title: `🔄 ${s.name}: re-priming context`,
            body: 'Native session was stale — reloading the full chat and retrying.',
            tag: `reprime-${key}`,
          });
          scheduleStart(key, 400, 'resume', () => {
            try { startRun(key, prompt, { model, noWalkUp: true }); }
            catch { clearSlotReserve(key); }
          });
          return;
        }
        if (ev.ok) s._resumeRetried = false;
        if (ev.ok && (s._stuckAttempts || s._stuckSig)) { s._stuckAttempts = 0; s._stuckSig = null; saveSessions(); }
        // Preferred usage is healthy again — clear wall cooldown so future
        // walk-ups (after a later wall) start from a clean slate.
        if (ev.ok && provider === sessionPreferred(s) && s._preferredWallAt) {
          s._preferredWallAt = null;
          saveSessions();
        }

        // Hang watchdog already scheduled the successor — do NOT run the
        // failover chain again (that was the multi-timeout cascade).
        if (ev._hangOwned) {
          return; // soft done already sent + transcript appended above
        }

        // Content-filter soft retry (v1.8.8): one strategic same-provider re-run.
        // Giant Write of WelcomeScreen.kt etc. dies mid-tool; re-ask for chunked Edit.
        if (ev._contentFilterRetry) {
          s._contentFilterRetried = true;
          saveSessions();
          console.log(`[bridge] content-filter retry ${key} on ${provider}`);
          send({
            type: 'notify',
            title: `↻ ${s.name}: content filter — retrying`,
            body: 'Blocked a large Write. Retrying with smaller chunked edits.',
            tag: `cf-retry-${key}`,
          });
          scheduleStart(key, 500, 'failover', () => {
            try {
              startRun(key, CONTENT_FILTER_RETRY_PROMPT, { noWalkUp: true });
              emitActivity(key, { kind: 'run', label: 'retry · chunked edits', provider });
            } catch (e) {
              clearSlotReserve(key);
              console.error(`[bridge] content-filter retry startRun ${key}:`, e.message);
              appendTranscript(key, {
                role: 'assistant', text: '', ok: false,
                error: `content-filter retry failed: ${e.message}`,
                provider, ts: Date.now(),
              });
              send({
                type: 'claude.event', key,
                ev: { kind: 'done', ok: false, error: `content-filter retry failed: ${e.message}`, provider },
              });
              drainQueue(key);
            }
          });
          return;
        }
        // Second content-filter hit (already retried once) → hard fail, no more loops.
        if (!ev.ok && isContentFilterError(ev.error)) {
          console.log(`[bridge] content-filter hard fail ${key} (already retried)`);
        }

        // Bad model id: one same-provider retry with the model cleared. The
        // runner maps known aliases (opus-5 → claude-opus-5) before spawn, so
        // this only fires when even the canonical name is rejected.
        if (ev._badModelRetry) {
          s._badModelRetried = true;
          const bad = turnModelId || '';
          s.model = null;
          saveSessions();
          console.log(`[bridge] bad model ${JSON.stringify(bad)} on ${key} — retrying on the account default`);
          send({
            type: 'notify',
            title: `↻ ${s.name}: model rejected — retrying`,
            body: `${bad} is not a model this login can run. Retrying on the account default.`,
            tag: `model-retry-${key}`,
          });
          scheduleStart(key, 400, 'failover', () => {
            try { startRun(key, prompt, { noWalkUp: true }); }
            catch (e) {
              clearSlotReserve(key);
              console.error(`[bridge] bad-model retry startRun ${key}:`, e.message);
              appendTranscript(key, {
                role: 'assistant', text: '', ok: false,
                error: `model retry failed: ${e.message}`,
                provider, ts: Date.now(),
              });
              send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `model retry failed: ${e.message}`, provider } });
              drainQueue(key);
            }
          });
          return;
        }

        // Grok 402 "usage balance exhausted" while the subscription is live.
        // One same-provider retry. A second 402 still walks the chain, but it
        // does not park Grok (wallMsFor returns 0 for this string).
        if (ev._grokBalanceRetry) {
          s._grokBalanceRetried = true;
          saveSessions();
          console.log(`[bridge] grok balance 402 on ${key} — retrying on the same login`);
          scheduleStart(key, 400, 'failover', () => {
            try { startRun(key, prompt, { noWalkUp: true }); }
            catch (e) {
              clearSlotReserve(key);
              console.error(`[bridge] grok balance retry startRun ${key}:`, e.message);
              appendTranscript(key, {
                role: 'assistant', text: '', ok: false,
                error: `grok retry failed: ${e.message}`,
                provider, ts: Date.now(),
              });
              send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `grok retry failed: ${e.message}`, provider } });
              drainQueue(key);
            }
          });
          return;
        }

        // v1.9.29: VERIFY a cap before walking. The meter (Codex rate limits,
        // Claude OAuth usage) or a tiny probe (Grok/agy/opencode) decides:
        //   usage left  → the error was noise: same helm, run the turn again
        //   confirmed   → wall this brain until the vendor's reset time, walk
        //   unknown     → walk with the old 15-min wall (nothing learned)
        // `_capVerified` stops a loop: if the retry caps again, walk on sight.
        if (ev._verifyCap && gateSession().isGoverned(key)) {
          // GOVERNED (D8): the gate's decision door rules on this cap —
          // the rev-24 verify-and-walk below is superseded here.
          governedCapDrop(key, { prompt, startedAt, errorText: ev.error })
            .catch((e) => console.error(`[gate-session] ${key} cap drop failed:`, e.message));
          return;
        }
        if (ev._verifyCap) {
          s._capVerified = true;
          saveSessions();
          reserveSlot(key, 'usage'); // hold the card while the meter/probe answers — a phone send queues behind it
          const t0 = Date.now();
          claude.usageCheck.check(provider, usageCheckOpts({ antigravityModel: (typeof turnModelId !== 'undefined' ? turnModelId : s.model) })).then((u) => {
            const secs = Math.round((Date.now() - t0) / 1000);
            if (u.capped === false) {
              console.log(`[usage] ${key} ${provider}: reported a cap but the meter says usage left (${u.source}${u.pct5h != null ? ` 5h ${u.pct5h}%` : ''}${u.pct7d != null ? ` 7d ${u.pct7d}%` : ''}, ${secs}s) — retrying the same helm`);
              send({ type: 'notify', title: `↻ ${s.name}: ${claude.meta(provider).short} has usage — retrying`, body: `The brain said "usage limit"; its own meter says otherwise. Retrying on ${claude.meta(provider).short}.`, tag: `retry-${key}` });
              scheduleStart(key, 600, 'failover', () => {
                try { startRun(key, prompt, { noWalkUp: true }); }
                catch (e) {
                  clearSlotReserve(key);
                  appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `retry failed: ${e.message}`, provider, ts: Date.now() });
                  send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `retry failed: ${e.message}`, provider } });
                  drainQueue(key);
                }
              });
              return;
            }
            const confirmedUntil = u.capped === true && u.resetsAt > Date.now() ? u.resetsAt : 0;
            const wallMs = confirmedUntil ? confirmedUntil - Date.now()
              : u.capped === true ? 30 * 60 * 1000
              : turnErrors.wallMsFor(ev.error) || 15 * 60 * 1000;
            console.log(`[usage] ${key} ${provider}: cap ${u.capped === true ? 'CONFIRMED' : 'unverified'} (${u.source}${u.error ? ` · ${u.error}` : ''}${u.resetsAt ? ` · resets ${new Date(u.resetsAt).toISOString()}` : ''}, ${secs}s) — walling ${Math.round(wallMs / 60000)}m and walking`);
            rememberHelmWall(s, provider, ev.error, wallMs, { firm: !!confirmedUntil, model: (typeof turnModelId !== 'undefined' ? turnModelId : s.model) });
            if (provider === sessionPreferred(s)) s._preferredWallAt = Date.now();
            const next = peekFailoverNext(s, provider);
            if (!next) {
              clearSlotReserve(key);
              finishQueuedWork(key, 'capacity', 'All compatible subscription providers are unavailable. Retry when capacity returns.');
              appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `${claude.meta(provider).short} is capped and no other brain is free right now`, provider, ts: Date.now() });
              send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `${claude.meta(provider).short} is capped and no other brain is free right now`, provider } });
              send({ type: 'notify', title: `✗ ${s.name}: ${claude.meta(provider).short} capped`, body: u.resetsAt ? `Resets ${new Date(u.resetsAt).toLocaleTimeString()}. No free brain to hand off to.` : 'No free brain to hand off to.', tag: `claude-${key}` });
              drainQueue(key);
              return;
            }
            s._foTried.push(next); saveSessions();
            try { switchProvider(key, next, { auto: true, elapsedSec: Math.round((Date.now() - startedAt) / 1000), reason: 'cap-confirmed' }); }
            catch (e) { console.error(`[bridge] failover switch failed ${key}:`, e.message); }
            scheduleStart(key, 450, 'failover', () => {
              try { startRun(key, prompt, { noWalkUp: true }); }
              catch (e) {
                clearSlotReserve(key);
                appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `failover to ${next} failed: ${e.message}`, provider: next, ts: Date.now() });
                send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `failover to ${next} failed: ${e.message}`, provider: next } });
                drainQueue(key);
              }
            });
          }).catch((e) => {
            console.error(`[usage] check failed ${key} ${provider}:`, e.message);
            clearSlotReserve(key);
            drainQueue(key);
          });
          return;
        }

        // Same-helm retry for a runner that died mid-turn (Codex websocket
        // drop after its own 5 reconnects, a Claude exit(1)) or a CLI that
        // never started (codex.exe moved on self-update, working folder gone).
        // v1.9.28: the user chose this brain; a hiccup is not a reason to
        // change it. One retry, then a red bubble that stays on this helm.
        if (ev._retryKind === 'transient' || ev._retryKind === 'spawn') {
          const kind = ev._retryKind;
          if (kind === 'transient') s._transientRetried = true;
          else {
            s._spawnRetried = true;
            if (/working folder missing/i.test(String(ev.error))) {
              const home = process.env.USERPROFILE || 'C:\\';
              console.log(`[bridge] ${key}: repo ${JSON.stringify(s.repo)} is gone — home (${home}) for the retry`);
              s.repo = home;
            }
          }
          saveSessions();
          console.log(`[bridge] ${kind} on ${key} (${provider}) — retrying the same helm once`);
          send({
            type: 'notify',
            title: `↻ ${s.name}: ${claude.meta(provider).short} hiccup — retrying`,
            body: kind === 'spawn' ? 'The CLI did not start. Relaunching on the same brain.' : 'The run died mid-turn. Retrying on the same brain.',
            tag: `retry-${key}`,
          });
          scheduleStart(key, 600, 'failover', () => {
            try { startRun(key, prompt, { noWalkUp: true }); }
            catch (e) {
              clearSlotReserve(key);
              console.error(`[bridge] ${kind} retry startRun ${key}:`, e.message);
              appendTranscript(key, {
                role: 'assistant', text: '', ok: false,
                error: `${kind} retry failed: ${e.message}`,
                provider, ts: Date.now(),
              });
              send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `${kind} retry failed: ${e.message}`, provider } });
              drainQueue(key);
            }
          });
          return;
        }

        // Auto-failover CHAIN: whoever's at the helm hit a REAL usage cap (or,
        // off-home, died mid-turn) → hand off to the next available brain and
        // re-run the same turn. The helm that just failed was recorded in the
        // soft-mark above. Recording only the destination let Codex cap →
        // dead Grok → Codex, a bounce on every wall.
        if (ev._walkTo) {
          if (gateSession().isGoverned(key) && ev.helm && (ev.helm.kind === 'cap' || ev.helm.kind === 'stale-balance')) {
            // GOVERNED (D8): a cap-class walk (incl. the vendor-stated-
            // reset fast path) goes to the gate, never the policy chain.
            governedCapDrop(key, { prompt, startedAt, errorText: ev.error })
              .catch((e) => console.error(`[gate-session] ${key} cap drop failed:`, e.message));
            return;
          }
          // Usage wall on the home helm → arm walk-up cooldown so the next
          // messages stay on the lower pilot until usage can be probed again.
          if (provider === sessionPreferred(s)) {
            s._preferredWallAt = Date.now();
          }
          // MONEY-GUARD: silent chain = flat-rate/free only. Claude + metered
          // APIs never auto-fire — even if s.fallback was set to them (old cards
          // / accidental pick). Manual helm is the only way onto Claude.
          const next = peekFailoverNext(s, provider) || ev._walkTo;
          if (next) {
            s._foTried.push(next); saveSessions();
            try {
              switchProvider(key, next, {
                auto: true,
                elapsedSec: Math.round((Date.now() - startedAt) / 1000),
              });
            } catch (e) {
              console.error(`[bridge] failover switch failed ${key}:`, e.message);
            }
            // Re-run THIS turn's closed-over prompt — NOT lastUserPrompt(key).
            // Queued users append to the transcript immediately, so the "last"
            // user turn can be a later message; re-running that drops the wall'd
            // turn and silently does the wrong work (B twice, A never).
            const retryPrompt = prompt;
            if (retryPrompt) {
              // Hold slot across 450ms gap so phone send can't steal the wall'd turn.
              scheduleStart(key, 450, 'failover', () => {
                try { startRun(key, retryPrompt, { noWalkUp: true }); }
                catch (e) {
                  // Never leave the card dead: surface the error + drain anything
                  // the user typed while waiting for the handoff.
                  clearSlotReserve(key);
                  console.error(`[bridge] failover startRun failed ${key}:`, e.message);
                  appendTranscript(key, {
                    role: 'assistant', text: '', ok: false,
                    error: `failover to ${next} failed: ${e.message}`,
                    provider: next, ts: Date.now(),
                  });
                  send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `failover to ${next} failed: ${e.message}`, provider: next } });
                  drainQueue(key);
                }
              });
            } else {
              drainQueue(key);
            }
            return; // skip recap/rollover — the failover run takes over (or drained)
          }
        }
        // 1.9.122: a walk with nowhere to go is a capacity hold (it runs by
        // itself when a brain comes back), not a final failure.
        const noBrainLeft = !ev.ok && ev.helm && ev.helm.action === 'walk' && !ev._walkTo;
        if (!ev.soft && !rehydrate) finishQueuedWork(key, ev.ok || ev.softPromote ? 'completed' : noBrainLeft ? 'capacity' : 'failed', noBrainLeft ? 'Every brain is capped or down; this runs by itself when one comes back.' : ev.error);
        // Success clears hang/failover counters. Used to only clear _hangRetried
        // when _foTried was non-empty — so a same-provider hang-retry that later
        // succeeded left hangRetried=true forever → watchdog "no kill" death loop.
        // v1.8.10 also clears _hangEscalated (second re-prime attempt).
        if (ev.ok) {
          let dirty = false;
          clearWall(provider, (typeof turnModelId !== 'undefined' ? turnModelId : s.model));
          if (s._foTried && s._foTried.length) { s._foTried = []; dirty = true; }
          if (s._hangRetried) { s._hangRetried = false; dirty = true; }
          if (s._hangEscalated) { s._hangEscalated = false; dirty = true; }
          if (s._contentFilterRetried) { s._contentFilterRetried = false; dirty = true; }
          if (s._badModelRetried) { s._badModelRetried = false; dirty = true; }
          if (s._grokBalanceRetried) { s._grokBalanceRetried = false; dirty = true; }
          if (s._transientRetried) { s._transientRetried = false; dirty = true; }
          if (s._spawnRetried) { s._spawnRetried = false; dirty = true; }
          if (s._capVerified) { s._capVerified = false; dirty = true; }
          if (dirty) saveSessions();
        }
        const secs = Math.round((Date.now() - startedAt) / 1000);
        const tag2 = provider === 'anthropic' ? '' : ` · ${claude.meta(provider).short}`;
        // Soft failover: no red "failed" push — handoff notify already fires.
        // Hard fail only when the wall had no next helm (or a non-quota error).
        // Boot rehydrate: no lock-screen spam across a dozen forever-chats.
        if (!rehydrate && !ev.soft) {
          // softPromote = agy late-Read glitch after a real answer (harvest etc.)
          // — never push "failed" when the recap landed.
          const turnOk = !!(ev.ok || ev.softPromote);
          // SuperCARL decides who hears about this turn (relevance rules, the
          // wake). The plain notice below stays in the bell list but no longer
          // pushes on its own while SuperCARL is on — that was the noise.
          let scOn = false;
          try { if (supercarl) { scOn = true; supercarl.onCardDone({ key, name: s.name, ok: turnOk, text: ev.text, error: ev.error, secs, runId: ev.runId || null }); } } catch (e) { console.warn(`[supercarl] onCardDone threw: ${e.message}`); }
          send({
            type: 'notify',
            ...(scOn ? { noPush: true } : {}),
            title: turnOk ? `✓ ${s.name} finished (${secs}s)${tag2}` : `✗ ${s.name} failed${tag2}`,
            // Prefer a later recap push when one lands; body is a short tail now.
            // String() is load-bearing, not tidiness: a runner that hands back a
            // non-string error used to throw here and take the whole bridge down
            // (see opencode.js errText). A push notification must never be able
            // to kill the process.
            body: String(ev.text || (turnOk ? '' : ev.error) || '').slice(0, 140),
            tag: `claude-${key}`,
          });
        }
        // Spoken pack: wall-proof dual recap (glance + walk).
        // skip Haiku when helm ≠ Claude / wall residue. Prefer Grok → extractive.
        // Boot rehydrate is a one-line ack — never recap it.
        // glance = lock-screen push + ⚡ short listen; walk = 🚶 decision brief.
        if (!rehydrate && ev.ok && (ev.text || '').length > 350) {
          // fresh-eyes #7: the recap is a background one-shot on the same
          // flat-rate helms. It runs only once no session run is live (a queued
          // drain reserves its slot within ~300 ms — hence the 1.5 s look), and
          // is dropped, not queued forever, if the bridge stays busy 5 min.
          const recapWhenIdle = () => claude.recap(ev.text, (rec) => {
            if (!rec) return;
            const pack = (typeof rec === 'object' && rec !== null && !Array.isArray(rec))
              ? rec
              : { glance: String(rec), walk: null };
            const glance = (pack.glance || pack.walk || '').trim();
            const walk = (pack.walk || pack.glance || '').trim();
            if (!glance && !walk) return;
            const ts = Date.now();
            if (glance) {
              appendTranscript(key, { role: 'recap', text: glance, ts });
              send({ type: 'claude.event', key, ev: { kind: 'recap', text: glance } });
              // Push hygiene: lock-screen stays the short glance, never the essay.
              send({
                type: 'notify',
                ...(supercarl ? { noPush: true } : {}),
                title: `✓ ${s.name} finished (${secs}s)${tag2}`,
                body: glance.slice(0, 160),
                tag: `claude-${key}`,
              });
            }
            if (walk) {
              appendTranscript(key, { role: 'walk', text: walk, ts: ts + 1 });
              send({ type: 'claude.event', key, ev: { kind: 'walk', text: walk } });
            }
          }, { provider, skipAnthropic: provider !== 'anthropic' });
          setTimeout(() => { waitForIdle(5 * 60_000).then((idle) => { if (idle) recapWhenIdle(); }); }, 1500);
        }
        // Dual-helm opinion-only: after a successful primary turn, fire a
        // second brain comment on a sibling key (never dual-writes the helm).
        if (ev.ok && s.secondBrain && !ev.soft) {
          try {
            startOpinion(key, {
              primaryText: ev.text,
              userPrompt: prompt,
              primaryProvider: provider,
            });
          } catch (e) {
            console.error(`[bridge] opinion ${key}:`, e.message || e);
          }
        }
        // Background-agent follow-up (v1.8.7): if the turn launched async
        // Task/Bash work, the headless -p process already exited (✓ done) while
        // children keep running. Poll `claude agents` and auto-prompt once
        // they settle so the reply actually lands in the chat.
        const wantsBg = !!(ev.ok && !ev.soft && !rehydrate
          && (ev.sawBackground || toolsLookBackground(ev.tools)));
        // LOOP auto-continue (v1.8.8): unattended multi-turn after success.
        const loopCard = !!(ev.ok && !ev.soft && !rehydrate && isLoopSession(s, key, prompt));
        const haltedLoop = !!(loopCard && loopShouldHalt(ev.text));
        const wantsLoop = !!(loopCard && !haltedLoop);
        if (haltedLoop) {
          s._loopContinues = 0;
          s._loopAfterBg = false;
          saveSessions();
          send({
            type: 'notify',
            title: `✓ ${s.name}: loop halted`,
            body: 'Agent signaled STOP / BLOCKED / targets done.',
            tag: `loop-halt-${key}`,
          });
        }
        if (wantsBg) {
          if (wantsLoop) { s._loopAfterBg = true; saveSessions(); }
          try { armBackgroundFollowUp(key, s.repo); } catch (e) {
            console.error(`[bridge] bg-followup arm ${key}:`, e.message || e);
          }
        }
        // context nearly full → wrap + roll BEFORE draining the queue
        // (queued prompts run after the rollover, on the fresh context)
        // Boot rehydrate deliberately loads a big prime — do NOT cascade into
        // an automatic rollover wrap on the same tick.
        if (!rehydrate && ev.ok && !ev.soft && rollover.atLine(s.ctx, s, s.ctx && s.ctx.line) && !s.rolling) {
          setTimeout(() => startRollover(key), 500);
        } else if (!ev.soft) {
          // Soft failover starts a new run itself — don't drain into a race.
          // User-queued prompts always beat auto LOOP continue.
          if ((queues[key] || []).length) {
            drainQueue(key);
          } else if (wantsBg) {
            // bg poll holds the card; loop deferred via _loopAfterBg
          } else if (wantsLoop) {
            armLoopContinue(key);
          } else {
            drainQueue(key);
          }
        }
      }
    },
  });
  // Arm hang watch after runId is known (runners may sync-fire init).
  s._activeRunId = runId;
  markAct = armHangWatch(key, runId);
  emitActivity(key, {
    kind: 'run',
    label: `run · ${claude.meta(provider).short}`,
    provider,
    runId,
  });
  // Prime-cost chip (v1.9.0): make re-prime spend auditable from the phone.
  // deltaPrimed = cheap return (native resume kept); needsReprime = the big one.
  if (deltaPrimed || needsReprime) {
    const chars = Math.max(0, finalPrompt.length - prompt.length);
    const label = deltaPrimed
      ? `⚡ delta prime · ${(chars / 1000).toFixed(1)}k chars — native session resumed`
      : `🧠 full re-prime · ${Math.round(chars / 1000)}k chars (state + index + tail)`;
    appendTranscript(key, { role: 'system', text: label, system: true, prime: deltaPrimed ? 'delta' : 'full', ts: Date.now() });
    send({ type: 'claude.event', key, ev: { kind: 'prime', mode: deltaPrimed ? 'delta' : 'full', chars, label } });
  }
  return runId;
}

/* ---- self-update (v1.9.0) ----
   The recurring disease this kills: every fix shipped to main sat NOT-LIVE for
   days/weeks because the elevated bridge tree resists desk taskkill ("recycle
   STILL PENDING" all over the vault). The supervisor vbs already respawns node
   5s after death — so updating is: fetch hub's bridge.zip (CI packs it on every
   push), verify, copy over ourselves (config.json/data never in the zip), exit.
   One tap on the phone = the machine runs current code. */
function bridgeUpdate(msg) {
  // D8: CARL mid-turn is named, with the same force override. busyCount() counts
  // a turn from the moment it is written to stdin (F12), so an Update in the
  // window between the write and the stream opening the turn is still refused —
  // status().state only flips to 'busy' once the stream opens, which this missed.
  try {
    if (opBrain && opBrain.busyCount() > 0 && !msg.force) {
      return reply(msg, { error: 'CARL is mid-turn — retry when idle or pass force' });
    }
  } catch (e) { console.warn(`[operator] busy check threw: ${e.message}`); }
  const busyKeys = Object.keys(sessions).filter((k) => isSessionBusy(k) || isSlotHeld(k));
  if (busyKeys.length && !msg.force) {
    return reply(msg, { error: `sessions busy: ${busyKeys.slice(0, 3).join(', ')}${busyKeys.length > 3 ? '…' : ''} — retry when idle or pass force` });
  }
  const url = `${String(cfg.hubUrl || '').replace(/\/$/, '')}/bridge.zip`;
  const tmpZip = path.join(DATA, 'update.zip');
  const stage = path.join(DATA, 'update-stage');
  const https = require('https');
  const file = fs.createWriteStream(tmpZip);
  const fail = (why) => { try { fs.unlinkSync(tmpZip); } catch {} reply(msg, { error: why }); };
  https.get(url, (res) => {
    if (res.statusCode !== 200) { res.resume(); return fail(`download HTTP ${res.statusCode}`); }
    res.pipe(file);
    file.on('finish', () => file.close(() => {
      try {
        try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
        require('child_process').execFileSync(
          'powershell',
          ['-NoProfile', '-Command',
            'Expand-Archive -LiteralPath $env:MS_UPD_ZIP -DestinationPath $env:MS_UPD_STAGE -Force'],
          { windowsHide: true, timeout: 120_000, env: { ...process.env, MS_UPD_ZIP: tmpZip, MS_UPD_STAGE: stage } },
        );
        // Sanity: refuse a zip that would deploy a crashing bridge.
        if (!fs.existsSync(path.join(stage, 'bridge.js'))) return fail('zip missing bridge.js');
        if (!fs.existsSync(path.join(stage, 'lib', 'runners', 'index.js'))) return fail('zip missing lib/runners (bad pack)');
        const newVer = (readJsonFile(path.join(stage, 'package.json'), {}) || {}).version || '?';
        const copyDir = (from, to) => {
          for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
            if (ent.name === 'config.json' || ent.name === 'data' || ent.name === 'node_modules') continue;
            const a = path.join(from, ent.name); const b = path.join(to, ent.name);
            if (ent.isDirectory()) { fs.mkdirSync(b, { recursive: true }); copyDir(a, b); }
            else fs.copyFileSync(a, b);
          }
        };
        // The hand goes down first (protocol: stdin EOF before bridge.update):
        // every key and button released, hooks and indicator off. Awaited, not
        // just queued — copyDir is synchronous, so the EOF would otherwise sit
        // unflushed on the pipe for the whole swap. Bounded at ~3 s by
        // hand.shutdown(), which kills a child that ignores the EOF.
        hand.shutdown().catch(() => {})
          // Slice 8a: the Telegram lane stops before CARL does (its in-flight
          // long poll is aborted; replies already queued still go out), so it
          // never reacts to his graceful stop; a reply still owed is reported
          // in the chat once the new bridge is up.
          .then(() => { try { if (opTelegram) opTelegram.stop({ why: 'bridge update' }); } catch (e) { console.warn(`[operator] telegram stop threw: ${e.message}`); } })
          // CARL next (D7 graceful path): interrupt a live turn, wait ≤ 2 s
          // for its result, persist {lastSaidId, partial}, then end him through
          // the launch's own kill. A no-op when CARL is OFF or not running.
          .then(() => (opBrain ? opBrain.prepareForUpdate().catch((e) => console.warn(`[operator] prepareForUpdate threw: ${e.message}`)) : null))
          .then(() => {
          // The event bus stops before the swap: watcher closed and the cursor
          // flushed to data/ (which the copy never touches), so the next boot
          // drains from exactly here. A throw here never blocks the update.
          try { if (fleetEvents) fleetEvents.stop(); } catch (e) { console.warn(`[fleet] events stop threw: ${e.message}`); }
          try {
            copyDir(stage, ROOT);
            try { fs.rmSync(stage, { recursive: true, force: true }); fs.unlinkSync(tmpZip); } catch {}
            reply(msg, { ok: true, version: newVer, restarting: true });
            send({
              type: 'notify', title: `🛸 ${cfg.machine}: bridge updating → v${newVer}`,
              body: 'Files swapped — restarting, back in ~10 seconds.', tag: `update-${cfg.machine}`,
            });
            console.log(`[bridge] self-update → v${newVer} — exiting for supervisor respawn`);
            setTimeout(() => process.exit(0), 800); // let the reply + notify flush
          } catch (e) {
            // The swap failed and this bridge keeps running: the bus stopped
            // above comes back now, not at the 04:00 restart.
            try {
              if (fleetEvents && !fleetEvents.active()) {
                const r = fleetEvents.start();
                console.log(`[fleet] events restarted after failed update: ${r.ok ? 'ok' : r.reason}`);
              }
            } catch (e2) { console.warn(`[fleet] events restart threw: ${e2.message}`); }
            // Slice 8a: the Telegram lane stopped above comes back too.
            try {
              if (opTelegram && !opTelegram.status().running) {
                const r = opTelegram.start();
                console.log(`[operator] telegram restarted after failed update: ${r.ok ? 'ok' : r.reason}`);
              }
            } catch (e3) { console.warn(`[operator] telegram restart threw: ${e3.message}`); }
            fail(`update failed: ${e.message}`);
          }
        });
      } catch (e) { fail(`update failed: ${e.message}`); }
    }));
  }).on('error', (e) => fail(`download failed: ${e.message}`));
}

async function prepareSharedSession(key, { reserved = false } = {}) {
  const s = sessions[key];
  if (!s || s.archived || (!reserved && isSessionBusy(key))) return;
  try {
    const plan = withCreditsRung(await gatePolicyClient.resolve({workload:'build:'+key,adapters:['anthropic','anthropiccredits','codex','muse','grok','antigravity','opencode'],...(!s.sharedDefaults?{startProvider:s.preferred||s.provider}:{})}));
    if(!Array.isArray(plan.rungs)||!plan.rungs.length)throw Error('No compatible subscription model is enabled for this session');
    const eligible = async (p, m) => {
      if (!claude.PROVIDERS[p] || providerWalled(p, m) || (p === s.preferred && preferredWallFresh(s)) || !claude.meta(p).available) return false;
      // The prepaid-credits Claude lane is an automatic rung on Lenny's word
      // (2026-10-27); the prepaid org stops at zero by itself (auto-reload off).
      if (p !== 'anthropic' && p !== 'anthropiccredits') return !isAutoForbidden(p);
      if (providerPolicy.isKilled(p)) return false;
      let meter = claude.usageCheck.lastFor(p);
      if (!Number.isFinite(meter?.checkedAt) || Date.now() - meter.checkedAt > 60000) meter = await claude.usageCheck.check(p, usageCheckOpts());
      return claudeLaneOk(p);
    };
    const currentAllowed = plan.rungs.some(r=>r.provider===s.provider);
    const pin = plan.pin && plan.rungs.find(r=>r.provider===plan.pin);
    let target = null, targetModel = null;
    if (pin && await eligible(pin.provider, pin.model)) { target = pin.provider; targetModel = pin.model; }
    else if (currentAllowed) {
      const cur = plan.rungs.find(r => r.provider === s.provider && r.model === s.model) || plan.rungs.find(r => r.provider === s.provider);
      if (await eligible(s.provider, cur?.model)) { target = s.provider; targetModel = cur?.model || null; }
    }
    if (!target) for (const rung of plan.rungs) { if (await eligible(rung.provider, rung.model)) { target = rung.provider; targetModel = rung.model; break; } }
    // Another send, Stop or archive may have arrived during the policy/meter read.
    if (sessions[key] !== s || s.archived || (!reserved && isSessionBusy(key))) return;
    s.sharedPolicy = plan;
    s._sharedRoutingBlocked = target ? null : 'No verified subscription capacity; request retained';
    if(target && target!==s.provider){
      switchProvider(key,target,{reason:pin?'shared policy pin':'eligible shared subscription'});
    }
    // Antigravity carries several rungs (Gemini, then Claude): run the one that has capacity.
    if (target === 'antigravity' && targetModel && s.model !== targetModel) s.model = targetModel;
    // Keep sharedDefaults true so model/effort and future policy edits still
    // apply. Automatic fallback must not become a permanent manual preference.
  } catch (e) { s._sharedRoutingBlocked = 'Shared subscription routing unavailable: ' + e.message; }
}
async function runPromptWithPolicy(msg){
  const s=sessions[msg.sessionKey];if(!s)return runPrompt(msg);
  // GOVERNED (D8): the counting gate, not the rev-24 llm-policy, routes
  // this session — the policy path (and its helm switches) is superseded.
  if (gateSession().isGoverned(msg.sessionKey)) return runPrompt(msg);
  s.sharedRouting = true;
  await prepareSharedSession(msg.sessionKey);
  return runPrompt(msg);
}
function runPrompt(msg) {
  const key = msg.sessionKey;
  const s = sessions[key];
  if (!s) return reply(msg, { error: 'unknown session' });

  const prompt = String(msg.prompt || '').slice(0, 100_000);
  if (!prompt.trim()) return reply(msg, { error: 'empty prompt' });
  // Slice 6 (card_send): noQueue refuses a busy card by name BEFORE anything
  // is written — no transcript row, no queue entry, no event.
  if (msg.noQueue === true && (isSessionBusy(key) || !durableQueue.hasCapacity())) {
    return reply(msg, { error: `busy: card ${key} or the shared queue has no free slot (noQueue: not queued)`, busy: true });
  }
  // SuperCARL: a message from Lenny's phone or desktop (a client RPC, not a
  // schedule, loop or in-process caller) marks this card as one he works with.
  if (msg.clientId && supercarl && !/^\[SYSTEM\s*[—-]/i.test(prompt)) { try { supercarl.touch(key, prompt, msg.device || 'chat'); } catch {} }
  // t_recv for the timing ledger: the moment the bridge saw this turn.
  const tRecv = Date.now();
  s._tRecv = tRecv;

  // Real user message re-arms LOOP after a manual stop OR a cap pause (system
  // auto-prompts keep prefix) — both are recorded via the SAME _loopStopped
  // flag now (D2), so one reset clears either.
  const loopRearm = loopPolicy.reArmOnUserSend(s, /^\[SYSTEM\s*[—-]/i.test(prompt));
  if (loopRearm) {
    Object.assign(s, loopRearm);
    saveSessions();
  }

  const queued = isSessionBusy(key) || !!(queues[key] || []).length || !!durableQueue.active(key) || !durableQueue.hasCapacity();
  const fromCarl = typeof msg._reply === 'function' && msg.source === 'carl';
  const queueId = typeof msg.requestId === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(msg.requestId) ? msg.requestId : newQueueId();
  let accepted;
  try {
    accepted = durableQueue.accept(key, { id: queueId, prompt, ts: tRecv, tRecv, fresh: msg.fresh === true,
      ...(fromCarl ? { source: 'carl' } : {}) });
  } catch (e) { return reply(msg, { error: e.message }); }
  if (accepted.duplicate) return reply(msg, { ok: true, duplicate: true, id: queueId,
    state: accepted.record.state, queued: !['started', 'completed', 'cancelled'].includes(accepted.record.state) });
  // Persist acceptance before publishing a receipt. Transcript is a projection;
  // the durable request remains recoverable if the process dies between writes.
  appendTranscript(key, { role: 'user', text: prompt, queueId, queued: queued || undefined,
    ...(fromCarl ? { source: 'carl' } : {}), ts: tRecv });
  send({ type: 'claude.event', key, ev: { kind: 'user', text: prompt, queued, queueId,
    position: (queues[key] || []).length, ...(fromCarl ? { source: 'carl' } : {}) } });
  s.lastUsed = tRecv;
  saveSessions();
  send({ type: 'sessions', sessions: sessionList() });
  if (queued) {
    emitQueue(key);
    drainQueue(key);
    return reply(msg, { ok: true, queued: true, position: (queues[key] || []).length, id: queueId });
  }
  const item = durableQueue.claim(key);
  if (!item) return reply(msg, { ok: true, queued: true, id: queueId });
  let runId;
  try { runId = startRun(key, item.prompt, { fresh: item.fresh }); }
  catch (e) {
    const outcome = e.queueOutcome || 'failed';
    finishQueuedWork(key, outcome, e.message);
    // A plain failure is final (send it again); only a capacity/uncertain hold is kept.
    return reply(msg, { ok: true, retained: outcome !== 'failed', failed: outcome === 'failed', state: outcome, id: queueId, error: e.message });
  }
  return reply(msg, { ok: true, runId, id: queueId });
}

/* ---------------- scheduler — standing orders ----------------
   [{id, name, time:"07:30", days:[1,2,3,4,5], repo, model, prompt, enabled, lastFired}]
   Fires through the normal run pipeline, so completion notifications, spoken
   recaps, queueing, and context rollover all apply. Wakes Lenny up with answers. */
const SCHEDULES_PATH = path.join(DATA, 'schedules.json');
let schedules = [];
try { schedules = JSON.parse(fs.readFileSync(SCHEDULES_PATH, 'utf8')); } catch {}
const saveSchedules = () => fs.writeFileSync(SCHEDULES_PATH, JSON.stringify(schedules, null, 2));

// ── Session templates: custom reusable starting points (provider/model/repo/
// starter prompt), synced across every device via the bridge instead of
// per-device localStorage. Built-in personas (Lawyer, Designer, etc.) are a
// static list on the client — only user-saved custom templates live here.
const TEMPLATES_PATH = path.join(DATA, 'templates.json');
let templates = [];
try { templates = JSON.parse(fs.readFileSync(TEMPLATES_PATH, 'utf8')); } catch {}
const saveTemplates = () => fs.writeFileSync(TEMPLATES_PATH, JSON.stringify(templates, null, 2));

function fireSchedule(sc) {
  const key = sc.id;
  if (!sessions[key]) {
    sessions[key] = {
      key, name: `⏰ ${sc.name || 'schedule'}`.slice(0, 60),
      repo: normalizeRepo(sc.repo), model: sc.model || null,
      claudeSessionId: null, created: Date.now(), lastUsed: Date.now(), archived: false,
    };
    saveSessions();
    send({ type: 'sessions', sessions: sessionList() });
  }
  const item = { id: newQueueId(), prompt: sc.prompt, model: sc.model, explicitModel: true, ts: Date.now() };
  durableQueue.accept(key, item);
  appendTranscript(key, { role: 'user', text: sc.prompt, queueId: item.id, queued: true, ts: item.ts });
  send({ type: 'claude.event', key, ev: { kind: 'user', text: sc.prompt, queued: true, queueId: item.id } });
  emitQueue(key);
  drainQueue(key);
  sessions[key].lastUsed = Date.now();
  saveSessions();
}

function checkSchedules() {
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const stamp = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  for (const sc of schedules) {
    if (sc.enabled === false || !sc.prompt) continue;
    if (sc.time !== hhmm) continue;
    if (Array.isArray(sc.days) && sc.days.length && !sc.days.includes(now.getDay())) continue;
    if (sc.lastFired === stamp) continue;
    sc.lastFired = stamp;
    saveSchedules();
    try { fireSchedule(sc); } catch { /* never let one bad schedule kill the loop */ }
  }
}
setInterval(checkSchedules, 30_000);

// ── Morning digest (v1 — Lenny's ask: "cram everything in, I'll cut it down") ──
// Cross-stack daily digest: every vault project's current state-of-play page
// (the canonical "what's next" source per the vault's own workflow — Lenny's
// close-out sessions already write these), Mothership's own session triage
// counts, and recent Harvester activity. Delivered as a real push notification
// (even with the app closed — bridge -> hub 'notify' with forcePush -> VAPID)
// plus a full digest.json a Morning page can render on open.
//
// Deliberately NOT wired in v1: email. No Gmail OAuth credentials exist in
// this bridge's config — rather than fake a count, the digest says so plainly.
// Deliberately generous in v1 per the ask: every project's FULL raw
// state-of-play content ships in the digest (they're already <60 lines each
// by vault convention), not just a one-line summary — cut it down once you
// see what's actually useful day to day.
const DIGEST_PATH = path.join(DATA, 'digest.json');
// C3 (slice 9): was a second hand-typed 'C:\MothershipDrive\...' literal — now the
// one digest-core.js already derives from bridge/lib/paths.js.
const VAULT_STATE_OF_PLAY = digestCore.VAULT_STATE_OF_PLAY;
const HARVEST_SUPABASE_URL = '';
const HARVEST_SUPABASE_ANON = '';

const STALE_DAYS = 21; // 3 weeks with no touch on a page this fast-moving is worth a flag
/**
 * Read every state-of-play page off the vault.
 *
 * **This ran on a 15-minute timer** (`refreshChangedProjects`; since 1.9.119 the
 * daytime re-brief is off by default and the vault is read once, at the 3am build), and
 * `VAULT_STATE_OF_PLAY` is on `G:\` — Google Drive File Stream. It used to use
 * `fs.readdirSync` / `readFileSync` / `statSync`, which is the one thing this
 * bridge's CLAUDE.md forbids outright:
 *
 *   "no sync fs call may ever touch a path that can live on G:\ ... Use
 *    lib/safe-fs.js"
 *
 * That rule was written after 2026-08-01, when a wedged Drive froze the event
 * loop, the 30s ping stopped, and the hub flipped Workstation offline for 17
 * minutes with NO log line for the whole outage. This function was still
 * breaking it, on a timer, and it took the connection down again on 2026-08-24
 * — 13 seconds after safe-fs logged "g:\ stopped answering", the heartbeat
 * died. From the phone that is not "the vault is slow", it is **every request
 * failing with `not connected`**.
 *
 * Now: async, deadlined, and skipped entirely while the volume is known-stalled.
 * A missed digest cycle costs a stale Morning Brief. A frozen bridge costs the
 * whole machine.
 */
const BRIEF_CARDS_MANIFEST = '_brief-cards.json';
const MANIFEST_PROJECT_CONTENT_CAP = 20_000; // raised: a manifest card now carries its lanes too

// C1 (slice 9): this bridge.js copy (async, safe-fs, deadlined) IS the fix
// digest-core.js's old sync copy needed — it has been moved there (same
// body, same behaviour) so there is one definition instead of two, and
// digest-core.js's callers (the standalone build-morning-brief.mjs script)
// get the same wedged-Drive protection this live process already had.
const readVaultProjectsFlat = digestCore.readVaultProjectsFlat;

// Reads a card + its lane files per the (optional) `_brief-cards.json` manifest
// — same mechanism as bridge/lib/digest-core.js's readVaultProjectsFromManifest,
// reimplemented here on safe-fs only (this function runs on the live 15-minute
// timer; digest-core.js's copy is only exercised by the standalone scheduled
// script). A leading underscore means readVaultProjectsFlat's own filter above
// already ignores this file as a card. Every read is sfReadFile/sfStat — no
// sync fs call, ever, on this path. Missing manifest, bad JSON, or a card whose
// own file can't be read all degrade gracefully; only a totally-unparseable or
// empty manifest falls all the way back to readVaultProjectsFlat.
// One gatherer for the life of the process: its feed cache (10 min) is what
// stops the 15-minute refresh from re-fetching the Hub, Beehiiv and Ops health
// once per card.
const briefGatherer = briefEvidence.createGatherer();

async function readVaultProjectsFromManifest() {
  const manifestPath = path.join(VAULT_STATE_OF_PLAY, BRIEF_CARDS_MANIFEST);
  const raw = await sfReadFile(manifestPath);
  if (raw == null) return null;
  let manifest;
  try { manifest = JSON.parse(raw); } catch { return null; }
  if (!manifest || !Array.isArray(manifest.cards) || !manifest.cards.length) return null;

  const out = [];
  for (const card of manifest.cards) {
    const parts = [];
    let newestMtimeMs = null;

    const ownPath = path.join(VAULT_STATE_OF_PLAY, card.file);
    const ownContent = await sfReadFile(ownPath);
    if (ownContent != null) {
      parts.push(ownContent);
      const st = await sfStat(ownPath);
      if (st) newestMtimeMs = st.mtimeMs;
    } // a card whose own file is missing/unreachable still renders — lanes carry it

    for (const laneFile of card.lanes || []) {
      const lanePath = path.join(VAULT_STATE_OF_PLAY, laneFile);
      const laneContent = await sfReadFile(lanePath);
      if (laneContent == null) continue; // skipped silently, never an error
      const laneName = laneFile.replace(/\.md$/, '');
      parts.push(`\n\n## Lane: ${laneName}\n${laneContent}`);
      const st = await sfStat(lanePath);
      if (st && (newestMtimeMs == null || st.mtimeMs > newestMtimeMs)) newestMtimeMs = st.mtimeMs;
    }

    const page = parts.join('').slice(0, MANIFEST_PROJECT_CONTENT_CAP);
    // 1.9.91: the day's evidence (commits, logged sessions, live feeds) rides
    // in FRONT of the page — see lib/brief-evidence.js for why. The hash takes
    // the page plus the evidence's stable key, so the 15-minute refresh
    // re-briefs a card when something new happened, not when a counter ticks.
    let ev = null;
    try { ev = await briefGatherer.forCard(card); }
    catch (e) { console.warn(`[digest] evidence ${card.name}: ${e.message}`); }
    const content = briefEvidence.evidenceBlock(ev) + page;
    const daysSinceUpdate = newestMtimeMs ? Math.floor((Date.now() - newestMtimeMs) / 86_400_000) : null;
    out.push({
      name: card.name,
      content,
      daysSinceUpdate,
      stale: daysSinceUpdate != null && daysSinceUpdate >= STALE_DAYS,
      contentHash: digestCore.projectHash(page + (ev ? ev.key : '')),
      depth: card.depth === 'long' ? 'long' : 'short',
      focus: typeof card.focus === 'string' ? card.focus.slice(0, 600) : '',
      evidence: ev ? ev.sources : [],
    });
  }
  return out; // manifest order preserved — this is Lenny's order, not alphabetical
}

// Set by the last readVaultProjects() call. The stage needs to know whether the
// order it received is AUTHORED (Lenny's manifest, must be left alone) or the
// alphabetical fallback (which the stage is right to re-sort by freshness).
let manifestOrdered = false;

async function readVaultProjects() {
  if (isStalled(VAULT_STATE_OF_PLAY)) {
    console.error('[digest] vault skipped — the G: drive is not answering (re-probed in 60s)');
    return [];
  }
  const viaManifest = await readVaultProjectsFromManifest();
  if (viaManifest) { manifestOrdered = true; return viaManifest; }
  manifestOrdered = false;
  return readVaultProjectsFlat();
}

// Duplicate keys in .env.master are a CONFIRMED recurring bug class, not a
// theoretical one — the live Mothership hub token has been the SECOND
// occurrence of MOTHERSHIP_HUB_TOKEN twice now, and a naive grep/env-loader
// that takes the first match silently picks the dead one. Never logs/ships a
// full secret value, only the key name + a masked preview, so this digest
// (which lands in digest.json and a push notification) can't itself become
// a credential leak.
// C1 (slice 9): maskSecret + checkEnvMasterDuplicates were byte-identical
// copies of digest-core.js's own versions — one definition now, there.
const maskSecret = digestCore.maskSecret;
const checkEnvMasterDuplicates = digestCore.checkEnvMasterDuplicates;

function mothershipDigestSummary() {
  const list = sessionList();
  let stuck = 0, running = 0;
  const stuckNames = [];
  for (const s of list) {
    if (s.hangFlag) { stuck++; stuckNames.push(s.name); }
    else if (isSessionBusy(s.key)) running++;
  }
  return { total: list.length, stuck, stuckNames, running };
}

async function fetchHarvestSummary() {
  try {
    const res = await fetch(
      `${HARVEST_SUPABASE_URL}/rest/v1/harvest_events?select=title,created_at&order=created_at.desc&limit=15`,
      { headers: { apikey: HARVEST_SUPABASE_ANON, Authorization: `Bearer ${HARVEST_SUPABASE_ANON}`, 'Accept-Profile': 'fleet' }, signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const rows = await res.json();
    const since = Date.now() - 24 * 3600_000;
    const last24h = rows.filter((r) => new Date(r.created_at).getTime() > since);
    return { last24hCount: last24h.length, recentTitles: rows.slice(0, 8).map((r) => r.title) };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Brief generation ──
// Two spoken pieces per project, ONE model call: LINE (the 25-word one-liner
// the list has always shown) + BRIEF (140-200 words for the full-screen
// Morning Brief stage — macro view of the project as a business/product/life
// project, then the micro view of what's in flight, ending on the next action).
// Flat-rate only (Grok → Antigravity → Codex via runners.oneShot, $0 marginal).
// A slow/offline model must never block
// or break the digest — the raw page ships regardless.
// "Depth only where it moved" — Lenny's own words on 2026-09-03 were that this
// is NOT a hard rule: "can u add a settings feature where we can toggle
// something like this or revisit it later." So it is a real switch, not a
// constant. ON (default) = spend the words on the lanes that actually changed
// and skim the rest. OFF = give every lane its even share regardless of
// movement. The pref lives in data/ (never config.json, which self-update
// leaves alone anyway but which is the secrets file) and is read on every
// brief, so flipping it takes effect on the next re-brief with no restart.
const BRIEF_PREFS_PATH = path.join(DATA, 'brief-prefs.json');
const BRIEF_PREFS_DEFAULT = { depthWhereItMoved: true, voices: {}, boards: true };
const VOICE_ID_RE = /^[a-z][a-z0-9_]{0,39}$/i;
function readBriefPrefs() {
  try { return { ...BRIEF_PREFS_DEFAULT, ...JSON.parse(fs.readFileSync(BRIEF_PREFS_PATH, 'utf8')) }; }
  catch { return { ...BRIEF_PREFS_DEFAULT }; }
}
function writeBriefPrefs(next) {
  const merged = { ...readBriefPrefs(), ...next };
  merged.depthWhereItMoved = !!merged.depthWhereItMoved;
  merged.boards = merged.boards !== false;
  // voices = { "<card name>": "<kokoro voice id>" } — what the stage plays each
  // card in, so the overnight prewarm voices the RIGHT voice (it used to warm
  // Marcus only, and every Lily/June card was synthesized live on open).
  const v = {};
  for (const [k, id] of Object.entries(merged.voices || {})) {
    if (typeof k === 'string' && k.length <= 80 && VOICE_ID_RE.test(String(id))) v[k] = String(id);
  }
  merged.voices = v;
  fs.writeFileSync(BRIEF_PREFS_PATH, JSON.stringify(merged, null, 2));
  return merged;
}
// C1 (slice 9): BRIEF_PROMPT_HEAD and parseBriefPack were byte-identical
// (or, for BRIEF_PROMPT_HEAD, had ALREADY DRIFTED — digest-core.js's copy
// lacked the depthWhereItMoved option, docs/loop-facts.md: "signatures
// already drifted") copies of digest-core.js's own versions. digest-core.js
// now carries the richer (depth-aware) definition; one definition, imported.
const BRIEF_PROMPT_HEAD = digestCore.BRIEF_PROMPT_HEAD;
const parseBriefPack = digestCore.parseBriefPack;

// → { oneLiner, brief, source } or null. Flat-rate chain only (Grok → Antigravity → Codex).
async function generateBrief(p) {
  // 1.9.91: one prompt builder (digest-core.briefPrompt) for every caller; the
  // card's depth ('long' for the four big ones) and focus come from the manifest.
  const prefs = readBriefPrefs();
  const prompt = digestCore.briefPrompt(p.name, p.full, { depthWhereItMoved: prefs.depthWhereItMoved, depth: p.depth, focus: p.focus });
  const viaFlat = await new Promise((resolve) => {
    // 120 s (fresh-eyes #7): a flat-rate brief takes 50–120 s; the 60 s cap
    // killed the median one mid-sentence.
    // safe: tools locked down, empty folder — the evidence carries text the
    // bridge did not write (see runners/index.js safeCwd).
    try { claude.oneShot(prompt, resolve, { timeoutMs: 150_000, safe: true }); } catch { resolve(null); }
  });
  let pack = parseBriefPack(viaFlat);
  if (pack && (pack.oneLiner || pack.brief)) return { ...pack, source: 'flat-rate' };
  // The local Ollama floor was removed 2026-09-18 (Ollama uninstalled from
  // Workstation). With every flat-rate lane down the card keeps its previous line.
  return null;
}

// ── Brief audio (pre-synthesized, Workstation Kokoro plant) ──
// The full-screen stage wants instant playback + one continuous envelope per
// card, so each brief is rendered to ONE mp3 (a brief is ~1.3k chars, under the
// plant's 2.2k cap) and cached on disk keyed by (project, voice, text hash).
// Nothing here touches AgentHub — read-only client of the same plant tts.speak
// uses. Phone falls back to chunked tts.speak if the plant is down.
const BRIEF_AUDIO_DIR = path.join(DATA, 'brief-audio');
const BRIEF_DEFAULT_VOICE = 'marcus';
const briefAudioInflight = new Map();
// 2200 was the companion of the old "140 to 200 words" brief. The 20-card
// manifest raised the cap to ~2 minutes (~300 words, ~1,900 chars) and the
// model overran it on one card — Mothership came in at 2,381 chars and lost its
// last 181, which is exactly the "next thing to do" sentence the whole brief
// builds to. 3,600 leaves real headroom, and an overrun now ends on a sentence
// instead of mid-word, so a runaway is still cut but never sounds broken.
const BRIEF_SPEECH_CAP = 3600;
function briefTextFor(p) {
  const t = p?.brief || p?.oneLiner || '';
  const flat = String(t)
    .replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1').replace(/https?:\/\/\S+/g, ' link ')
    .replace(/\s+/g, ' ').trim();
  if (flat.length <= BRIEF_SPEECH_CAP) return flat;
  const cut = flat.slice(0, BRIEF_SPEECH_CAP);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > BRIEF_SPEECH_CAP * 0.6 ? cut.slice(0, end + 1) : cut;
}
/** Hash of the exact text Kokoro reads — the hub keys a card's audio by it, so
    a voice cached yesterday can never play under today's words. */
function briefAudioKey(p) {
  const t = briefTextFor(p);
  return t ? crypto.createHash('sha1').update(t).digest('hex').slice(0, 12) : null;
}
// One mp3 from the local Voice Factory plant (Kokoro, zero metered spend). Shared by the
// brief audio and the approval-inbox audio pills. Throws on a plant error.
async function plantSpeak(text, voice, timeoutMs = 45_000) {
  const base = String(cfg.ttsUrl || process.env.MOTHERSHIP_TTS_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const r = await fetch(`${base}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'hexgrad/Kokoro-82M', input: String(text).slice(0, 2200), voice, response_format: 'mp3' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`kokoro tts ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1000) throw new Error('kokoro returned no audio');
  return buf;
}
function briefAudioPath(name, voice, text) {
  const hash = crypto.createHash('sha1').update(`${voice}\n${text}`).digest('hex').slice(0, 12);
  const safe = String(name).replace(/[^a-z0-9_-]/gi, '_').slice(0, 60);
  return path.join(BRIEF_AUDIO_DIR, `${safe}__${voice}__${hash}.mp3`);
}
async function synthBriefAudio(name, voice, text) {
  const file = briefAudioPath(name, voice, text);
  try { if (fs.existsSync(file)) return { file, cached: true }; } catch {}
  if (briefAudioInflight.has(file)) return briefAudioInflight.get(file);
  const job = (async () => {
    // 128 kbps from the plant → 48 kbps speech: ~60% less down the phone
    const buf = await mediaShrink.speech(await plantSpeak(text, voice, 90_000));
    try { fs.mkdirSync(BRIEF_AUDIO_DIR, { recursive: true }); } catch {}
    fs.writeFileSync(file, buf);
    return { file, cached: false };
  })().finally(() => briefAudioInflight.delete(file));
  briefAudioInflight.set(file, job);
  return job;
}
function pruneBriefAudio(days = 4) {
  try {
    const cutoff = Date.now() - days * 86_400_000;
    for (const f of fs.readdirSync(BRIEF_AUDIO_DIR)) {
      const fp = path.join(BRIEF_AUDIO_DIR, f);
      try { if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); } catch {}
    }
  } catch {}
}
// What the hub already holds, so a 15-minute re-brief of one card does not
// re-send all 23 files (10-21 log: "23 uploaded" ~56 times in a day). The hub
// keeps an upload 4 days; anything sent more than 2 days ago goes up again.
const BRIEF_AUDIO_SENT = path.join(BRIEF_AUDIO_DIR, 'uploaded.json');
const BRIEF_AUDIO_RESEND_MS = 2 * 86_400_000;
async function prewarmBriefAudio(digest) {
  let ok = 0, fail = 0, uploaded = 0;
  const voices = readBriefPrefs().voices || {};
  let sent = {};
  try { sent = JSON.parse(fs.readFileSync(BRIEF_AUDIO_SENT, 'utf8')) || {}; } catch {}
  const now = Date.now();
  const kept = {};
  for (const p of digest.projects || []) {
    const text = briefTextFor(p);
    if (!text) continue;
    const voice = voices[p.name] || BRIEF_DEFAULT_VOICE;
    try {
      const { file } = await synthBriefAudio(p.name, voice, text);
      ok++;
      const id = `${p.name}|${voice}|${briefAudioKey(p)}`;
      if (sent[id] && now - sent[id] < BRIEF_AUDIO_RESEND_MS) { kept[id] = sent[id]; continue; }
      try {
        await digestCore.putAudio(cfg.hubUrl, cfg.token, p.name, voice, fs.readFileSync(file), briefAudioKey(p));
        uploaded++;
        kept[id] = now;
      } catch (e) { console.warn(`[digest] audio upload ${p.name}:`, e.message); }
    }
    catch (e) { fail++; if (fail >= 3) { console.warn('[digest] brief audio prewarm: plant not answering —', e.message); break; } }
  }
  try { fs.mkdirSync(BRIEF_AUDIO_DIR, { recursive: true }); fs.writeFileSync(BRIEF_AUDIO_SENT, JSON.stringify(kept)); } catch {}
  if (fail || uploaded) console.log(`[digest] brief audio prewarmed: ${ok} ok, ${fail} failed, ${uploaded} uploaded`);
  pruneBriefAudio();
}

// The tiles behind the voice (1.9.102): the brief's facts, one per tile, drawn
// by the app. They replaced the 1.9.93 image boards (Lenny: too small to read,
// "no borders", "each one can just be a single thing"). See lib/brief-tiles.js.
const tileMaker = briefTiles.createTileMaker({
  dataDir: DATA,
  oneShot: (prompt, cb, opts) => claude.oneShot(prompt, cb, opts),
  log: (...a) => console.log('[tiles]', ...a),
});
async function planBriefTiles(digest) {
  if (readBriefPrefs().boards === false) return;
  if (tileMaker.isRunning()) return; // the run in flight publishes once when it lands
  try {
    const made = await tileMaker.run(digest);
    if (!made) return;
    const d = readDigestFile();
    if (d && localStamp(d.generatedAt) === localStamp(digest.generatedAt)) await publishDigestNow(d);
  } catch (e) { console.warn('[tiles] run failed:', e.message); }
}

async function publishDigestNow(digest) {
  if (!digest?.projects?.length) return;
  try { tileMaker.attach(digest); } catch {}
  for (const p of digest.projects) p.audioKey = briefAudioKey(p);
  const r = await digestCore.publishToHub(cfg.hubUrl, cfg.token, digest);
  digest.publishedAt = Date.now();
  writeDigestFile(digest);
  console.log(`[digest] published to mothership (${digest.projects.length} projects)`);
  return r;
}

// Skeleton first, one-liners in the background. The Morning tab used to wait
// on ~32 sequential model calls (~10-15 min, or ~20 min if the plant was
// down) before digest.json existed. The 4am nightly recycle then killed that
// in-flight run, so opening Morning at 7am showed "Build now". Write the
// vault pages + mothership + harvest immediately; fill one-liners after.
function digestHour() {
  const h = Number(cfg.digestHour);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 3;
}
function localStamp(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function readDigestFile() {
  try { return JSON.parse(fs.readFileSync(DIGEST_PATH, 'utf8')); } catch { return null; }
}
function writeDigestFile(digest) {
  try { fs.writeFileSync(DIGEST_PATH, JSON.stringify(digest, null, 2)); }
  catch (e) { console.error('[digest] write failed:', e.message); }
}
function isTodayDigest(d) {
  return !!(d && d.generatedAt && localStamp(d.generatedAt) === localStamp());
}
function summariesIncomplete(d) {
  if (!d?.projects?.length) return false;
  // briefsDone is the v1.9.9 marker: a pre-brief digest (one-liners only)
  // gets exactly one more fill pass to grow its briefs, then rests.
  if (d.summariesDone && d.briefsDone) return false;
  if (d.building) return true;
  return !d.briefsDone || d.projects.some((p) => !p.oneLiner);
}
function digestNotifyBits(digest) {
  const bits = [];
  if (digest.mothership?.stuck) bits.push(`${digest.mothership.stuck} session${digest.mothership.stuck > 1 ? 's' : ''} stuck`);
  if (digest.harvest?.last24hCount != null) bits.push(`${digest.harvest.last24hCount} harvested overnight`);
  if (digest.keeperReview) bits.push('Income Keeper weekly review inside');
  bits.push(`${digest.projects?.length || 0} projects covered`);
  if (digest.staleProjects?.length) bits.push(`${digest.staleProjects.length} project page${digest.staleProjects.length > 1 ? 's' : ''} stale (21d+)`);
  if (digest.secrets?.duplicateCount) bits.push(`${digest.secrets.duplicateCount} duplicate key${digest.secrets.duplicateCount > 1 ? 's' : ''} in .env.master`);
  return bits;
}
let digestBuild = null;
function digestPublic(d) {
  if (!d) return { error: 'no digest yet — first one builds automatically, or tap Rebuild', building: !!digestBuild };
  return { ...d, building: !!(digestBuild || d.building) };
}

async function makeSkeleton() {
  const projects = await readVaultProjects();
  const harvest = await fetchHarvestSummary();
  const mothership = mothershipDigestSummary();
  const summarized = projects.map((p) => ({
    name: p.name, oneLiner: null, brief: null, full: p.content,
    daysSinceUpdate: p.daysSinceUpdate, stale: p.stale, contentHash: p.contentHash,
    depth: p.depth || 'short', focus: p.focus || '', evidence: p.evidence || [],
  }));
  const staleProjects = summarized
    .filter((p) => p.stale)
    .map((p) => ({ name: p.name, daysSinceUpdate: p.daysSinceUpdate }))
    .sort((a, b) => b.daysSinceUpdate - a.daysSinceUpdate);
  const digest = {
    generatedAt: Date.now(),
    building: true,
    // 'manifest' means the order of `projects` is LENNY'S (from _brief-cards.json)
    // and the stage must not re-sort it. 'flat' is the alphabetical fallback,
    // where the stage's own freshness sort is still the better default.
    cardOrder: manifestOrdered ? 'manifest' : 'flat',
    summarized: 0,
    summarizeTotal: summarized.length,
    mothership,
    harvest,
    staleProjects,
    secrets: checkEnvMasterDuplicates(),
    email: { wired: false, note: 'Gmail not connected yet — needs OAuth credentials in bridge config. Not faked.' },
    projects: summarized,
  };
  writeDigestFile(digest);
  return digest;
}

async function fillSummaries(digest) {
  // Three in flight at once: a flat-rate brief takes 50-120s, 34 projects
  // serially was ~70 min; the pool brings the nightly pass to ~25 min and a
  // daytime catch-up stops feeling broken. Writes after every project so the
  // Morning tab / stage see briefs as they land.
  const total = digest.projects.length;
  const POOL = 3;
  let fails = 0, next = 0, done = 0, abort = false;
  const worker = async () => {
    while (!abort) {
      const i = next++;
      if (i >= total) return;
      const p = digest.projects[i];
      if (p.oneLiner && p.brief) { done++; digest.summarized = done; continue; }
      // fresh-eyes #7: never compete with a live phone turn for the helm.
      if (!(await waitForIdle(15 * 60_000))) {
        console.warn(`[digest] bridge busy for 15 min — ${p.name} ships without a brief this pass`);
        done++; digest.summarized = done;
        continue;
      }
      const pack = await generateBrief(p);
      // 2026-10-27: every attempt is stamped, pass or fail, so a card whose
      // page did not change is not re-briefed on the next 15-minute tick
      // (digest-core.applyVaultToDigest honours the stamp for BRIEF_RETRY_MS).
      digestCore.markBriefTried(p);
      if (pack) {
        if (pack.oneLiner) p.oneLiner = pack.oneLiner;
        if (pack.brief) p.brief = pack.brief;
        p.briefSource = pack.source;
        fails = 0;
        digest.summarizerDownUntil = 0;
      } else if (++fails >= 3) {
        abort = true;
        // Every flat-rate lane refused in a row: the remaining cards keep their
        // last brief, the whole digest backs off, and the 15-minute tick says
        // so once an hour instead of launching three CLIs per card.
        let held = 0;
        for (const q of digest.projects) {
          if (q.oneLiner && q.brief) continue;
          if (!q.briefTriedAt || q.briefTriedHash !== q.contentHash) { digestCore.markBriefTried(q); held++; }
        }
        digest.summarizerDownUntil = Date.now() + digestCore.BRIEF_RETRY_MS;
        console.warn(`[digest] no summarizer answering — ${held} card(s) keep their last brief; next try after ${new Date(digest.summarizerDownUntil).toLocaleTimeString()}`);
      }
      done++;
      digest.summarized = done;
      digest.building = true;
      writeDigestFile(digest);
    }
  };
  await Promise.all(Array.from({ length: POOL }, worker));
  digest.building = false;
  digest.summariesDone = true;
  digest.briefsDone = true;
  writeDigestFile(digest);
  // Audio after text: best effort, never blocks the digest being "done".
  publishDigestNow(digest).catch((e) => console.warn('[digest] hub publish:', e.message));
  planBriefTiles(digest).catch(() => {}); // tiles need no voice; they plan beside the prewarm
  prewarmBriefAudio(digest).catch(() => {});
  return digest;
}

const DIGEST_LOCK = path.join(DATA, 'digest.lock');
function startDigestBuild({ force = false, notify = false } = {}) {
  if (digestBuild) return digestBuild;
  if (!digestCore.acquireLock(DIGEST_LOCK)) {
    console.log('[digest] another builder holds the lock — skip');
    return null;
  }
  digestBuild = (async () => {
    try {
      let digest = readDigestFile();
      const prevDigest = digest;
      const today = isTodayDigest(digest);
      if (force || !today) {
        console.log('[digest] writing skeleton (readable immediately)...');
        digest = await makeSkeleton();
        if (notify) {
          const bits = digestNotifyBits(digest);
          send({ type: 'notify', title: '🌅 Morning digest ready', body: bits.join(' · '), tag: 'morning-digest', forcePush: true });
        }
      } else {
        digest.building = true;
        writeDigestFile(digest);
      }
      // F17: fold the Income Keeper's weekly review in when its digest-input
      // record is newer than the last digest (see digest-core.applyKeeperReview).
      await digestCore.applyKeeperReview(digest, prevDigest).catch(() => {});
      writeDigestFile(digest);
      console.log('[digest] filling one-liners in the background...');
      digest = await fillSummaries(digest);
      console.log(`[digest] ready: ${digestNotifyBits(digest).join(', ')}`);
      return digest;
    } catch (e) {
      console.error('[digest] build failed:', e.message);
      const d = readDigestFile();
      if (d) { d.building = false; writeDigestFile(d); }
      throw e;
    } finally {
      digestBuild = null;
      digestCore.releaseLock(DIGEST_LOCK);
    }
  })();
  return digestBuild;
}

function catchUpDigest() {
  if (cfg.digestEnabled === false) return;
  if (new Date().getHours() < digestHour()) return;
  const d = readDigestFile();
  if (isTodayDigest(d) && !summariesIncomplete(d)) {
    // Async now — a bare call here would be an unhandled rejection, which this
    // bridge treats as fatal.
    refreshChangedProjects().catch((e) => console.error('[digest] catch-up refresh failed:', e.message || e));
    return;
  }
  console.log('[digest] catch-up — today\'s brief missing or unfinished');
  startDigestBuild({ force: !isTodayDigest(d), notify: !isTodayDigest(d) });
}

function checkMorningDigest() {
  if (cfg.digestEnabled === false) return;
  if (new Date().getHours() !== digestHour()) return;
  const d = readDigestFile();
  if (isTodayDigest(d) && !summariesIncomplete(d)) return;
  if (digestBuild) return;
  console.log('[digest] scheduled morning digest...');
  startDigestBuild({ force: !isTodayDigest(d), notify: true });
}

async function refreshChangedProjects() {
  if (cfg.digestEnabled === false) return;
  if (digestBuild) return;
  if (new Date().getHours() < digestHour()) return;
  const d = readDigestFile();
  if (!isTodayDigest(d)) return;
  // 2026-10-27, Lenny: "the morning brief should only run in the morning at
  // like 3am like before." The daytime re-brief (added 2026-08-21) is OFF
  // unless config `rebriefDuringDay` is true. The quiet 15-minute tick then
  // only re-sends an unpublished digest to the hub: no vault read, no model
  // call, no tile plan. The one build is checkMorningDigest at digestHour
  // (plus the boot catch-up when that build was missed or left unfinished).
  if (cfg.rebriefDuringDay !== true) {
    if (!d.publishedAt) publishDigestNow(d).catch((e) => console.warn('[digest] hub publish:', e.message));
    return;
  }
  const vault = await readVaultProjects();
  if (!vault.length) return;
  const now = Date.now();
  const changed = digestCore.applyVaultToDigest(d, vault, now);
  // Heal a digest built before cardOrder existed. Without this the stamp only
  // appears at the next full rebuild, and until then the stage re-sorts Lenny's
  // 20 cards by freshness — the exact bug this field exists to stop.
  const want = manifestOrdered ? 'manifest' : 'flat';
  const orderStale = d.cardOrder !== want;
  if (orderStale) d.cardOrder = want;
  if (changed) {
    // 2026-10-27 incident (vault concepts/incidents/2026-10-27-morning-brief-
    // rebrief-loop-drains-antigravity): three brakes on the re-brief, each
    // independent. (1) While every summarizer lane was down at the last pass,
    // nothing is launched until the back-off ends. (2) At most
    // REBRIEF_PASSES_PER_DAY daytime passes; the 3am build is not counted.
    // (3) applyVaultToDigest only counts a missing brief as a change once per
    // BRIEF_RETRY_MS. None of this writes the mutated digest on a skip, so the
    // cards keep their last brief on disk and on the hub.
    const downUntil = Number(d.summarizerDownUntil) || 0;
    if (downUntil > now) {
      if (now - rebriefQuietLoggedAt > 60 * 60_000) {
        rebriefQuietLoggedAt = now;
        console.log(`[digest] ${changed} card(s) wait for a brief — every summarizer lane was down at the last pass; next try after ${new Date(downUntil).toLocaleTimeString()}`);
      }
      return;
    }
    const passes = d.rebriefPasses && d.rebriefPasses.day === d.day ? Number(d.rebriefPasses.n) || 0 : 0;
    if (passes >= REBRIEF_PASSES_PER_DAY) {
      if (now - rebriefQuietLoggedAt > 60 * 60_000) {
        rebriefQuietLoggedAt = now;
        console.log(`[digest] ${changed} card(s) changed but today's ${REBRIEF_PASSES_PER_DAY} re-brief passes are used — they wait for the 3am build`);
      }
      return;
    }
    d.rebriefPasses = { day: d.day, n: passes + 1 };
    console.log(`[digest] ${changed} project page(s) changed since the 3am snapshot — re-briefing (pass ${passes + 1}/${REBRIEF_PASSES_PER_DAY} today)`);
    d.briefsDone = false;
    d.summariesDone = false;
    writeDigestFile(d);
    startDigestBuild({ force: false, notify: false });
    return;
  }
  if (orderStale) { writeDigestFile(d); d.publishedAt = null; } // the hub's copy is stale too
  if (!d.publishedAt) publishDigestNow(d).catch((e) => console.warn('[digest] hub publish:', e.message));
  // A busy card's redraw waits out its cooldown with no re-brief to wake it, so
  // the quiet tick asks too (cheap when nothing is due).
  else if (!tileMaker.isRunning() && tileMaker.due(d)) planBriefTiles(d).catch(() => {});
}

// Daytime re-brief passes per day (config `rebriefPassesPerDay`, 1–48). The
// 15-minute tick used to allow 96; see refreshChangedProjects.
const REBRIEF_PASSES_PER_DAY = Math.min(48, Math.max(1, Number(cfg.rebriefPassesPerDay) || 12));
let rebriefQuietLoggedAt = 0;
setTimeout(catchUpDigest, 20_000);
setInterval(checkMorningDigest, 5 * 60_000);
setInterval(() => {
  // An async callback on a timer that rejects is an unhandled rejection, and
  // this bridge treats those as fatal (see the top-of-file net).
  refreshChangedProjects().catch((e) => console.error('[digest] refresh failed:', e.message || e));
}, 15 * 60_000);

/* ---------------- dispatch ---------------- */

/* ---- Ladder Control door (lib/ladder-control.js) ----
   The desk's Ladder Control page reaches the counting gate only
   through this door; the gate's admin token stays inside this process
   (read by name from .env.master by the door itself, injected on
   writes, never logged or sent to the browser). Lazily seated: a
   broken door costs only the page's calls, never the bridge. */
let ladderDoorInst = null;
function ladderDoor() {
  if (!ladderDoorInst) ladderDoorInst = require('./lib/ladder-control').createLadderDoor();
  return ladderDoorInst;
}

/* ---- Governed session layer (lib/gate-session.js) — checklist D8/D9 ----
   Sessions named in bridge/gate-session.json register with the counting
   gate and let the GATE execute their drops down the build ladder. The
   rev-24 policy walk (X1(b) helm-switch-on-cap) is SUPERSEDED for those
   sessions: governed caps go to the gate's decision door, and if the
   gate cannot rule, the session stays on its helm and the failure
   surfaces — it never falls back to the old walk. Lazily seated like
   the ladder door: a broken module costs only governed sessions. */
let gateSessionInst = null;
function gateSession() {
  if (!gateSessionInst) gateSessionInst = require('./lib/gate-session');
  return gateSessionInst;
}

// Move a governed session's helm to the pool the gate orders. The gate
// picks the pool; the bridge only translates pool -> runner (and, for
// the AGY partner seat, the model). Context carries via switchProvider's
// native-id stash + transcript re-prime, as for every helm change.
function governedApplyHelm(key, pool, reason) {
  const s = sessions[key];
  if (!s) return false;
  const gs = gateSession();
  const target = gs.providerForPool(pool);
  if (!target) { console.error(`[gate-session] ${key}: no bridge helm for gate pool ${pool}`); return false; }
  const curProvider = s.provider || DEFAULT_PROVIDER;
  const curPool = s.gatePool || gs.poolForProvider(curProvider, s.model);
  if (curProvider !== target.provider) {
    try { switchProvider(key, target.provider, { auto: true, governed: true, reason: reason || 'gate-position' }); }
    catch (e) { console.error(`[gate-session] ${key}: helm switch to ${target.provider} failed:`, e.message); return false; }
  }
  if (curPool !== pool) {
    // Same brain, different pool family (AGY Gemini <-> AGY partner):
    // switchProvider no-ops a same-provider move, so the model follows
    // the pool here — the target pool's seat model, or the runner
    // default when the pool names none.
    s.model = target.model && turnModel.fitsProvider(target.model, target.provider) ? target.model : null;
  }
  s.gatePool = pool;
  saveSessions();
  send({ type: 'sessions', sessions: sessionList() });
  return true;
}

// The governed cap path (D8). A governed session's pool exhausted
// mid-turn: (1) the session's OWN wrap machinery runs first — the gate
// never authors wrap content, and no helm moves before the wrap
// attempt; (2) the gate's decision door latches the pool and orders
// the drop; (3) the helm follows the gate's answer and the interrupted
// turn re-runs on the new helm. Fail-closed throughout (audit X4): a
// wrap that cannot be proven AND no transcript history to carry means
// STOP + surface; an unreachable gate means STAY + surface. There is
// no fallback to the rev-24 walk on this path.
async function governedCapDrop(key, { prompt = null, startedAt = 0, errorText = '' } = {}) {
  const s = sessions[key];
  if (!s) return { action: 'error', error: 'unknown session' };
  const gs = gateSession();
  const fromPool = s.gatePool || gs.poolForProvider(s.provider || DEFAULT_PROVIDER, s.model);
  let wrap = { ok: false, error: 'not attempted' };
  if (!isSessionBusy(key)) {
    wrap = await new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r || { error: 'wrap gave no verdict' }); } };
      try {
        wrapMothershipSession(key, (r) => { if (r && r.error) done({ error: r.error }); }, done);
      } catch (e) { done({ error: e.message }); }
      setTimeout(() => done({ error: 'wrap timed out after 10 minutes' }), 10 * 60 * 1000);
    });
  } else {
    wrap = { error: 'session busy — wrap could not run' };
  }
  const wrapOk = !!(wrap && wrap.ok && wrap.verdict && (wrap.verdict.state === 'saved' || wrap.verdict.state === 'empty'));
  const wrapNote = wrapOk ? `wrap ${wrap.verdict.state}` : `wrap not proven (${(wrap && wrap.error) || 'no verdict'})`;
  if (!wrapOk && transcriptLineCount(key) === 0) {
    appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `governed drop stopped: ${wrapNote} and no transcript history to carry — session stays on ${fromPool}`, provider: s.provider, ts: Date.now() });
    send({ type: 'notify', title: `✗ ${s.name}: governed drop stopped`, body: `${wrapNote}; no history to carry. Still on the current helm — nothing was silently retried.`, tag: `gate-${key}`, forcePush: true });
    return { action: 'stopped', fromPool, wrap: wrapNote };
  }
  if (!wrapOk) {
    send({ type: 'notify', title: `⚠ ${s.name}: wrap not proven — history carries`, body: `${wrapNote}. The gate drop proceeds on transcript history; the unproven wrap is on the record, not retried silently.`, tag: `gate-${key}`, forcePush: true });
  }
  const ruling = await gs.decision(key, { currentPool: fromPool, event: 'exhausted', errorBody: errorText || undefined });
  if (!ruling) {
    appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `governed drop: the gate did not answer — session stays on ${fromPool} (no fallback to the policy walk)`, provider: s.provider, ts: Date.now() });
    send({ type: 'notify', title: `✗ ${s.name}: gate unreachable — staying put`, body: `Pool cap reported but the counting gate did not rule. Still on ${fromPool}; the old failover walk is superseded for governed sessions and does not run.`, tag: `gate-${key}`, forcePush: true });
    return { action: 'gate-unreachable', fromPool, wrap: wrapNote };
  }
  if (ruling.action === 'drop' || ruling.action === 'pinned') {
    const toPool = ruling.pool;
    if (!governedApplyHelm(key, toPool, ruling.action === 'drop' ? 'gate-drop' : 'gate-pin')) {
      return { action: 'apply-failed', fromPool, toPool, wrap: wrapNote };
    }
    try { await gs.checkpoint(key); } catch {}
    appendTranscript(key, { role: 'handoff', from: fromPool, to: toPool, auto: true, reason: `gate ${ruling.action} · ${wrapNote}`, ts: Date.now() });
    send({ type: 'notify', title: `⬇ ${s.name}: gate ${ruling.action === 'drop' ? 'dropped' : 'pinned'} ${fromPool} → ${toPool}`, body: `Executed by the counting gate and logged in its chain. Context: ${wrapNote}.`, tag: `gate-${key}` });
    if (prompt) {
      scheduleStart(key, 450, 'failover', () => {
        try { startRun(key, prompt, { noWalkUp: true }); }
        catch (e) {
          clearSlotReserve(key);
          appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `governed re-run on ${toPool} failed: ${e.message}`, provider: s.provider, ts: Date.now() });
          send({ type: 'claude.event', key, ev: { kind: 'done', ok: false, error: `governed re-run failed: ${e.message}`, provider: s.provider } });
          drainQueue(key);
        }
      });
    }
    return { action: ruling.action, fromPool, toPool, wrap: wrapNote };
  }
  // stay / hard_stop / refused_whitelist: the gate ruled — obey and surface.
  appendTranscript(key, { role: 'assistant', text: '', ok: false, error: `governed drop: gate answered ${ruling.action} at ${fromPool} — session stays`, provider: s.provider, ts: Date.now() });
  send({ type: 'notify', title: `✗ ${s.name}: gate says ${ruling.action}`, body: `No pool move was executed. The session stays on ${fromPool}.`, tag: `gate-${key}`, forcePush: true });
  return { action: ruling.action || 'stay', fromPool, wrap: wrapNote };
}

function dispatch(msg) {
  switch (msg.type) {
    case 'pong': return;

    case 'client.hello': {
      // If the client already has this exact session-list version (a brief
      // reconnect, not real navigation), skip re-sending the list itself —
      // info/stats/busy still go fresh every time since those can change
      // without a version bump.
      const unchanged = msg.knownVersion != null && msg.knownVersion === sessionsVersion;
      return statsWithLoad((stats) => send({
        type: 'snapshot', clientId: msg.clientId,
        machine: cfg.machine, info: info(), stats,
        v: sessionsVersion,
        ...(unchanged ? { unchanged: true } : { sessions: sessionList() }),
        busy: sessionList().filter((s) => isSessionBusy(s.key)).map((s) => s.key),
      }));
    }

    /* ---- claude sessions ---- */
    case 'session.create': {
      const key = String(msg.key || '').toLowerCase();
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      if (RETIRED_DESK_KEYS.has(key)) return reply(msg, { error: 'this app desk is retired' });
      if (sessions[key]) return reply(msg, { error: 'key exists' });
      // Claude-sub switch: an explicit request for 'anthropic' while cut falls
      // back to the default helm, same as requesting an unknown provider id.
      const sharedStart=msg.useSharedDefaults===true&&typeof sharedGlobalPolicy!=='undefined'?sharedGlobalPolicy?.rungs.find(r=>claude.PROVIDERS[r.provider]&&claude.available(r.provider)):null;
      if(msg.useSharedDefaults===true&&!sharedStart)return reply(msg,{error:'No shared subscription default is ready; no session was created'});
      const helm = sharedStart?.provider || ((msg.provider && claude.PROVIDERS[msg.provider]
        && (msg.provider !== 'anthropic' || claude.available('anthropic')))
        ? msg.provider : DEFAULT_PROVIDER);
      sessions[key] = {
        key, name: String(msg.name || key).slice(0, 60),
        repo: normalizeRepo(msg.repo),
        // v1.9.0: new Claude sessions default to Sonnet (usage diet) unless the
        // caller picked a model. Existing sessions are untouched.
        // v1.9.28: only a model that belongs to this brain is stored — the
        // phone used to send its Claude default onto Grok/Codex cards.
        model: sharedStart?.model || ((msg.model && turnModel.fitsProvider(msg.model, helm))
          ? ((helm === 'anthropic' || helm === 'anthropiccredits') ? turnErrors.canonicalClaudeModel(msg.model) : msg.model)
          : ((helm === 'anthropic' || helm === 'anthropiccredits') ? CLAUDE_DEFAULT_MODEL : null)),
        sharedDefaults:!!sharedStart,
        // Default helm = Codex, then Grok, then Antigravity (flat-rate) —
        // see DEFAULT_PROVIDER above. Claude is still a one-tap pick, but new
        // work no longer starts on a possibly-walled Claude.
        provider: helm,
        // Home helm for walk-up. Starts equal to the create pick; auto-failover
        // never changes it; manual setprovider rewrites it.
        preferred: helm,
        // v1.9.28: an explicit brain on the New-session sheet is a hand pick.
        preferredManual: !sharedStart && !!(msg.provider && claude.PROVIDERS[msg.provider] && helm === msg.provider),
        fallback: (msg.fallback && claude.PROVIDERS[msg.fallback]) ? msg.fallback
          : (msg.fallback === null ? null : DEFAULT_FALLBACK), // inherit the default unless caller explicitly clears it

        claudeSessionId: null, created: Date.now(), lastUsed: Date.now(), archived: false,
      };
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() }); // broadcast to every device
      // Born governed (Nov 16, 2026 — Lenny's ruling: build sessions
      // go on the build ladder, new ones included): while the governed
      // layer is enabled, a new desk session enrols itself at create,
      // then the governed branch below opens it at the gate. Rollback
      // is unchanged — remove the key from governedKeys (or set
      // enabled:false) and it is back on the ungoverned path.
      gateSession().enrolKey(key);
      if (gateSession().isGoverned(key)) {
        // GOVERNED (D8): register with the counting gate at the create
        // pick (born-empty door). Fire-and-forget: a gate outage never
        // blocks creating the card; the open is retried by the first
        // governed verb / cap report, and the gate session row is the
        // only state the gate holds.
        const created = sessions[key];
        created.governed = true;
        saveSessions();
        gateSession().openSession(key, created.provider, created.model).then((opened) => {
          if (!opened) { console.error(`[gate-session] ${key}: gate open did not answer — session starts unregistered`); return; }
          const startPool = gateSession().poolForProvider(created.provider, created.model);
          created.gatePool = opened.pool;
          if (opened.pool !== startPool) {
            // Born-empty: the picked pool was already latched dry, so
            // the gate seated the session at the drop position.
            governedApplyHelm(key, opened.pool, 'gate-born-empty');
            send({ type: 'notify', title: `⬇ ${created.name}: start pool empty`, body: `The gate seated this session at ${opened.pool} — ${startPool} is latched dry. Logged in the gate chain.`, tag: `gate-${key}` });
          }
          saveSessions();
          send({ type: 'sessions', sessions: sessionList() });
        }).catch((e) => console.error(`[gate-session] ${key} open failed:`, e.message));
      }
      return reply(msg, { ok: true, session: sessions[key] });
    }
    case 'session.adopt': {
      // /beam — hand a native terminal Claude Code session to the hub so it
      // continues on the phone with full context (resumes the same session id)
      const key = String(msg.key || '').toLowerCase();
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      if (RETIRED_DESK_KEYS.has(key)) return reply(msg, { error: 'this app desk is retired' });
      const sid = String(msg.claudeSessionId || '');
      if (!/^[a-zA-Z0-9-]{8,64}$/.test(sid)) return reply(msg, { error: 'bad session id' });
      const existing = sessions[key];
      // D3: adopting onto an EXISTING key keeps its provider/preferred/
      // preferredManual/fallback/model/effort — a re-beam used to rebuild the
      // card from scratch and silently reset all of those to defaults.
      sessions[key] = adoptMerge.mergeAdopt(existing, {
        key, name: String(msg.name || key).slice(0, 60),
        repo: normalizeRepo(msg.repo),
        claudeSessionId: sid,
        created: existing?.created || Date.now(), lastUsed: Date.now(), archived: false,
      }, msg);
      saveSessions();
      appendTranscript(key, {
        role: 'assistant', ok: true, ts: Date.now(),
        text: `🛸 **Beamed aboard** from the terminal (\`${sessions[key].repo}\`). Full context carried over — earlier turns are in the History tab; just keep talking.`,
      });
      send({ type: 'sessions', sessions: sessionList() });
      send({ type: 'notify', title: `🛸 ${sessions[key].name} beamed aboard`, body: 'Terminal session handed off — open Mothership to continue.', tag: `beam-${key}`, forcePush: true });
      return reply(msg, { ok: true, session: sessions[key] });
    }
    case 'providers.list': {
      // dispatch() is not async (its one caller fire-and-forgets it inside a
      // try/catch that must keep catching every OTHER case) — so this case's
      // own await runs in an IIFE instead of making the whole function async.
      (async () => {
        try {
          await refreshOpenAIModels();
          const pol = providerPolicy.load();
          // New session offers only the vendors the shared ladder enables (pol.order), not every installed runner.
          const providers = claude.list().filter(p=>!pol.sharedRevision||(!p.metered&&!p.heavy&&(!Array.isArray(pol.order)||pol.order.length===0||pol.order.includes(p.id)))).map((p) => ({ ...p, defaultModel: pol.models[p.id] || p.defaultModel, defaultEffort: pol.efforts?.[p.id] || null, killed: !!pol.killed[p.id] }));
          reply(msg, { providers, policy: pol });
        } catch (e) {
          reply(msg, { error: e.message || String(e) });
        }
      })();
      return;
    }
    case 'providers.policy.set': {
      const cur = providerPolicy.load();
      if(cur.sharedRevision&&(msg.order||msg.models||msg.efforts||msg.extraUsage===true))return reply(msg,{error:'Vendor defaults now live in Agent stack → Shared LLM defaults. Per-session choices remain on the session.'});
      const next = {
        ...cur,
        extraUsage: msg.extraUsage != null ? !!msg.extraUsage : cur.extraUsage,
        killed: (msg.killed && typeof msg.killed === 'object') ? { ...cur.killed, ...msg.killed } : cur.killed,
        models: (msg.models && typeof msg.models === 'object') ? { ...cur.models, ...msg.models } : cur.models,
        efforts: (msg.efforts && typeof msg.efforts === 'object') ? { ...cur.efforts, ...msg.efforts } : { ...cur.efforts },
        order: Array.isArray(msg.order) && msg.order.length ? msg.order : cur.order,
      };
      for (const p of ['codex', 'openai']) {
        if (msg.models && Object.hasOwn(msg.models, p) && !Object.hasOwn(msg.efforts || {}, p)) next.efforts[p] = null;
        if (Object.hasOwn(msg.models || {}, p) || Object.hasOwn(msg.efforts || {}, p)) {
          try { openaiModels.selection(p, next.models[p], next.efforts[p], claude.PROVIDERS[p].cfg.defaultModel); }
          catch (e) { return reply(msg, { error: e.message }); }
        }
      }
      const saved = providerPolicy.save(next);
      return reply(msg, { ok: true, policy: saved });
    }
    case 'providers.kill': {
      const id = String(msg.provider || '');
      if (!claude.PROVIDERS[id]) return reply(msg, { error: 'unknown provider' });
      const cur = providerPolicy.load();
      cur.killed[id] = true;
      const saved = providerPolicy.save(cur);
      let target = String(msg.to || '') || providerPolicy.nextLive(id, saved);
      if (!target || target === id || !claude.PROVIDERS[target]) {
        target = providerPolicy.nextLive(id, saved);
      }
      if (target && providerPolicy.isKilled(target, saved)) target = providerPolicy.nextLive(id, saved);
      let moved = 0;
      const failed = [];
      if (target && claude.PROVIDERS[target]) {
        for (const key of Object.keys(sessions)) {
          const s = sessions[key];
          if (!s) continue;
          if ((s.provider || DEFAULT_PROVIDER) === id) {
            try { switchProvider(key, target); moved++; }
            catch (e) { failed.push({ key, error: e.message }); }
          }
          if (s.preferred === id) s.preferred = target;
          if (s.fallback === id) s.fallback = target;
        }
        saveSessions();
        send({ type: 'sessions', sessions: sessionList() });
      }
      return reply(msg, { ok: true, killed: id, to: target || null, moved, failed, policy: saved });
    }
    case 'providers.rehome': {
      const target = String(msg.to || '');
      if (!claude.PROVIDERS[target]) return reply(msg, { error: 'unknown provider' });
      if (providerPolicy.isKilled(target)) return reply(msg, { error: `${target} is killed` });
      if (!claude.available(target)) return reply(msg, { error: `${target} not available` });
      let moved = 0;
      const failed = [];
      for (const key of Object.keys(sessions)) {
        const s = sessions[key];
        if (!s) continue;
        if ((s.provider || DEFAULT_PROVIDER) === target) continue;
        try { switchProvider(key, target); moved++; }
        catch (e) { failed.push({ key, error: e.message }); }
      }
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true, to: target, moved, failed });
    }
    case 'providers.unkill': {
      const id = String(msg.provider || '');
      if (!claude.PROVIDERS[id]) return reply(msg, { error: 'unknown provider' });
      const cur = providerPolicy.load();
      cur.killed[id] = false;
      const saved = providerPolicy.save(cur);
      return reply(msg, { ok: true, unkilled: id, policy: saved });
    }
    // Claude-SUBSCRIPTION cut switch (Settings → 🔌 Claude subscription).
    // {} reads current state; {set:true|false} flips it. Scoped to the
    // anthropic CLI lane only — see bridge/lib/claude-sub-switch.js.
    case 'claude.subswitch': {
      if (msg.set != null) claude.subSwitch.set(!!msg.set);
      return reply(msg, { ok: true, ...claude.subSwitch.state() });
    }
    case 'usage.stats':
      return reply(msg, usageStats(Math.min(90, Math.max(1, Number(msg.days) || 30))));
    case 'recall.search': {
      if (!sessions[msg.key]) return reply(msg, { error: 'unknown session' });
      return reply(msg, recallSearch(String(msg.key), String(msg.query || ''), {
        any: !!msg.any,
        part: Number(msg.part) > 0 ? Number(msg.part) : null,
        limit: Math.min(20, Math.max(1, Number(msg.limit) || 8)),
        context: Math.min(2, Math.max(0, msg.context != null ? Number(msg.context) : 1)),
      }));
    }
    // Cross-session search — same exact matching as recall.search, run across
    // every session on the machine (active + archived) so "which of my 34
    // chats discussed Turnstile" doesn't require opening each one.
    case 'recall.searchAll': {
      const query = String(msg.query || '').trim();
      if (!query) return reply(msg, { error: 'empty query' });
      const any = !!msg.any;
      const perSessionCap = 5; // one huge chat shouldn't crowd out everything else
      const globalLimit = Math.min(60, Math.max(1, Number(msg.limit) || 30));
      const keys = Object.keys(sessions);
      const results = [];
      let sessionsWithHits = 0;
      for (const key of keys) {
        const r = recallSearch(key, query, { any, limit: perSessionCap, context: 0 });
        if (r.matches && r.matches.length) {
          sessionsWithHits++;
          const s = sessions[key];
          for (const m of r.matches) {
            results.push({ key, name: (s && s.name) || key, archived: !!(s && s.archived), ...m });
          }
        }
      }
      results.sort((a, b) => b.score - a.score || (b.ts || 0) - (a.ts || 0));
      return reply(msg, {
        query,
        sessionsSearched: keys.length,
        sessionsWithHits,
        totalMatches: results.length,
        matches: results.slice(0, globalLimit),
      });
    }
    case 'template.list':
      return reply(msg, { templates });
    case 'template.save': {
      // NOTE: msg.id is the RPC envelope's own correlation id (every dispatched
      // message has one, used to match request/reply) — NOT this template's
      // id. The edit-target field is msg.templateId to avoid that collision.
      const name = String(msg.name || '').trim().slice(0, 60);
      if (!name) return reply(msg, { error: 'name required' });
      const editId = msg.templateId ? String(msg.templateId) : null;
      const tpl = {
        id: editId || `tpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        name,
        provider: msg.provider || null,
        model: msg.model || null,
        repo: msg.repo || null,
        prompt: String(msg.prompt || '').slice(0, 8000),
        created: editId ? (templates.find((t) => t.id === editId)?.created || Date.now()) : Date.now(),
      };
      const i = templates.findIndex((t) => t.id === tpl.id);
      if (i >= 0) templates[i] = tpl; else templates.push(tpl);
      saveTemplates();
      return reply(msg, { ok: true, template: tpl, templates });
    }
    case 'template.delete': {
      // templateId, not id — see the note on template.save: msg.id is the RPC
      // envelope's own correlation field. A payload field literally named
      // `id` silently hijacks it client-side too (req() spreads payload
      // AFTER the auto-generated id, so payload.id overwrites it and the
      // reply can never be matched back to its pending promise — a 25s
      // timeout with no visible error, not a clean failure).
      templates = templates.filter((t) => t.id !== msg.templateId);
      saveTemplates();
      return reply(msg, { ok: true, templates });
    }
    case 'digest.get': {
      let d = readDigestFile();
      const pastHour = new Date().getHours() >= digestHour();
      if (!d) startDigestBuild({ force: true, notify: false });
      else if (pastHour && !isTodayDigest(d)) startDigestBuild({ force: true, notify: false });
      else if (pastHour && summariesIncomplete(d)) startDigestBuild({ force: false, notify: false });
      d = readDigestFile();
      if (!d) return reply(msg, { building: true, pending: true, projects: [] });
      return reply(msg, digestPublic(d));
    }
    case 'digest.audio': {
      // One mp3 per project brief, cached on disk (see synthBriefAudio).
      const d = readDigestFile();
      const p = d?.projects?.find((x) => x.name === msg.name);
      if (!p) return reply(msg, { error: 'unknown project' });
      const text = briefTextFor(p);
      if (!text) return reply(msg, { error: 'no brief text yet' });
      const voice = /^[a-z][a-z0-9_]{0,39}$/i.test(String(msg.voice || '')) ? String(msg.voice) : BRIEF_DEFAULT_VOICE;
      synthBriefAudio(p.name, voice, text).then(({ file, cached }) => {
        const buf = fs.readFileSync(file);
        // A voice swapped on the stage is synthesized here once; hand it to the
        // hub too, so the installed Brief app and every other phone get it from
        // the edge instead of waiting on Workstation again.
        if (!cached) digestCore.putAudio(cfg.hubUrl, cfg.token, p.name, voice, buf, briefAudioKey(p)).catch(() => {});
        reply(msg, { ok: true, name: p.name, voice, text, cached, mime: 'audio/mpeg', audioBase64: buf.toString('base64'), bytes: buf.length });
      }).catch((e) => reply(msg, { error: String(e.message || e).slice(0, 200), text, voice }));
      return;
    }
    // The Morning Brief stage's ⚙ writes here. It is a real switch on the
    // prompt, not a stored preference nobody reads: the very next re-brief of
    // any card uses the rule it sets. `rebuild:true` re-briefs everything now
    // so the change is audible immediately instead of at the next 3am build.
    case 'digest.prefs': {
      if (msg.set && typeof msg.set === 'object') {
        // Merge only what was sent: the stage's voice sync must never flip the
        // depth switch (it used to coerce a missing key to false).
        const next = {};
        if ('depthWhereItMoved' in msg.set) next.depthWhereItMoved = !!msg.set.depthWhereItMoved;
        if (msg.set.voices && typeof msg.set.voices === 'object') next.voices = { ...readBriefPrefs().voices, ...msg.set.voices };
        if ('boards' in msg.set) next.boards = !!msg.set.boards;
        const saved = writeBriefPrefs(next);
        if (msg.rebuild) startDigestBuild({ force: true, notify: false });
        return reply(msg, { ok: true, prefs: saved, rebuilding: !!msg.rebuild });
      }
      return reply(msg, { ok: true, prefs: readBriefPrefs() });
    }
    case 'digest.rebuild': {
      const already = !!digestBuild;
      startDigestBuild({ force: !already, notify: false });
      const waitSkeleton = async () => {
        for (let i = 0; i < 40; i++) {
          const d = readDigestFile();
          if (d) return reply(msg, digestPublic(d));
          await new Promise((r) => setTimeout(r, 250));
        }
        return reply(msg, { error: 'build starting', building: true });
      };
      waitSkeleton().catch((e) => reply(msg, { error: e.message }));
      return;
    }
    case 'bridge.update': return bridgeUpdate(msg);
    case 'session.setprovider': {
      // Switch the LLM at the helm mid-session (the "simple click"). Context is
      // carried across via the Mothership transcript — see switchProvider().
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      const p = String(msg.provider || '');
      if (!claude.PROVIDERS[p]) return reply(msg, { error: 'unknown provider' });
      if (providerPolicy.isKilled(p)) return reply(msg, { error: `${p} is killed — unkill it in Settings first` });
      // Same non-async-dispatch constraint as providers.list above.
      (async () => {
        try {
          await refreshOpenAIModels();
          validateOpenAISelection(p, msg.model, msg.effort);
          if ((s.provider || DEFAULT_PROVIDER) !== p) switchProvider(msg.key, p);
          if (msg.model !== undefined) {
            let m = msg.model || null;
            if (m && (p === 'anthropic' || p === 'anthropiccredits')) m = turnErrors.canonicalClaudeModel(m);
            // v1.9.28: a model from another brain's menu is dropped, not stored.
            if (m && !turnModel.fitsProvider(m, p)) { console.log(`[helm] ${msg.key}: ignored model ${JSON.stringify(m)} for ${p}`); m = null; }
            s.model = m;
          }
          s.effort = msg.effort || null;
          s.preferred = p;
          s.sharedDefaults = false;
          s.preferredManual = true; // v1.9.28: a finger on the picker = a home that stays
          saveSessions(); send({ type: 'sessions', sessions: sessionList() });
          reply(msg, { ok: true, provider: p, model: s.model, effort: s.effort });
        } catch (e) {
          reply(msg, { error: e.message });
        }
      })();
      return;
    }
    case 'session.setfallback': {
      // Opt-in: which provider auto-takes-the-helm if the helm hits a usage wall.
      // Money-guard: never arm Claude/metered as silent failover (manual helm only).
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      const f = msg.fallback || null;
      if (f && !claude.PROVIDERS[f]) return reply(msg, { error: 'unknown provider' });
      if (f && isAutoForbidden(f)) {
        return reply(msg, { error: 'fallback must be free/flat (GPT, XAI, Anti-Gravity, OpenCode) — Claude is manual helm only' });
      }
      s.fallback = f;
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true, fallback: f });
    }
    // D8: drops a departing helm's STASHED native session id (the cheap-
    // resume cache switchProvider fills in s.nativeIds[from]) without
    // touching the card's current claudeSessionId or provider. Exists for
    // tools/unstuck-session.mjs's bounce: a same-turn A→B→A helm bounce
    // stashes A's poisoned id on the way out and, without this, resumes that
    // EXACT id on the way back — see bridge/lib/bounce.js.
    case 'session.clearnativeid': {
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      const p = String(msg.provider || '');
      if (s.nativeIds && typeof s.nativeIds === 'object') delete s.nativeIds[p];
      saveSessions();
      return reply(msg, { ok: true });
    }
    case 'session.list': return reply(msg, { sessions: msg.archived ? archivedList() : sessionList() });
    case 'agent.reporting':
      return agentReporting.collect({sessions:sessionList().map(s=>({...s,busy:isSessionBusy(s.key)})),meters:claude.usageCheck.snapshot(),rolloverPct:ROLLOVER_PCT}).then(r=>reply(msg,r)).catch(()=>reply(msg,{ok:false,error:'Metadata reporting unavailable'}));
    // Dot map — crosses the session registry against a real process sweep so an
    // orphan (running, unregistered) and a lie (registered busy, nothing running)
    // both become visible. Read-only: it never kills anything.
    // `dispatch` is sync — the sweep is async, so reply from the chain (same
    // shape as bridge.update above). The returned promise is deliberately
    // unawaited; every path calls reply() exactly once.
    /* CARL's own turn, run on THIS machine's subscription.
       Deliberately STATELESS: a unique key per ask, no `sessions` entry, no
       resume id. CARL already keeps conversation memory on the platform side
       (carl_threads/carl_messages) and sends its own history in the prompt, so
       a Mothership session here would add nothing except a record to leak —
       and the whole point of the dot map was that nothing is left behind.
       The caller (carl-worker) composes charter + history + context; this end
       just runs it and answers once. */
    case 'carl.ask': {
      const prompt = String(msg.prompt || '');
      if (!prompt) return reply(msg, { error: 'prompt required' });
      // D7: refuse above the cap instead of spawning an unbounded claude.exe
      // — same busy/409 shape the AgentHub agent lane already uses.
      if (askCap.askCapExceeded(carlInFlight.size, CARL_ASK_CAP)) {
        return reply(msg, { ok: false, status: 'busy' });
      }
      const key = `carl:${msg.id || Date.now().toString(36)}`;
      carlInFlight.add(key);
      let text = '';
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        carlInFlight.delete(key);
        try { claude.stop(key); } catch {}
        reply(msg, payload);
      };
      // A hard ceiling matters more here than anywhere else in the bridge: the
      // caller is an HTTP request with its own deadline, and a run that never
      // returns would strand it AND leave a child behind.
      const timer = setTimeout(
        () => done({ error: 'bridge timeout', partial: text.slice(0, 4000) }),
        Math.min(Math.max(Number(msg.timeoutMs) || 120_000, 15_000), 240_000),
      );
      try {
        claude.run({
          key,
          prompt,
          // D9: never a caller-supplied cwd — carl.ask always runs from the
          // fixed 'carl' lane folder (bridge/lib/paths.js), same containment
          // rule the AgentHub agent lane already applied.
          cwd: laneCwd('carl'),
          model: msg.model || undefined,
          // v1.9.21 (Agent Hub agents): a per-run effort level and a persona
          // appended to the system prompt. Both optional; the runner validates.
          effort: msg.effort || undefined,
          system: msg.system || undefined,
          provider: msg.provider || DEFAULT_PROVIDER,
          onEvent: (ev) => {
            if (!ev) return;
            if (ev.kind === 'delta' && ev.text) text += ev.text;
            else if (ev.kind === 'done') {
              done(ev.ok === false && !text
                ? { error: ev.error || 'run failed' }
                : { text: (ev.text || text || '').trim(), provider: msg.provider || DEFAULT_PROVIDER });
            } else if (ev.kind === 'error' && !text) {
              done({ error: ev.error || 'run error' });
            }
          },
        });
      } catch (e) { done({ error: String((e && e.message) || e) }); }
      return;
    }

    /* ---- Fieldagent's tab (lib/fieldagent.js): Lenny's side of the door. A message typed
       in the tab is source 'lenny' (saved to Fieldagent's memory by code, as the
       Telegram listener does); CARL's arrive through card_send as 'carl'. No
       reply below carries id/type/clientId. ---- */
    /* ---- Fieldagent's Quality Docs page (lib/quality.js) ---- */
    case 'ladders.api': {
      // Ladder Control (see the door note above dispatch). The reply is
      // the gate's own {status, text} passthrough, or {error}.
      try {
        return void ladderDoor().handle(msg).then((r) => reply(msg, r)).catch((e) => reply(msg, { error: e.message }));
      } catch (e) {
        return reply(msg, { error: `ladder door did not load: ${e.message}` });
      }
    }

    /* ---- AgentHub agent sessions (slice 0b): START-THEN-POLL --------------
       carl.ask is single-shot and stateless. This lane is the opposite: ONE
       held Claude Code session per agent key, resumed on every turn, and the
       HTTP request does NOT stay open for the run. We ack in milliseconds with
       a runId, then push `agent.session.done` when the turn finishes; the hub's
       DO parks that and the caller polls for it.

       Everything here is additive — carl.ask above is untouched. */
    case 'agent.session.ask': {
      const key = String(msg.key || '');
      if (!AGENT_KEY_RE.test(key)) return reply(msg, { ok: false, error: 'key not allowed' });
      const prompt = String(msg.prompt || '');
      if (!prompt) return reply(msg, { ok: false, error: 'prompt required' });
      // One run per key at a time. `claude.isBusy`/`isStopping` catch a process
      // that outlived its bookkeeping (a kill mid-turn), so we never spawn into
      // the runner's own 'session busy' throw.
      if (agentInFlight.has(key) || claude.isBusy(key) || claude.isStopping(key)) {
        return reply(msg, { ok: false, status: 'busy' });
      }
      // cwd is FORCED from the key. Never caller-supplied — a persistent agent
      // with a caller-chosen working directory is a shell on the machine.
      const cwd = agentCwd(key);
      try { fs.mkdirSync(cwd, { recursive: true }); }
      catch (e) { return reply(msg, { ok: false, error: `cwd unavailable: ${e.message}` }); }

      const rec = agentRec(key);
      rec.cwd = cwd;
      const resume = rec.claudeSessionId || null;
      const model = msg.model || undefined; // same default as carl.ask: the CLI's own
      const runId = `ag${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
      const startedAt = Date.now();
      // Long by design — this lane exists because an agent turn can take many
      // minutes. Clamped so a caller can neither cut it below a cold start nor
      // strand a child process forever.
      const budget = Math.min(Math.max(Number(msg.timeoutMs) || 600_000, 15_000), 3_600_000);

      let text = '';
      let sessionId = resume;
      let settled = false;
      const finish = (status, extra = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Never leave a process running behind a done/partial/error — exactly
        // what carl.ask does, and for the same reason.
        try { claude.stop(key); } catch {}
        const live = agentInFlight.get(key);
        const resetDuring = !!(live && live.resetDuring);
        agentInFlight.delete(key);
        const finishedAt = Date.now();
        if (extra.sessionId) sessionId = extra.sessionId;
        const body = typeof extra.text === 'string' ? extra.text : text;
        agentSerial(key, () => {
          const r = agentRec(key);
          r.cwd = cwd;
          r.lastUsed = finishedAt;
          r.runs = (r.runs || 0) + 1;
          // A reset that landed mid-run wins: do not resurrect the id it cleared.
          if (resetDuring) r.claudeSessionId = null;
          // A stale --resume id can never be reused; drop it so the next ask
          // starts a fresh session instead of failing forever.
          else if (extra.error && isResumeError(extra.error)) r.claudeSessionId = null;
          else if (sessionId) r.claudeSessionId = sessionId;
          saveAgentSessions();
        });
        send({
          type: 'agent.session.done',
          runId,
          key,
          status,
          text: body || '',
          sessionId: resetDuring ? null : (sessionId || null),
          provider: extra.provider || (msg.provider || (msg.lane === 'grok' ? 'grok' : msg.lane === 'agy' ? 'antigravity' : 'anthropic')),
          model: model || null,
          took_ms: finishedAt - startedAt,
          started_at: startedAt,
          finished_at: finishedAt,
          ...(extra.error ? { error: String(extra.error) } : {}),
        });
      };
      const timer = setTimeout(() => finish('partial', {}), budget);

      agentInFlight.set(key, { runId, startedAt, resetDuring: false });
      // Ack FIRST — the caller's HTTP request must not wait on the run.
      reply(msg, { ok: true, runId, sessionId: resume });

      const isImage = msg.mode === 'image' || msg.key === 'agents:parrot' || (msg.lane && (msg.lane === 'agy' || msg.lane === 'grok')) || /node\s+["'].*?(?:agy|grok)-image\.mjs["']/i.test(prompt);

      if (isImage && (msg.mode === 'image' || /node\s+["'].*?(?:agy|grok)-image\.mjs["']/i.test(prompt) || msg.aspect)) {
        // Direct flat-rate image generation without LLM hands
        const lane = msg.lane || (msg.provider === 'grok' || /grok-image/i.test(prompt) ? 'grok' : 'agy');
        const aspect = msg.aspect || '16:9';
        const AGY_IMAGE = path.join(__dirname, '..', 'tools', 'agy-image.mjs');
        const GROK_IMAGE = path.join(__dirname, '..', 'tools', 'grok-image.mjs');
        const tool = lane === 'grok' ? GROK_IMAGE : AGY_IMAGE;

        let cleanPrompt = prompt;
        const m = prompt.match(/--prompt\s+"([^"]+)"/);
        if (m) cleanPrompt = m[1];
        else {
          const m2 = prompt.match(/--prompt\s+'([^']+)'/);
          if (m2) cleanPrompt = m2[1];
        }

        const { spawn: spawnProc } = require('child_process');
        const child = spawnProc(process.execPath, [tool, '--prompt', cleanPrompt, '--aspect', aspect, '--publish'], {
          cwd,
          windowsHide: true,
          shell: false,
        });

        let out = '';
        let errOut = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { errOut += d.toString('utf8'); });

        child.on('close', (code) => {
          if (code === 0 && out.trim()) {
            const lines = out.trim().split(/\r?\n/);
            const url = lines.find((l) => /^https:\/\//.test(l.trim())) || lines[lines.length - 1].trim();
            finish('done', { text: url, provider: lane === 'grok' ? 'grok' : 'antigravity' });
          } else {
            finish('error', { error: `image gen failed (${code}): ${(errOut || out).slice(-300)}`, provider: lane === 'grok' ? 'grok' : 'antigravity' });
          }
        });

        child.on('error', (err) => {
          finish('error', { error: `image gen spawn failed: ${err.message}`, provider: lane === 'grok' ? 'grok' : 'antigravity' });
        });
        return;
      }

      const provider = msg.provider || (msg.lane === 'grok' ? 'grok' : msg.lane === 'agy' ? 'antigravity' : 'anthropic');

      try {
        claude.run({
          key,
          prompt,
          cwd,
          model,
          resumeSessionId: resume || undefined,
          effort: msg.effort || undefined,
          system: msg.system || undefined,
          provider,
          onEvent: (ev) => {
            if (!ev) return;
            if (ev.kind === 'init' && ev.sessionId) sessionId = ev.sessionId;
            else if (ev.kind === 'delta' && ev.text) text += ev.text;
            else if (ev.kind === 'done') {
              if (ev.sessionId) sessionId = ev.sessionId;
              const body = (ev.text || text || '').trim();
              if (ev.ok === false && !body) finish('error', { error: ev.error || 'run failed', sessionId: ev.sessionId, text: '', provider });
              else finish('done', { text: body, sessionId: ev.sessionId, provider });
            } else if (ev.kind === 'error' && !text) {
              finish('error', { error: ev.error || 'run error', provider });
            }
          },
        });
      } catch (e) {
        finish('error', { error: String((e && e.message) || e), provider });
      }
      return;
    }
    case 'agent.session.info': {
      const key = String(msg.key || '');
      if (!AGENT_KEY_RE.test(key)) return reply(msg, { ok: false, error: 'key not allowed' });
      const rec = agentSessions[key] || null;
      return reply(msg, {
        ok: true,
        key,
        session_id: (rec && rec.claudeSessionId) || null,
        cwd: (rec && rec.cwd) || agentCwd(key),
        busy: agentInFlight.has(key) || claude.isBusy(key),
        last_used: (rec && rec.lastUsed) || null,
        runs: (rec && rec.runs) || 0,
      });
    }
    /* THE COMPACTION VALVE. Nothing on this lane rolls a session over, so the
       held context only grows. Forgetting the `--resume` id is how the caller
       starts clean — the next ask spawns a brand new Claude session in the same
       folder. A reset landing mid-run is honoured: the in-flight finish is
       flagged so it cannot write the old id straight back. */
    case 'agent.session.reset': {
      const key = String(msg.key || '');
      if (!AGENT_KEY_RE.test(key)) return reply(msg, { ok: false, error: 'key not allowed' });
      const rec = agentSessions[key] || null;
      const previous = (rec && rec.claudeSessionId) || null;
      if (rec) { rec.claudeSessionId = null; rec.resetAt = Date.now(); saveAgentSessions(); }
      const live = agentInFlight.get(key);
      if (live) live.resetDuring = true;
      return reply(msg, { ok: true, previous_session_id: previous });
    }
    case 'dotmap.scan': {
      dotmap.build({
        sessions,
        tracked: claude.livePids(),
        isBusy: (k) => claude.isBusy(k),
        machine: cfg.machine || '',
      })
        .then((map) => reply(msg, map))
        .catch((e) => reply(msg, { error: String((e && e.message) || e) }));
      return;
    }
    case 'session.rename': {
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      s.name = String(msg.name || s.name).slice(0, 60);
      if (msg.repo !== undefined) s.repo = normalizeRepo(msg.repo);
      if (msg.model !== undefined) {
        let m = msg.model || null;
        if (m && (s.provider || DEFAULT_PROVIDER) === 'anthropic') m = turnErrors.canonicalClaudeModel(m);
        s.model = m;
      }
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true });
    }
    case 'session.archive':
      return reply(msg, archiveSession(msg.key));

    // Save every idle chat into the vault, then archive ONLY the ones whose
    // save was proven by files on disk. Busy chats are never touched —
    // including whichever one is asking for the sweep. Archive, never delete:
    // an archived card comes back, a deleted one does not.
    //
    // Checked here as well as in the browser. This is the one call that puts
    // several of Lenny's chats away at once, and a confirmation that lives only
    // in the UI is not a confirmation.
    case 'sessions.sweep': {
      const archive = msg.archive !== false;
      // A hand-picked selection (the multi-select Wrap button) rides the same
      // queue and the same verification. Saving without archiving changes
      // nothing you can lose, so only the archiving form is gated.
      const keys = Array.isArray(msg.keys)
        ? msg.keys.map(String).filter((k) => SAFE_KEY.test(k)).slice(0, 200)
        : null;
      if (archive && String(msg.confirm || '').trim().toUpperCase() !== MS_SWEEP_PHRASE) {
        return reply(msg, { error: `type ${MS_SWEEP_PHRASE} to archive chats` });
      }
      return msSweep.startSweep({ archive, keys }, (r) => reply(msg, r));
    }
    case 'sessions.sweep.status':
      return reply(msg, msSweep.sweepStatus());
    case 'session.unarchive': {
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      s.archived = false;
      s.lastUsed = Date.now();
      // Money-guard: if this card still preferred Claude (pre-v188b archive),
      // rehome before it can walk-up or send on usage credits. A home the
      // owner picked by hand (preferredManual, v1.9.28) is left alone.
      if (s.preferred && isAutoForbidden(s.preferred) && !s.preferredManual) {
        s.preferred = pickFreeHelm(PREFERRED_PROVIDER) || PREFERRED_PROVIDER;
        s._preferredWallAt = null;
      }
      if (s.fallback && isAutoForbidden(s.fallback)) {
        s.fallback = (DEFAULT_FALLBACK && !isAutoForbidden(DEFAULT_FALLBACK)) ? DEFAULT_FALLBACK
          : (FAILOVER_ORDER.find((p) => claude.available(p) && !isAutoForbidden(p)) || null);
      }
      saveSessions();
      try { maybeLeaveBillable(msg.key); } catch {}
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true });
    }
    case 'session.gatecap': {
      // D8 proof/ops verb: assert a pool exhaustion for an IDLE governed
      // session and run the exact governed drop flow (wrap -> gate
      // decision -> helm follows). The gate side is the real decision
      // door: it classifies, latches and orders the drop in its chain.
      const key = String(msg.key || '');
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      if (!sessions[key]) return reply(msg, { error: 'unknown session' });
      if (!gateSession().isGoverned(key)) return reply(msg, { error: 'session is not governed' });
      if (isSessionBusy(key)) return reply(msg, { error: 'session is busy' });
      governedCapDrop(key, { errorText: typeof msg.errorText === 'string' ? msg.errorText : '' })
        .then((r) => reply(msg, { ok: true, ...r }))
        .catch((e) => reply(msg, { error: e.message }));
      return;
    }
    case 'session.gatecheckpoint': {
      const key = String(msg.key || '');
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      if (!gateSession().isGoverned(key)) return reply(msg, { error: 'session is not governed' });
      gateSession().checkpoint(key)
        .then((r) => reply(msg, r ? { ok: true, ...r } : { error: 'gate did not answer' }))
        .catch((e) => reply(msg, { error: e.message }));
      return;
    }
    case 'session.gateapply': {
      // Seat the card's helm where the GATE says the session is —
      // how a switch/pin executed through the control doors (D9) lands
      // on the card. The gate position wins; the card never guesses.
      const key = String(msg.key || '');
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      const s = sessions[key];
      if (!s) return reply(msg, { error: 'unknown session' });
      if (!gateSession().isGoverned(key)) return reply(msg, { error: 'session is not governed' });
      if (isSessionBusy(key)) return reply(msg, { error: 'session is busy' });
      gateSession().sessionPosition(key).then((pos) => {
        if (!pos) return reply(msg, { error: 'gate has no position for this session' });
        const pool = pos.pin_pool || pos.current_pool;
        const applied = governedApplyHelm(key, pool, pos.pin_pool ? 'gate-pin' : 'gate-position');
        return reply(msg, applied ? { ok: true, pool, pinned: pos.pin_pool || null } : { error: `no bridge helm for pool ${pool}` });
      }).catch((e) => reply(msg, { error: e.message }));
      return;
    }
    case 'session.gateinfo': {
      const key = String(msg.key || '');
      const s = sessions[key];
      if (!s) return reply(msg, { error: 'unknown session' });
      return reply(msg, {
        ok: true, governed: gateSession().isGoverned(key),
        gatePool: s.gatePool || null, provider: s.provider || null, model: s.model || null,
      });
    }
    case 'session.wrap': {
      const key = String(msg.key || '');
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      wrapMothershipSession(key, (r) => reply(msg, r));
      return;
    }
    case 'session.delete': {
      // removes the card + the Mothership transcript file. The native Claude
      // Code conversation (~/.claude/projects) is untouched — still resumable
      // from the terminal and visible in the History tab.
      const key = String(msg.key || '');
      const s = SAFE_KEY.test(key) ? sessions[key] : null;
      if (!s) return reply(msg, { error: 'unknown session' });
      durableQueue.clear(key, { includeActive: true });
      cancelPendingStart(key);
      clearSlotReserve(key);
      claude.stop(key);
      delete sessions[key];
      try { fs.unlinkSync(path.join(TRANSCRIPTS, `${key}.jsonl`)); } catch {}
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true });
    }
    case 'session.transcript': {
      const sid = sessions[msg.key]?.claudeSessionId;
      let carlSent = [];
      try {
        const ledger = opTell && opTell.instance();
        if (sid && ledger) carlSent = require('./lib/operator/sent-preview').sentTo(ledger.read({ limit: 1000 }).rows, sid);
      } catch { /* the transcript still answers if the optional ledger is unavailable */ }
      return reply(msg, { transcript: readTranscript(msg.key), carlSent, busy: isSessionBusy(msg.key) });
    }

    case 'claude.send': return runPromptWithPolicy(msg);
    case 'session.unstuck': {
      // Phone "Session stuck" — stop + kill orphans + drop poisoned resume + recovery.
      // sessionKey or key; recover defaults true (false = stop/clear only).
      const key = String(msg.sessionKey || msg.key || '');
      if (!SAFE_KEY.test(key)) return reply(msg, { error: 'bad key' });
      if (!sessions[key]) return reply(msg, { error: 'unknown session' });
      const recover = msg.recover !== false && msg.recover !== 0;
      // H2: manualUnstuck awaits the async orphan scan — reply when it lands.
      manualUnstuck(key, { recover })
        .then((result) => reply(msg, result))
        .catch((e) => {
          console.error('[unstuck] failed', key, e && e.message);
          reply(msg, { error: (e && e.message) || 'unstuck failed' });
        });
      return; // async reply
    }
    case 'claude.stop': {
      const stopKey = msg.sessionKey;
      const ss = sessions[stopKey];
      // Arm BEFORE kill so the runner's close `done` is swallowed (see startRun).
      if (ss) ss._userStopped = true;
      durableQueue.clear(stopKey, { includeActive: true }); // stop means stop — pending queue dies too
      cancelPendingStart(stopKey); // kill scheduled failover/drain/resume
      clearSlotReserve(stopKey);
      clearHangWatch(stopKey);
      try { clearBackgroundFollowUp(stopKey); } catch {}
      emitQueue(stopKey);
      const stopped = claude.stop(stopKey);
      // Also kill any in-flight second-brain opinion (sibling key).
      try { claude.stop(`${stopKey}__opinion`); } catch {}
      // Clear ghost active-run markers so the card doesn't look mid-run forever.
      // Also kill LOOP auto-continue until the user sends a real message again.
      if (ss) {
        ss._activePrompt = null;
        ss._activeProvider = null;
        ss._activeRunId = null;
        ss._hangRetried = false;
        ss._hangEscalated = false;
        ss._hangKill = false;
        ss._loopStopped = true;
        ss._loopAfterBg = false;
        ss._loopContinues = 0;
        saveSessions();
        ss._userStopped = true; // in-memory only — don't persist across bounce
      }
      send({ type: 'claude.event', key: stopKey, ev: { kind: 'stopped' } });
      emitActivity(stopKey, { kind: 'stop', label: 'stopped' });
      return reply(msg, { ok: stopped });
    }
    case 'session.setsecondbrain': {
      // Dual-helm opinion-only: false/null = off; 'auto' or true = pick alternate;
      // provider id = force that second brain (must be available, ≠ helm).
      // Optional msg.model = preferred model for forced provider (not used for auto/off).
      const s = sessions[msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      let v = msg.secondBrain;
      if (v === false || v === null || v === '' || v === 'off') v = false;
      else if (v === true || v === 'auto' || v === 1) v = 'auto';
      else {
        v = String(v || '');
        if (!claude.PROVIDERS[v]) return reply(msg, { error: 'unknown provider' });
      }
      s.secondBrain = v;
      if (v && v !== 'auto' && msg.model !== undefined) {
        s.secondBrainModel = msg.model ? String(msg.model).slice(0, 80) : null;
      } else if (!v || v === 'auto') {
        s.secondBrainModel = null;
      }
      saveSessions();
      send({ type: 'sessions', sessions: sessionList() });
      return reply(msg, { ok: true, secondBrain: v, secondBrainModel: s.secondBrainModel || null });
    }
    case 'activity.list': {
      const key = msg.sessionKey || msg.key;
      return reply(msg, { items: activityFeed.list(key, msg.limit || 40) });
    }
    case 'prompts.list':
      return reply(msg, { prompts: promptsCache });
    case 'prompts.save': {
      promptsCache = modePrompts.save(DATA, msg.prompts);
      return reply(msg, { ok: true, prompts: promptsCache });
    }
    case 'prompts.reset': {
      promptsCache = modePrompts.save(DATA, modePrompts.defaults());
      return reply(msg, { ok: true, prompts: promptsCache });
    }
    case 'prompts.assist': {
      // LLM rewrite of a mode prompt body — one-shot on a free provider.
      // Does not touch session helm or transcript.
      const name = String(msg.name || 'Mode').slice(0, 48);
      const text = String(msg.text || '').slice(0, 8000);
      const instruction = String(msg.instruction || 'Tighten and improve this system prompt.').slice(0, 500);
      if (!text.trim()) return reply(msg, { error: 'empty prompt' });
      const assistKey = `__prompt_assist_${Date.now().toString(36)}`;
      // Money-guard: assist is free-chain only (never Claude / metered).
      const order = ['codex', 'grok', 'antigravity', 'opencode'];
      const brain = order.find((p) => !isAutoForbidden(p) && claude.available(p)) || null;
      if (!brain) return reply(msg, { error: 'no LLM available for assist' });
      const ask =
        `[MODE PROMPT EDITOR — rewrite only. Output ONLY the improved system prompt text, no markdown fences, no commentary.]\n`
        + `Mode name: ${name}\n`
        + `Editor instruction: ${instruction}\n\n`
        + `Current prompt:\n${text}`;
      let answered = false;
      const finish = (payload) => {
        if (answered) return;
        answered = true;
        try { claude.stop(assistKey); } catch {}
        reply(msg, payload);
      };
      const timer = setTimeout(() => finish({ error: 'assist timeout' }), 90_000);
      try {
        claude.run({
          key: assistKey,
          provider: brain,
          prompt: ask,
          onEvent: (ev) => {
            if (ev.kind !== 'done') return;
            clearTimeout(timer);
            if (!ev.ok) return finish({ error: ev.error || 'assist failed', provider: brain });
            const out = String(ev.text || '').trim().slice(0, 8000);
            finish({ ok: true, text: out, provider: brain });
          },
        });
      } catch (e) {
        clearTimeout(timer);
        finish({ error: e.message });
      }
      return; // async reply
    }
    /* ---- change-review inspect: short patch peek ---- */
    case 'repo.diff': {
      const s = sessions[msg.sessionKey || msg.key];
      if (!s) return reply(msg, { error: 'unknown session' });
      const file = String(msg.file || msg.path || '').trim();
      if (!file) return reply(msg, { error: 'file required' });
      // H2: async git under a 4 s timeout (skipped on a non-system drive).
      asyncExec.repoFileDiff(s.repo, file)
        .then((patch) => reply(msg, { ok: true, file, patch: patch || '(no diff — file may be unchanged or binary)' }))
        .catch((e) => reply(msg, { error: (e && e.message) || 'diff failed' }));
      return; // async reply
    }

    /* ---- queue tray (list / cancel one / clear without stop) ---- */
    case 'queue.list': {
      const key = msg.sessionKey || msg.key;
      return reply(msg, { items: (queues[key] || []).map(queuePreview) });
    }
    case 'queue.cancel': {
      // itemId, not id — msg.id is the RPC envelope's own correlation field;
      // a payload field named `id` overwrites it client-side (req() spreads
      // payload after the auto-generated id), so the reply can never match
      // its pending promise and this silently hung for a full timeout on
      // every call (2026-08-15 — found while building an unrelated feature).
      const key = msg.sessionKey || msg.key;
      try { durableQueue.cancel(key, msg.itemId); }
      catch (e) { return reply(msg, { error: e.message }); }
      emitQueue(key); drainQueue(key);
      return reply(msg, { ok: true, items: (queues[key] || []).map(queuePreview) });
    }
    case 'queue.clear': {
      const key = msg.sessionKey || msg.key;
      durableQueue.clear(key);
      emitQueue(key);
      return reply(msg, { ok: true, items: (queues[key] || []).map(queuePreview) });
    }
    case 'queue.edit': {
      const key = msg.sessionKey || msg.key;
      try { durableQueue.edit(key, msg.itemId, msg.prompt, msg.model); }
      catch (e) { return reply(msg, { error: e.message }); }
      emitQueue(key);
      return reply(msg, { ok: true, items: (queues[key] || []).map(queuePreview) });
    }
    case 'queue.retry': {
      const key = msg.sessionKey || msg.key;
      try { durableQueue.retry(key, msg.itemId, { reviewed: msg.reviewed === true }); }
      catch (e) { return reply(msg, { error: e.message }); }
      emitQueue(key); drainQueue(key);
      return reply(msg, { ok: true, items: (queues[key] || []).map(queuePreview) });
    }

    /* ---- native history ---- */
    case 'history.list': return reply(msg, history.list({ limit: msg.limit || 60 }));
    case 'history.read': return reply(msg, history.read(msg));

    /* ---- scheduler ---- */
    case 'sched.list': return reply(msg, { schedules });
    case 'sched.save': {
      const sc = { ...(msg.schedule || {}) };
      if (!/^\d{2}:\d{2}$/.test(sc.time || '')) return reply(msg, { error: 'bad time (use HH:MM)' });
      if (!String(sc.prompt || '').trim()) return reply(msg, { error: 'prompt required' });
      if (!sc.id) sc.id = ('sched-' + String(sc.name || 'job').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')).slice(0, 40) + '-' + Date.now().toString(36).slice(-4);
      if (!SAFE_KEY.test(sc.id)) return reply(msg, { error: 'bad id' });
      const i = schedules.findIndex((x) => x.id === sc.id);
      if (i >= 0) schedules[i] = { ...schedules[i], ...sc }; else schedules.push(sc);
      saveSchedules();
      return reply(msg, { ok: true, schedules });
    }
    case 'sched.delete': {
      // schedId, not id — same RPC-correlation-collision bug as queue.cancel above.
      schedules = schedules.filter((x) => x.id !== msg.schedId);
      saveSchedules();
      return reply(msg, { ok: true, schedules });
    }

    /* ---- Workstation Kokoro TTS (AgentHub plant on this machine — read-only client) ----
       Hits the already-running local-tts serve_tts.py on 127.0.0.1:8787.
       Does NOT start/stop/modify AgentHub. Phone plays the returned mp3. */
    case 'tts.health':
    case 'tts.voices':
    case 'tts.speak': {
      const base = String(cfg.ttsUrl || process.env.MOTHERSHIP_TTS_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
      const timeoutMs = Math.min(Math.max(Number(msg.timeoutMs) || 45_000, 5_000), 120_000);
      (async () => {
        try {
          if (msg.type === 'tts.health' || msg.type === 'tts.voices') {
            const [hRes, vRes] = await Promise.all([
              fetch(`${base}/health`, { signal: AbortSignal.timeout(4000) }).catch(() => null),
              fetch(`${base}/v1/voices`, { signal: AbortSignal.timeout(4000) }).catch(() => null),
            ]);
            if (!hRes || !hRes.ok) {
              return reply(msg, {
                ok: false,
                available: false,
                error: hRes ? `tts health ${hRes.status}` : `Workstation TTS not reachable at ${base}`,
                url: base,
              });
            }
            const health = await hRes.json().catch(() => ({}));
            let catalog = null;
            if (vRes && vRes.ok) catalog = await vRes.json().catch(() => null);
            return reply(msg, {
              ok: true,
              available: true,
              url: base,
              health,
              voices: catalog || {
                lean: (health.lean || []).map((id) => ({ id, label: id })),
                optional: [],
              },
            });
          }
          // tts.speak
          const text = String(msg.text || msg.input || '').replace(/\s+/g, ' ').trim().slice(0, 2200);
          if (!text) return reply(msg, { error: 'empty text' });
          // Product ids (marcus/lily/june/charles/scott) or raw kokoro ids — plant takes both.
          const voice = String(msg.voice || 'marcus').slice(0, 40);
          const r = await fetch(`${base}/v1/audio/speech`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: 'hexgrad/Kokoro-82M',
              input: text,
              voice,
              response_format: 'mp3',
            }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!r.ok) {
            const err = (await r.text().catch(() => '')).slice(0, 200);
            return reply(msg, { error: `kokoro tts ${r.status}: ${err || r.statusText}`, available: r.status !== 404 });
          }
          const buf = Buffer.from(await r.arrayBuffer());
          return reply(msg, {
            ok: true,
            voice,
            mime: 'audio/mpeg',
            audioBase64: buf.toString('base64'),
            bytes: buf.length,
          });
        } catch (e) {
          return reply(msg, {
            ok: false,
            available: false,
            error: String(e.message || e).slice(0, 200),
            url: base,
          });
        }
      })();
      return; // async reply
    }

    /* ---- skills → one-tap "/" palette on the phone ---- */
    case 'skills.list': {
      const skills = [];
      try {
        const dir = path.join(os.homedir(), '.claude', 'skills');
        for (const d of fs.readdirSync(dir)) {
          try {
            const raw = fs.readFileSync(path.join(dir, d, 'SKILL.md'), 'utf8').slice(0, 2000);
            const desc = /description:\s*([^\n]+)/i.exec(raw)?.[1] || '';
            skills.push({ name: d, description: desc.replace(/^['"]|['"]$/g, '').slice(0, 110) });
          } catch { /* not a skill dir */ }
        }
      } catch { /* no skills dir on this machine */ }
      return reply(msg, { skills });
    }

    /* ---- operator read verbs (slice 1): fleet eyes, read-only ---- */
    case 'fleet.list':
    case 'fleet.peek':
    case 'fleet.events':   // slice 3: what the hook bus heard (read-only)
      return opVerbs.dispatch(msg.type, msg).then((r) => reply(msg, r));
    case 'fleet.verbs': return reply(msg, { ok: true, status: 'done', verbs: opVerbs.describe() });

    /* ---- the GUI hand (slice 2): lib/hand.js owns hand.exe; law-2 replies ----
       hand.release is never refused, from any caller. `caller` names the
       holder (the phone sends none → 'phone'). */
    case 'hand.status':
    case 'hand.arm':
    case 'hand.disarm':
    case 'hand.release':
    case 'hand.screenshot':
    case 'hand.tree':
    case 'hand.act':
    case 'hand.proof':
    case 'hand.closeLeftover':   // 1.9.44: Lenny's tap only (hand/PROTOCOL.md)
      return opVerbs.dispatch(msg.type, msg).then((r) => reply(msg, r));

    /* ---- SuperCARL (2026-10-15): notices, Proceed, Lenny's switches ----
       Lenny's only: refused for CARL's MCP door (caller operator). Proceed
       sends "Yes, go ahead: <action>" to the session that asked, once.
       notify.result is the hub's count of phones that took a push. */
    case 'notify.result':
      if (supercarl) supercarl.onPushResult(msg);
      // Slice 25: the phone count for one of CARL's notify_lenny pushes lands in the doors' outcome log.
      if (opDoors) { try { opDoors.onPushResult(msg); } catch (e) { console.warn(`[operator] doors push result: ${e.message}`); } }
      return;
    case 'notice.audio':
    case 'notice.voice': {
      if (!supercarl) return reply(msg, { ok: false, status: 'refused', reason: 'Carl is off on this bridge' });
      if (String(msg.caller || '').trim().toLowerCase() === 'operator') return reply(msg, { ok: false, status: 'refused', reason: `${msg.type} is Lenny's (phone or desktop), not CARL's door` });
      const run = msg.type === 'notice.audio' ? supercarl.audio({ id: msg.noticeId, voice: msg.voice }) : Promise.resolve(supercarl.setVoice(msg.voice));
      return Promise.resolve(run).then((r) => reply(msg, r), (e) => reply(msg, { ok: false, status: 'error', reason: e.message }));
    }
    /* ---- CARL's Telegram settings (2026-10-23): the sidebar's Telegram section ----
       Read by anyone; changed only by Lenny (phone / desktop), never through CARL's door.
       The lane reads the file on every message, so no restart; refresh() lets a held queue go. */
    case 'telegram.settings':
    case 'telegram.settings.set': {
      const lane = () => ({ running: !!(opTelegram && opTelegram.status().running) });
      if (msg.type === 'telegram.settings') return reply(msg, { ok: true, status: 'done', reason: null, settings: tgSettingsStore.get(), lane: lane() });
      if (String(msg.caller || '').trim().toLowerCase() === 'operator') return reply(msg, { ok: false, status: 'refused', reason: 'telegram.settings.set is Lenny\'s (phone or desktop), not CARL\'s door' });
      const r = tgSettingsStore.set(msg.patch);
      if (r.ok && opTelegram) { try { opTelegram.refresh(); } catch (e) { console.warn(`[operator] telegram refresh threw: ${e.message}`); } }
      if (r.ok) console.log(`[telegram] settings changed: ${Object.keys(msg.patch || {}).join(', ')}`);
      return reply(msg, { ...r, lane: lane() });
    }

    /* ---- Agent Core slice 40 (AD1): a gateway card raised FROM Workstation (scripts/standing-rules.mjs) ----
       Lenny's tap is signed by the Worker and sent here over the relay; lib/gateway-inbox.js files it under
       ~/.agent-core/gateway/approvals/<card id>.json (exclusive create, never overwrite) and the reply is the
       Mothership row's read-back. Only the Worker may send it: a phone frame (clientId) or an in-process
       caller (CARL's door) is refused inside file(). */
    case 'gateway.approval':
      return reply(msg, gatewayInbox.file(msg));

    case 'supercarl.act':
    case 'supercarl.list':
    case 'supercarl.settings':
    case 'supercarl.settings.set': {
      if (!supercarl) return reply(msg, { ok: false, status: 'refused', reason: 'Carl is off on this bridge' });
      if (String(msg.caller || '').trim().toLowerCase() === 'operator') return reply(msg, { ok: false, status: 'refused', reason: `${msg.type} is Lenny's (phone, desktop or his Telegram), not CARL's door` });
      const run = msg.type === 'supercarl.act' ? supercarl.act({ noticeId: msg.noticeId, sessionKey: msg.sessionKey, proposedAction: msg.proposedAction, action: msg.action, hours: msg.hours, mode: msg.mode, by: msg.device || (msg.caller === 'phone' ? 'phone' : null) })
        : msg.type === 'supercarl.list' ? supercarl.list({ limit: msg.limit })
          : msg.type === 'supercarl.settings' ? supercarl.settingsGet()
            : supercarl.settingsSet(msg.patch);
      return Promise.resolve(run).then((r) => reply(msg, r), (e) => reply(msg, { ok: false, status: 'error', reason: e.message }));
    }

    /* ---- slice 4.0: the de-elevation launch probe (read-only, High-only) ---- */
    case 'op.probe':
      return opVerbs.dispatch(msg.type, msg).then((r) => reply(msg, r));

    /* ---- slice 4.3: CARL, the held operator (lib/operator/brain.js) ----
       op.start / op.say / op.stop are Lenny's; op.status is read-only.
       4.4: op.desk / op.orders.get read; op.orders.set / op.interrupt are Lenny's. */
    case 'op.start':
    case 'op.say':
    case 'op.stop':
    case 'op.status':
    case 'op.desk':
    case 'op.orders.get':
    case 'op.orders.set':
    case 'op.interrupt':
    case 'op.renew':
      if (!opBrain) return reply(msg, { ok: false, status: 'refused', reason: `${msg.type}: CARL OFF: brain.js did not load: ${opBrainLoadError}` });
      // SuperCARL: "Yes, go ahead: …" typed at CARL's desk answers CARL's own ask everywhere.
      if (msg.type === 'op.say' && msg.clientId && supercarl && typeof msg.text === 'string' && String(msg.caller || '').toLowerCase() !== 'operator') { try { supercarl.touch('carl', msg.text, msg.device || 'chat'); } catch {} }
      return opVerbs.dispatch(msg.type, msg).then((r) => reply(msg, r));

    /* ---- slice 5: arms into live sessions, supervised (lib/operator/tell.js) ----
       fleet.await reads what came of a send; op.tell.policy reads the gate's
       policy; op.tell.allow is Lenny's (refuses caller operator); fleet.tell is
       refused by name (the relay lane is slice 9). */
    case 'fleet.await':
    case 'fleet.tell':
    case 'op.tell.policy':
    case 'op.tell.allow':
      return opVerbs.dispatch(msg.type, msg).then((r) => reply(msg, r));

    /* ---- slice 6: spawn, wrap, close (lib/fleet/spawn.js, headroom.js, close.js) ----
       The hands are seated in the operator boot block (cfg.operator.enabled);
       until then each verb refuses by name. fleet.close needs Lenny's own desk
       message (the seated consent verifier) and is never the operator's (D3).
       claude.procs.kill below is NOT this path: it checks nothing. A verb's
       own id/type/clientId keys never reach reply(), which would overwrite the
       request id with them (the 1.9.50 lesson). */
    case 'fleet.headroom':
    case 'fleet.spawn':
    case 'fleet.wrap':
    case 'fleet.close':
    case 'fleet.stop':
    case 'fleet.bgprobe':
    case 'card.send':
    case 'card.stop':
    case 'desk.receipt':
      return opVerbs.dispatch(msg.type, msg).then((r) => {
        const { id: _i, type: _t, clientId: _c, ...rest } = r && typeof r === 'object' ? r : { ok: false, status: 'error', reason: `${msg.type} returned nothing` };
        reply(msg, rest);
      });

    /* ---- claude process manager ---- */
    case 'claude.procs': return sys.claudeProcs((r) => reply(msg, r));
    // Harvest a session's transcript into the vault WITHOUT touching the session.
    // Non-destructive by construction: it reads a .jsonl and writes vault pages;
    // it never signals the live process. Safe to fire at several at once, in any
    // order, which is the whole point — they finish in whatever order they finish.
    case 'claude.session.wrap':
      return sys.wrapSession(
        { pid: msg.pid, sessionId: msg.sessionId, cwd: msg.cwd, name: msg.name },
        (r) => reply(msg, r),
      );
    // Keyed by sessionId. A pid is reused within hours on Windows, and a
    // recycled pid inheriting a dead session's "saved" tick is the one failure
    // that would let this close unsaved work.
    case 'claude.session.wrap.status':
      return reply(msg, sys.wrapStatus(msg.sessionId));

    // Save every idle session, then close ONLY the ones whose save was proven
    // by files on disk. Busy sessions are never touched — including whichever
    // one is asking for the sweep.
    //
    // The typed phrase is checked here as well as in the UI: this is the one
    // call in the bridge that ends several of Lenny's sessions at once, and a
    // confirmation that lives only in the browser is not a confirmation.
    case 'claude.session.sweep': {
      const close = msg.close !== false;
      if (close && String(msg.confirm || '').trim().toUpperCase() !== SWEEP_PHRASE) {
        return reply(msg, { error: `type ${SWEEP_PHRASE} to close sessions` });
      }
      return sys.startSweep({ close }, (r) => reply(msg, r));
    }
    case 'claude.session.sweep.status':
      return reply(msg, sys.sweepStatus());
    case 'claude.procs.kill': {
      const pids = (Array.isArray(msg.pids) ? msg.pids : []).filter((p) => Number.isInteger(p) && p > 4).slice(0, 200);
      if (!pids.length) return reply(msg, { error: 'no valid pids' });
      let left = pids.length;
      const results = {};
      for (const pid of pids) {
        sys.killPid(pid, (r) => {
          results[pid] = r.ok ? 'killed' : (r.error || 'failed');
          if (--left === 0) reply(msg, { ok: true, results });
        });
      }
      return;
    }

    /* ---- system ---- */
    case 'sys.stats': return statsWithLoad((s) => reply(msg, { stats: s }));
    case 'sys.processes': return sys.processes((r) => reply(msg, r));
    // Classified, verdict-bearing view: "can I start a big build right now?"
    case 'sys.overview': return sys.stats((st) => ov.overview((r) => reply(msg, r), { cpu: st.cpu, force: !!msg.force }));
    case 'sys.kill': return sys.killPid(msg.pid, (r) => reply(msg, r));
    case 'sys.power': {
      if (!msg.confirm) return reply(msg, { error: 'confirmation required' });
      return sys.power(msg.action, (r) => {
        send({ type: 'notify', title: `⚡ Power: ${msg.action}`, body: `${cfg.machine} received ${msg.action}`, forcePush: true });
        reply(msg, r);
      });
    }
    case 'fs.list': return sys.fsList(msg.path, (r) => reply(msg, r));
    case 'media.scan': return sys.mediaScan(msg, (r) => reply(msg, r));

    /* ---- file downloads (DO-initiated, no req/reply) ---- */
    case 'file.fetch': return startFileSend(msg);
    case 'file.ack': {
      armFileTimer(msg.fileId);
      fileSends.get(msg.fileId)?.stream.resume();
      return;
    }
    case 'file.cancel': {
      const f = fileSends.get(msg.fileId);
      if (f) { clearTimeout(f.timer); try { f.stream.destroy(); } catch {} fileSends.delete(msg.fileId); }
      return;
    }

    /* ---- uploads ---- */
    case 'upload.begin': {
      // sanitize: strip separators/devices, no dot-only names, and verify the
      // resolved destination stays inside UPLOADS (defense in depth)
      // (the rules live in lib/uploads.js — the Telegram lane uses the same ones)
      if ((msg.size || 0) > MAX_UPLOAD) return reply(msg, { error: uploadRules.TOO_LARGE });
      // 2026-11-03: one attach button on every chat. A file for an agent lands inside the folder that agent's
      // guard lets it read (lib/upload-home.js); anything else keeps the shared uploads folder.
      const home = uploadHome(msg.agent, UPLOADS);
      const picked = uploadRules.uploadDest(home.dir, msg.name);
      if (!picked.ok) return reply(msg, { error: picked.error });
      const dest = picked.path;
      const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      uploads.set(uploadId, { fd: fs.openSync(dest, 'w'), path: dest, received: 0, timer: null });
      touchUpload(uploadId);
      return reply(msg, { ok: true, uploadId, path: dest, home: home.home });
    }
    case 'upload.chunk': {
      const u = uploads.get(msg.uploadId);
      if (!u) return reply(msg, { error: 'unknown or expired upload' });
      const buf = Buffer.from(String(msg.data || ''), 'base64');
      const writeOffset = msg.offset !== undefined ? msg.offset : u.received;
      if (writeOffset + buf.length > MAX_UPLOAD) {
        uploadCleanup(msg.uploadId, true);
        return reply(msg, { error: uploadRules.TOO_LARGE });
      }
      fs.writeSync(u.fd, buf, 0, buf.length, writeOffset);
      if (writeOffset + buf.length > u.received) {
        u.received = writeOffset + buf.length;
      }
      touchUpload(msg.uploadId);
      return reply(msg, { ok: true, received: u.received });
    }
    case 'upload.end': {
      const u = uploads.get(msg.uploadId);
      if (!u) return reply(msg, { error: 'unknown or expired upload' });
      const done = { path: u.path, size: u.received };
      uploadCleanup(msg.uploadId, false);
      return reply(msg, { ok: true, ...done });
    }
    case 'upload.abort':
      uploadCleanup(msg.uploadId, true);
      return reply(msg, { ok: true });

    case 'exec': {
      const id = msg.id;
      return sys.execStream(id, String(msg.command || ''), msg.cwd,
        (data) => send({ type: 'exec.data', id, clientId: msg.clientId, data }),
        (code) => reply(msg, { exitCode: code }));
    }

    default:
      if (msg.id) reply(msg, { error: `unknown type ${msg.type}` });
  }
}

/* ---------------- boot ---------------- */

console.log(`[bridge] Mothership bridge v${require('./package.json').version} on ${os.hostname()}`);
// T1: `require('./lib/runners')` above no longer starts CLI probes by itself
// (a `require` in a test must never spawn a process); the bridge is the only
// caller that actually wants live probes running, so it starts them here,
// once, at real boot.
claude.startProbes();
// H1: `claude --version` is read ONCE here, async, under a 5 s timeout, and
// cached — hello / client.hello only ever read that cache. The first connect
// waits for it (≤5 s) so the first hello still carries the version.
claude.primeClaudeVersion()
  .then((v) => console.log(`[bridge] claude --version: ${v || 'unavailable'}`))
  .catch(() => {})
  .finally(() => connect());
