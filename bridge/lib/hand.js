// The GUI hand's supervisor — bridge-side half of slice 2 (hand/PROTOCOL.md).
//
// hand.exe is one long-lived child of the elevated bridge. This module owns it:
//   - spawns it on the FIRST hand.arm, never at boot (one process at a time);
//   - speaks JSON lines with it (requests carry `id`, unsolicited lines `ev`);
//   - keeps ONE holder (an origin + caller pair) — every act-class verb is
//     holder-only;
//   - hand.release is ALWAYS allowed, from any caller, never queued, and it
//     cancels an arm or a proof that is still on its way;
//   - refuses input actions (click/type/keys/scroll) until data/hand/proven.json
//     lists a foreground method that the fixed proof actually proved; with
//     policy.json input.unattendedAllowed true (Lenny's word — plan §3 safety
//     rule 8; he said "proven" on 2026-10-07) a proven method 1-3 needs no
//     grant press: the proof's own input acts first take the foreground with
//     that method (judged by re-reading) and wait for stillness; a wire
//     hand.act goes out at once, only into a window already in front; the
//     grant key is the exception, asked only when only method 4 proved (and by
//     step 3's method-4 probe);
//   - in the proof, waits for Lenny's mouse and keyboard to be still (the exe's
//     selfcheck idleMs) before the stop run types and before every cleanup act;
//   - keeps the tab ledger data/hand/tabs.json (node is its only writer; it
//     survives bridge.update): every proof tab from 'opening' to 'open', then
//     'closed' or 'gone', with its Notepad's pid + process start time, so a
//     read-only notepad-tabs scan on every arm and at the end of every proof
//     can name an earlier Watcher tab that is still open, and
//     hand.closeLeftover (holder only; meant for Lenny's tap) can close one;
//   - sends stdin EOF on disarm and before bridge.update (shutdown()).
//
// The stop key, the human-touch yield, the tier rules and the focus check all
// live INSIDE the exe; this side never second-guesses them and relays the
// exe's own refusals verbatim. What this side adds is the process, the holder,
// the proven-methods gate, opId receipts and the fixed proof script.
//
// Every answer is law-2 shaped ({ ok, status: done|partial|error|refused|busy|
// held|stopped|locked, reason }) and carries asOf, bridge:{il, elevated} and
// hand:{armed, holder, pid}. Nothing here runs at require() time.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, execFile } = require('child_process');

const BRIDGE_DIR = path.resolve(__dirname, '..');
const HAND_DIR = path.join(BRIDGE_DIR, 'hand');
const DATA_HAND = path.join(BRIDGE_DIR, 'data', 'hand');

const INPUT_ACTIONS = new Set(['click', 'type', 'keys', 'scroll']);
const NO_FOREGROUND = 'no foreground right — press your grant key or use a pattern';
const MAX_SHOT_B64 = 400 * 1024;      // PROTOCOL.md: jpegBase64 ≤ ~400 KB (the hub WS cap is 1 MiB, and the frame also rides the outbox ring)
const MAX_RECEIPTS = 500;             // opId receipts kept for the bridge's lifetime
const GRANT_FRESH_MS = 10_000;        // hand.cs GrantFreshMs: one press is good for one use within 10 s
const SHOT_KEEP = 300;                // data/hand/shots: newest N kept …
const SHOT_KEEP_MS = 7 * 86_400_000;  // … and nothing older than 7 days
const PROOF_LINE = 'Hello from the Mothership hand';
const METHOD_NAMES = {
  1: 'SetForegroundWindow alone',
  2: 'AttachThreadInput + SetForegroundWindow + BringWindowToTop',
  3: 'UIA SetFocus on the document element',
  4: 'grant key (Ctrl+Alt+Y) then SetForegroundWindow',
};
// Methods 1-3 need nobody at the keyboard; 4 needs Lenny's press every time.
// Plan §4 slice 2 gate: "If only the grant key passes, unattended input stays
// off: the hand runs on the baseline path plus grant-key input." And plan §3
// safety rule 8: a proven 1-3 is only recorded until an orders line after he
// calls it proven switches unattended use on — policy.json
// input.unattendedAllowed (unattendedAllowed() below). He said "proven" on
// 2026-10-07 and the file ships true since then (input.since / input.basis).
const UNATTENDED = new Set([1, 2, 3]);

let deps = {
  exePath: path.join(HAND_DIR, 'bin', 'hand.exe'),
  srcPath: path.join(HAND_DIR, 'hand.cs'),
  stampPath: path.join(HAND_DIR, 'bin', 'hand.exe.src.sha256'),
  buildScript: path.join(HAND_DIR, 'build-hand.ps1'),
  policyPath: path.join(HAND_DIR, 'policy.json'),
  shotsDir: path.join(DATA_HAND, 'shots'),
  provenPath: path.join(DATA_HAND, 'proven.json'),
  // The tab ledger (node is its only writer; data/ survives bridge.update) and
  // the last 200 proof results, one JSON line each.
  tabsPath: path.join(DATA_HAND, 'tabs.json'),
  proofsLog: path.join(DATA_HAND, 'proofs.jsonl'),
  scratchDir: path.join(os.homedir(), 'scratch'),   // the proof's own files live here, nowhere else
  cwd: BRIDGE_DIR,
  bridgeToken: (cb) => cb({ il: 'unknown', elevated: null }),
  // Injectable so tests drive a fake exe and never touch the real one.
  spawn: (cmd, args, opts) => spawn(cmd, args, opts),
  build: (script, cb) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    windowsHide: true, timeout: 180_000, encoding: 'utf8', cwd: BRIDGE_DIR, maxBuffer: 4 * 1024 * 1024,
  }, (err, out, serr) => cb(err ? { error: String((serr || '').trim() || (out || '').trim() || err.message).slice(-400) } : { ok: true, out })),
  // Read-only process lookup for proof step 9 (which window is a terminal).
  listPids: (image, cb) => execFile('tasklist', ['/fo', 'csv', '/nh', '/fi', `IMAGENAME eq ${image}`], {
    windowsHide: true, timeout: 10_000, encoding: 'utf8',
  }, (err, out) => cb(err ? [] : String(out || '').split(/\r?\n/).map((l) => /^"[^"]+","(\d+)"/.exec(l)).filter(Boolean).map((m) => Number(m[1])))),
  emit: () => {},
  log: (line) => console.log(line),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeouts: {
    request: 15_000, ready: 10_000, proof: 120_000, release: 5_000, shutdown: 3_000, lockWait: 90_000, lockPoll: 1_500,
    grantWait: 20_000,              // how long a proof step waits for Lenny's grant press (≤ 20 s, as probe method 4)
    saveWait: 5_000, savePoll: 150, // Store Notepad saves asynchronously: poll the file, do not read it once
    // awaitQuiet: how long Lenny's mouse and keyboard must be still before the
    // stop run types / before a cleanup act, the give-up, and the selfcheck poll.
    settleType: 2_000, settleCleanup: 1_500, settleMax: 30_000, settlePoll: 250,
    // The stop run's read-back (step 8.3): how long the bridge re-reads the
    // document after a stop until it holds as many characters as were typed.
    stopRead: 1_500, stopReadPoll: 100,
  },
};
function configure(d) {
  deps = { ...deps, ...d, timeouts: { ...deps.timeouts, ...((d && d.timeouts) || {}) } };
}
function settings() { return { ...deps }; }

/* ----------------------------------------------------------------- state -- */

let state = fresh();
function fresh() {
  return {
    child: null, pid: null, rl: null, seq: 0,
    pending: new Map(),          // request id -> { resolve, timer, cmd }
    ready: null,                 // the exe's ready event ({il, elevated, desktop, policyLoaded, policyError})
    readyWaiters: [],
    armed: false, holder: null, holderKey: null, armInfo: null,
    arming: null, armingKey: null, // caller mid-arm (a second arm sees busy, not a race)
    proofRunning: false, actInFlight: null,
    leftoverClosing: false,      // hand.closeLeftover is between its checks and the exe's answer
    grantAt: 0, grantUsedAt: 0,  // node's receipt time of the last grant event / the press last spent
    grantWaiters: [],
    lastStop: null, lastExit: null,
    stderr: [],                  // last 20 stderr lines, for a named spawn failure
  };
}
const receipts = new Map();      // opId -> receipt (or the in-flight promise)
// Bumped by every release and disarm. An arm or a proof captures it when it
// starts and re-reads it after every await: a changed value means Lenny let go
// while it was on its way, and it stops instead of finishing. Module-level so
// it survives the state reset when the exe exits.
let cancelGen = 0;
// What hand.status hands back after the phone reconnects or reloads: the last
// proof's whole result (steps, cleanup, foreground, file) and the monitors the
// last arm read. Module-level too, so an exe exit does not wipe them.
let lastProof = null;
let lastMonitors = null;         // { monitors, virtual, asOf } from the last ok arm
let lastScan = null;             // the last scanLeftovers() answer ({checked, leftovers|why, asOf})

/* --------------------------------------------------------------- helpers -- */

const iso = () => new Date(deps.now()).toISOString();
function readToken() {
  return new Promise((resolve) => {
    try { deps.bridgeToken((t) => resolve(t || { il: 'unknown', elevated: null })); } catch (e) { resolve({ il: 'unknown', elevated: null, error: e.message }); }
  });
}
function handInfo() { return { armed: state.armed, holder: state.holder, pid: state.pid }; }
async function stamp(r) {
  const t = await readToken();
  return { ...r, asOf: iso(), bridge: { il: t.il, elevated: t.elevated }, hand: handInfo() };
}
const refused = (reason, extra) => ({ ok: false, status: 'refused', reason, ...extra });
const busy = (reason) => ({ ok: false, status: 'busy', reason });
const RELEASED_WHILE_ARMING = 'released while arming — not armed';

// Who is calling. The hub stamps msg.clientId on every client frame itself, so
// a hub caller cannot forge it: it names itself with `caller` (default
// 'phone'). An in-process caller (a later MCP helm) has no clientId, names
// itself, and may never claim 'phone'. The holder is the origin + name pair:
// a local helm cannot pass as the phone, and the phone's own reconnects (a new
// clientId each time) keep the hold. `caller` stays the display name.
function who(p) {
  const hub = !!(p && p.clientId);
  const name = String((p && p.caller) || (hub ? 'phone' : 'local'));
  if (!hub && name === 'phone') return { error: 'caller "phone" is reserved for the hub\'s own clients — an in-process caller names itself' };
  return { name, key: `${hub ? 'hub' : 'local'}:${name}` };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Is hand.exe present and built from today's hand.cs? Read-only. */
function exeState() {
  const present = fs.existsSync(deps.exePath);
  if (!fs.existsSync(deps.srcPath)) {
    return { present, stale: true, reason: 'hand/hand.cs missing — cannot build or verify hand.exe' };
  }
  let src;
  try { src = sha256File(deps.srcPath); } catch (e) { return { present, stale: true, reason: `hand/hand.cs unreadable: ${e.code || e.message}` }; }
  if (!present) return { present, stale: true, srcSha: src, reason: 'hand.exe missing' };
  let stampHex = null;
  try {
    stampHex = (fs.readFileSync(deps.stampPath, 'utf8').replace(/^﻿/, '').trim().split(/\s+/)[0] || '').toLowerCase();
  } catch { /* no stamp = stale */ }
  if (!stampHex) return { present, stale: true, srcSha: src, reason: 'hand.exe stale (no source stamp)' };
  if (stampHex !== src) return { present, stale: true, srcSha: src, stamp: stampHex, reason: 'hand.exe stale (built from a different hand.cs)' };
  return { present, stale: false, srcSha: src, reason: null };
}

let building = null;
function runBuild() {
  if (building) return building;
  building = new Promise((resolve) => {
    if (!fs.existsSync(deps.buildScript)) return resolve({ error: 'hand/build-hand.ps1 missing' });
    try { deps.build(deps.buildScript, (r) => resolve(r || { error: 'no result' })); } catch (e) { resolve({ error: e.message }); }
  }).finally(() => { building = null; });
  return building;
}

/** Make sure the exe on disk is current; rebuild once if not. */
async function ensureExe() {
  const s = exeState();
  if (!s.stale) return { ok: true };
  if (!fs.existsSync(deps.srcPath)) return { ok: false, reason: s.reason };
  const b = await runBuild();
  if (b.error) return { ok: false, reason: `${s.reason} — build-hand.ps1 failed: ${b.error}` };
  const again = exeState();
  if (again.stale) return { ok: false, reason: `${again.reason} — still stale after build-hand.ps1` };
  deps.log(`[hand] rebuilt hand.exe (${s.reason})`);
  return { ok: true, rebuilt: true };
}

function readProven() {
  try {
    const j = JSON.parse(fs.readFileSync(deps.provenPath, 'utf8'));
    const methods = Array.isArray(j.methods) ? j.methods.filter((m) => Number.isInteger(m) && METHOD_NAMES[m]) : [];
    return { methods, at: j.at || null, run: j.run || null };
  } catch { return { methods: [], at: null, run: null }; }
}
function writeProven(rec) {
  fs.mkdirSync(path.dirname(deps.provenPath), { recursive: true });
  const tmp = `${deps.provenPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, deps.provenPath);
}
// policy.json input.unattendedAllowed — Lenny's word, nobody else's. Read on
// every check like proven.json; anything but a literal true (the key missing,
// the file unreadable) is off.
function unattendedAllowed() {
  try {
    const j = JSON.parse(fs.readFileSync(deps.policyPath, 'utf8'));
    return !!(j && j.input && j.input.unattendedAllowed === true);
  } catch { return false; }
}
/** What proven.json + policy.json allow: any input at all, and input with nobody at the keys. */
function inputRight() {
  const m = readProven().methods;
  const proved = m.some((x) => UNATTENDED.has(x));
  const allowed = unattendedAllowed();
  return { any: m.length > 0, unattended: proved && allowed, unattendedProved: proved, unattendedAllowed: allowed, methods: m };
}

// hand.cs SameTabName / TabSaysModified, for reading the hand's own tab back
// at cleanup: Store Notepad names a TabItem "<file>. Unmodified." / "<file>.
// Modified." — after a leading '*', ' ' or '●' the name equals the file name or
// starts with it followed at once by ' ', ',' or Notepad's ". " separator.
function sameTabName(tabName, have) {
  if (!tabName || have == null) return false;
  const t = String(have).replace(/^[* ●]+/, '');
  if (t === tabName) return true;
  if (t.length <= tabName.length || !t.startsWith(tabName)) return false;
  const next = t[tabName.length];
  if (next === ' ' || next === ',') return true;
  return next === '.' && (t.length === tabName.length + 1 || t[tabName.length + 1] === ' ');
}
const saysModified = (n) => /Modified\.$/i.test(String(n || '')) && !/Unmodified\.$/i.test(String(n || ''));
// hand.cs ProofName: the only file name the Watcher ever opens.
const PROOF_NAME = /^hand-proof-[0-9][0-9-]*\.txt$/i;
// hand.cs ProofTabName: a raw TabItem name that is a proof file's tab — after a
// leading '*', ' ' or '●', cut at the first ".txt"; the cut must be a proof
// file name and the raw name must be that file's tab (sameTabName). null else.
function proofTabName(raw) {
  const t = String(raw == null ? '' : raw).replace(/^[* ●]+/, '');
  const i = t.toLowerCase().indexOf('.txt');
  if (i < 0) return null;
  const cut = t.slice(0, i + 4);
  return PROOF_NAME.test(cut) && sameTabName(cut, raw) ? cut : null;
}

/* ------------------------------------------------------------ tab ledger -- */

// data/hand/tabs.json — every tab the Watcher opened, from 'opening' (written
// before Notepad is asked) to 'open', then 'closed' or 'gone'. Node is the only
// writer and every write is synchronous (read, change, tmp + rename), so no
// await ever sits between a read and its write. data/ is never packed and the
// update copier skips it, so the ledger outlives a bridge update.
const LEDGER_KEEP_MS = 7 * 86_400_000;   // closed/gone entries older than this go
const LEDGER_MAX = 100;                  // … and never more than this many entries
const PROOFS_KEEP = 200;                 // proofs.jsonl keeps the last N results
const RUN_WORDS = { full: 'full proof', stop: 'stop test', terminal: 'terminal refusal', locked: 'locked test' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const sha256Buf = (b) => crypto.createHash('sha256').update(b).digest('hex');
function fileShaOrNull(file) { try { return sha256Buf(fs.readFileSync(file)); } catch { return null; } }

/** Missing → empty. Unparseable → set aside as tabs.json.bad-<ms> (writers only:
 *  a read-only caller passes setAside:false and just sees it empty), start empty.
 *  Other read errors throw. */
function readLedger({ setAside = true } = {}) {
  let raw;
  try { raw = fs.readFileSync(deps.tabsPath, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, tabs: [] };
    throw e;
  }
  try {
    const j = JSON.parse(raw.replace(/^﻿/, ''));
    if (j && Array.isArray(j.tabs)) return { version: 1, tabs: j.tabs.filter((t) => t && typeof t === 'object') };
  } catch { /* set aside below */ }
  if (!setAside) return { version: 1, tabs: [] };
  try { fs.renameSync(deps.tabsPath, `${deps.tabsPath}.bad-${deps.now()}`); } catch {}
  deps.log('[hand] tab ledger unreadable, set aside');
  return { version: 1, tabs: [] };
}
function writeLedger(l) {
  const now = deps.now();
  const done = (t) => t.state === 'closed' || t.state === 'gone';
  let tabs = (l.tabs || []).filter((t) => !(done(t) && t.closedAt && now - Date.parse(t.closedAt) > LEDGER_KEEP_MS));
  while (tabs.length > LEDGER_MAX) {
    const i = tabs.findIndex(done);   // oldest first: entries are appended in order
    if (i < 0) break;                 // never drop an 'opening' or 'open' entry
    tabs.splice(i, 1);
  }
  fs.mkdirSync(path.dirname(deps.tabsPath), { recursive: true });
  const tmp = `${deps.tabsPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, tabs }, null, 2));
  fs.renameSync(tmp, deps.tabsPath);
}
function ledgerAppend(entry) {
  const l = readLedger();
  l.tabs.push(entry);
  writeLedger(l);
}
/** Read, merge, write — synchronous. Returns the merged entry, or null when the run has none. */
function ledgerPatch(runId, patch) {
  const l = readLedger();
  const e = l.tabs.find((t) => t.runId === runId);
  if (!e) return null;
  Object.assign(e, patch);
  writeLedger(l);
  return e;
}
function ledgerEntryByTab(l, tabName) {
  for (let i = l.tabs.length - 1; i >= 0; i--) if (l.tabs[i].tabName === tabName) return l.tabs[i];
  return null;
}

// "5:13 PM" today on the bridge's clock, "Oct 2, 5:13 PM" on any other day.
function whenWords(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return 'an unknown time';
  const now = new Date(deps.now());
  const h = d.getHours() % 12 || 12;
  const t = `${h}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() >= 12 ? 'PM' : 'AM'}`;
  const today = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return today ? t : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${t}`;
}
const fromWords = (e) => `the ${whenWords(e.openedAt)} ${RUN_WORDS[e.run] || 'proof'}`;

// proofs.jsonl: one line per proof result (step shots are file refs, never
// bytes); past PROOFS_KEEP lines the last PROOFS_KEEP are rewritten (tmp +
// rename). Never fails the proof.
function logProof(rec) {
  try {
    fs.mkdirSync(path.dirname(deps.proofsLog), { recursive: true });
    fs.appendFileSync(deps.proofsLog, `${JSON.stringify(rec)}\n`);
    const lines = fs.readFileSync(deps.proofsLog, 'utf8').split('\n').filter(Boolean);
    if (lines.length > PROOFS_KEEP) {
      const tmp = `${deps.proofsLog}.tmp`;
      fs.writeFileSync(tmp, `${lines.slice(-PROOFS_KEEP).join('\n')}\n`);
      fs.renameSync(tmp, deps.proofsLog);
    }
  } catch (e) { deps.log(`[hand] proofs.jsonl not written: ${e.code || e.message}`); }
}
// hand.status calls this on every read: only the file's last PROOFS_TAIL bytes
// are read (a proof line is a few KB; the file holds up to PROOFS_KEEP).
const PROOFS_TAIL = 256 * 1024;
function recentProofs(n = 5) {
  let lines;
  let fd = null;
  try {
    fd = fs.openSync(deps.proofsLog, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, PROOFS_TAIL);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift();   // the first line is cut: skip it
    lines = lines.filter(Boolean);
  } catch { return []; } finally { if (fd != null) { try { fs.closeSync(fd); } catch {} } }
  const out = [];
  for (const l of lines.slice(-n).reverse()) {   // newest first
    try {
      const p = JSON.parse(l);
      out.push({ run: p.run, ok: p.ok, status: p.status, reason: p.reason ?? null, asOf: p.asOf || null, cleanup: p.cleanup ? { ok: p.cleanup.ok, detail: p.cleanup.detail } : null });
    } catch { /* a torn line is skipped */ }
  }
  return out;
}

// The grant as node saw it. The exe keeps its own (hand.cs TakeGrant); this
// copy lets the grant-only gate refuse an input act Lenny did not just allow,
// and spends one press per act — stricter than the exe, which spends a press
// only when its focus check needs the SetForegroundWindow.
function grantFresh() { return state.grantAt > state.grantUsedAt && deps.now() - state.grantAt <= GRANT_FRESH_MS; }
function spendGrant() { state.grantUsedAt = state.grantAt; }
function flushGrantWaiters(ok) { for (const w of state.grantWaiters.splice(0)) w(ok); }
function waitGrant(ms) {
  if (grantFresh()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => { state.grantWaiters = state.grantWaiters.filter((w) => w !== done); resolve(false); }, ms);
    const done = (ok) => { clearTimeout(t); resolve(ok && grantFresh()); };
    state.grantWaiters.push(done);
  });
}

function remember(opId, receipt) {
  receipts.set(opId, receipt);
  while (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value);
}
// A refusal the exe gave before anything moved is not an outcome worth
// replaying: a retry with the same opId must be able to run once the hand is
// free / unlocked / armed. Done, stopped, partial, error and timeouts keep
// their receipt — those happened, or their outcome is unknown.
function preflightOnly(r) {
  if (!r || r.ok) return false;
  if (r.status === 'busy' || r.status === 'locked') return true;
  if (r.status === 'refused' && r.reason === 'not armed') return true;
  return r.status === 'error' && /^(hand\.exe not running|write to hand\.exe failed)/.test(r.reason || '');
}

function pruneShots() {
  try {
    const now = deps.now();
    const files = fs.readdirSync(deps.shotsDir)
      .filter((f) => /\.jpe?g$/i.test(f))
      .map((f) => { const p = path.join(deps.shotsDir, f); try { return { p, t: fs.statSync(p).mtimeMs }; } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.t - a.t);
    files.forEach((f, i) => {
      if (i >= SHOT_KEEP || now - f.t > SHOT_KEEP_MS) { try { fs.unlinkSync(f.p); } catch {} }
    });
  } catch (e) { deps.log(`[hand] shots not pruned: ${e.code || e.message}`); }
}

/* --------------------------------------------------------------- process -- */

function onLine(line) {
  const s = String(line || '').trim();
  if (!s) return;
  let m;
  try { m = JSON.parse(s); } catch { return deps.log(`[hand] non-JSON stdout ignored: ${s.slice(0, 200)}`); }
  if (!m || typeof m !== 'object') return;
  if (m.ev) return onEvent(m);
  const p = m.id != null ? state.pending.get(String(m.id)) : null;
  if (!p) return deps.log(`[hand] reply for unknown id ${m.id}`);
  clearTimeout(p.timer);
  state.pending.delete(String(m.id));
  const { id, type, ...rest } = m;   // never let the exe's keys override the bridge envelope
  p.resolve(typeof rest.ok === 'boolean' ? rest : { ok: false, status: 'error', reason: `hand.exe sent an unshaped reply to ${p.cmd}` });
}

function onEvent(ev) {
  if (ev.ev === 'ready') {
    // policyError names a policy.json the exe could not load at start (null
    // when it loaded); hand.status forwards this whole object as `ready`.
    state.ready = {
      il: ev.il, elevated: ev.elevated, desktop: ev.desktop,
      policyLoaded: ev.policyLoaded ?? null, policyError: ev.policyError ?? null, at: deps.now(),
    };
    for (const w of state.readyWaiters.splice(0)) w(true);
  } else if (ev.ev === 'stopped') {
    state.lastStop = { by: ev.by, step: ev.step == null ? null : ev.step, at: ev.at || deps.now() };
  } else if (ev.ev === 'state') {
    state.armed = !!ev.armed;
    if (!state.armed) { state.holder = null; state.holderKey = null; }
  } else if (ev.ev === 'grant') {
    state.grantAt = deps.now();   // node's own clock, so freshness never mixes two clocks
    flushGrantWaiters(true);
  }
  const { type, ...fwd } = ev;   // the bridge sets the frame type; the exe never does
  try { deps.emit(fwd); } catch (e) { deps.log(`[hand] event not forwarded: ${e.message}`); }
}

function onExit(child, code, signal) {
  if (state.child !== child) return;
  const tail = state.stderr.slice(-3).join(' | ');
  state.lastExit = { code, signal, at: deps.now(), stderr: tail || null };
  for (const [, p] of state.pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, status: 'error', reason: `hand.exe exited (code ${code}${signal ? `, ${signal}` : ''}) during ${p.cmd}` });
  }
  for (const w of state.readyWaiters.splice(0)) w(false);
  flushGrantWaiters(false);
  // The process is gone, so are the arm and the holder. An arm or a proof that
  // is mid-flight keeps its own flag until its finally clears it.
  const { lastStop, lastExit, arming, armingKey, proofRunning } = state;
  state = { ...fresh(), lastStop, lastExit, arming, armingKey, proofRunning };
  deps.log(`[hand] hand.exe exited code=${code}${signal ? ` signal=${signal}` : ''}${tail ? ` stderr: ${tail}` : ''}`);
  try { deps.emit({ ev: 'exit', code, signal: signal || null, at: deps.now() }); } catch {}
}

function startChild() {
  fs.mkdirSync(deps.shotsDir, { recursive: true });
  pruneShots();
  const child = deps.spawn(deps.exePath, ['--policy', deps.policyPath, '--shots', deps.shotsDir], {
    cwd: deps.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  state.child = child;
  state.pid = child.pid || null;
  state.ready = null;
  state.rl = readline.createInterface({ input: child.stdout });
  state.rl.on('line', onLine);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    for (const l of String(d).split(/\r?\n/)) {
      if (!l.trim()) continue;
      state.stderr.push(l.trim());
      if (state.stderr.length > 20) state.stderr.shift();
      deps.log(`[hand] ${l.trim()}`);
    }
  });
  child.stdin.on('error', () => {});   // EPIPE after the exe exits is not news
  child.on('error', (e) => { state.stderr.push(`spawn: ${e.code || e.message}`); onExit(child, null, e.code || 'error'); });
  child.on('exit', (code, signal) => onExit(child, code, signal));
  return child;
}

function waitReady(ms) {
  if (state.ready) return Promise.resolve(true);
  if (!state.child) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => { state.readyWaiters = state.readyWaiters.filter((w) => w !== done); resolve(false); }, ms);
    const done = (ok) => { clearTimeout(t); resolve(ok); };
    state.readyWaiters.push(done);
  });
}

/** One request/reply over the pipe. Always resolves to a law-2 row. */
function request(cmd, params = {}, timeoutMs = deps.timeouts.request) {
  const child = state.child;
  if (!child || !child.stdin || child.stdin.destroyed) return Promise.resolve({ ok: false, status: 'error', reason: 'hand.exe not running' });
  // Unique across spawns: hand.exe names a screenshot file after this id, and
  // a per-spawn counter alone would let a later shot overwrite an earlier one.
  const id = `h${deps.now().toString(36)}-${++state.seq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      resolve({ ok: false, status: 'error', reason: `hand.exe did not answer ${cmd} in ${timeoutMs} ms` });
    }, timeoutMs);
    state.pending.set(id, { resolve, timer, cmd });
    try { child.stdin.write(`${JSON.stringify({ ...params, id, cmd })}\n`); } catch (e) {
      clearTimeout(timer);
      state.pending.delete(id);
      resolve({ ok: false, status: 'error', reason: `write to hand.exe failed: ${e.message}` });
    }
  });
}

/** EOF, then up to the shutdown timeout for a clean exit, then kill. */
function shutdown() {
  const child = state.child;
  if (!child) return Promise.resolve({ ok: true, status: 'done', reason: null, running: false });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (how) => { if (settled) return; settled = true; clearTimeout(t); resolve({ ok: true, status: 'done', reason: null, running: false, how }); };
    const t = setTimeout(() => {
      try { child.kill(); } catch {}
      deps.log(`[hand] hand.exe ignored EOF for ${deps.timeouts.shutdown} ms — killed`);
      finish('killed');
    }, deps.timeouts.shutdown);
    child.once('exit', () => finish('eof'));
    try { child.stdin.end(); } catch { /* already closed */ }
    if (child.exitCode != null || child.signalCode != null) finish('eof');
  });
}

/** Tell the exe to let go and forget the holder. Ends the child if it will not answer. */
async function releaseExe() {
  const r = await request('release', {}, deps.timeouts.release);
  state.armed = false;
  state.holder = null;
  state.holderKey = null;
  if (r.ok) return { r, how: null };
  // A stop path that does not answer is not allowed to hang: end the child.
  const down = await shutdown();
  return { r, how: down.how };
}

/* ------------------------------------------------------------------ gates -- */

// Holder-only verbs. Release and status never pass through here.
function holderGate(p) {
  const c = who(p);
  if (c.error) return refused(c.error);
  if (state.arming && state.armingKey !== c.key) return busy(`busy: hand held by ${state.arming}`);
  if (!state.armed || !state.holder) return refused('not armed');
  if (state.holderKey !== c.key) return busy(`busy: hand held by ${state.holder}`);
  if (state.proofRunning) return busy(`busy: hand held by ${state.holder} (proof running)`);
  return null;
}

/* ------------------------------------------------------------- leftovers -- */

// One read-only `notepad-tabs` request: every Notepad window, and in each the
// proof-file tabs (hand-proof-<ts>.txt — Lenny's own tabs are only counted,
// never named). Each proof tab is matched to the ledger by its file name:
//   same-process — the ledger has it 'open' in this very Notepad process (pid
//                  AND process start time equal) and that process is High,
//                  i.e. The Watcher's own elevated instance;
//   elsewhere    — recorded, but in another window or process (Store Notepad
//                  restored it, the pid was reused, Lenny's Medium Notepad,
//                  an 'opening' entry that never got a pid, a closed entry
//                  seen again) — the row's `il` says whether that window is
//                  an elevated one like the Watcher's own;
//   this-run     — the calling run's own entry (`own`), seen open: a tab
//                  Notepad opened after open-notepad gave up on it;
//   unrecorded   — a proof-file tab the ledger has no record of.
// Every 'opening'/'open' entry that a fully read scan sees nowhere is 'gone'
// (closed outside the Watcher); the `own` entry never is (its tab may still be
// on its way). A window read with no tab at all is not a full read. `exclude`
// = the calling run's own runId, when that run speaks for its tab itself;
// `gen` = the cancelGen the caller started under (a release since then = not
// checked).
async function scanLeftovers({ exclude = null, own = null, gen = cancelGen, ownHwnd = null } = {}) {
  const asOf = iso();
  const no = (why) => (lastScan = { checked: false, why, asOf });
  if (cancelGen !== gen) return no('you released The Watcher');
  if (!state.child) return no('The Watcher is not running');
  if (!state.armed) return no('The Watcher was not armed');
  const r = await request('notepad-tabs', {});
  if (cancelGen !== gen) return no('you released The Watcher');
  if (!r.ok) {
    if (r.status === 'locked') return no('the screen was locked');
    if (/^unknown cmd/.test(r.reason || '')) return no("The Watcher's program is older than this bridge");
    if (r.reason === 'not armed') return no('The Watcher was not armed');
    return no(`the Notepad check was refused: ${r.reason}`);
  }
  const wins = Array.isArray(r.windows) ? r.windows.filter((w) => w && typeof w === 'object') : [];
  // Every real Notepad window has a tab: a row with none is a read that failed
  // (hand.cs says so itself since 1.9.44; this also covers an older exe).
  const empty = (w) => !(Array.isArray(w.proofTabs) && w.proofTabs.length) && !(Number(w.otherTabCount) > 0);
  if (wins.some((w) => w.error || empty(w))) return no('a Notepad window could not be read');
  let ledger;
  try { ledger = readLedger(); } catch (e) { return no(`the tab ledger could not be read: ${e.code || e.message}`); }
  const at = iso();
  let changed = false;
  const seen = new Set();
  const leftovers = [];
  for (const w of wins) {
    for (const t of Array.isArray(w.proofTabs) ? w.proofTabs : []) {
      const tabName = t && (t.tabName || proofTabName(t.name));
      if (!tabName) continue;
      const e = ledgerEntryByTab(ledger, tabName);
      if (e && exclude && e.runId === exclude) continue;
      const shared = ownHwnd != null && w.hwnd === ownHwnd;
      const il = w.il ?? null;
      if (!e) {
        leftovers.push({ runId: null, run: null, openedAt: null, tabName, where: 'unrecorded', dirty: !!t.modified, fileChanged: null, closable: false, hwnd: w.hwnd ?? null, pid: w.pid ?? null, il, sharedWithThisRun: shared });
        continue;
      }
      seen.add(e);
      const same = e.state === 'open' && e.pid != null && e.pid === w.pid && e.pidStart != null && w.pidStart != null && String(w.pidStart) === e.pidStart && w.il === 'High';
      const where = own && e.runId === own ? 'this-run' : same ? 'same-process' : 'elsewhere';
      const dirty = !!t.modified || !!e.wrote;
      const disk = e.file ? fileShaOrNull(e.file) : null;
      const fileChanged = !disk || disk !== e.fileSha256;
      const closable = same && !dirty && !fileChanged;
      if (!e.lastSeen || e.lastSeen.where !== where || e.lastSeen.dirty !== dirty) changed = true;
      e.lastSeen = { at, where, dirty };
      leftovers.push({ runId: e.runId, run: e.run, openedAt: e.openedAt, tabName, where, dirty, fileChanged, closable, hwnd: w.hwnd ?? null, pid: w.pid ?? null, il, sharedWithThisRun: shared });
    }
  }
  for (const e of ledger.tabs) {
    if (seen.has(e) || (exclude && e.runId === exclude) || (own && e.runId === own)) continue;
    if (e.state !== 'opening' && e.state !== 'open') continue;
    e.state = 'gone';
    e.closedBy = 'outside the Watcher';
    e.closedAt = at;
    e.lastSeen = { at, where: 'nowhere', dirty: false };
    changed = true;
  }
  const res = { checked: true, leftovers, asOf };
  if (changed) {
    try { writeLedger(ledger); } catch (e) { deps.log(`[hand] tab ledger not written: ${e.code || e.message}`); res.ledgerError = `the tab ledger could not be written: ${e.code || e.message}`; }
  }
  lastScan = res;
  return res;
}

// The cleanup words for one leftover row, in the order Lenny acts on them.
// The file name always rides in brackets, so the web's plain-words pass (which
// renames hand-proof-<ts>.txt) still reads as a sentence.
const ELEVATED = 'an elevated Notepad window — the kind The Watcher opens —';
function leftoverWords(l) {
  const save = l.dirty ? "choose Don't save" : 'no save prompt';
  if (l.where === 'unrecorded') return `a Notepad tab is open on an old proof file The Watcher has no record of opening (${l.tabName}) — it won't touch it`;
  if (l.where === 'this-run') return `this run's own empty file did open after all, in ${l.il === 'High' ? ELEVATED : 'a Notepad window'} (${l.tabName}) — close it; ${save}`;
  const from = fromWords(l);
  if (l.where === 'elsewhere') {
    // Its window is The Watcher's kind (elevated) or the one this run used: the
    // tab is not "in another window", it just can't be proven to be its own.
    if (l.sharedWithThisRun) return `a tab from ${from} is open in The Watcher's own Notepad window, the one this run used (${l.tabName}), but The Watcher can't prove it opened it in that Notepad — it won't close it; close it yourself; ${save}`;
    if (l.il === 'High') return `a tab from ${from} is open in ${ELEVATED} (${l.tabName}), but The Watcher can't prove it opened it in that Notepad — it won't close it; close it yourself; ${save}`;
    return `Notepad reopened a tab from ${from} in another Notepad window (${l.tabName}) — The Watcher won't touch a window it didn't open; close that tab yourself; ${save}`;
  }
  if (l.dirty) return `a tab from ${from} is still open in The Watcher's own Notepad window (${l.tabName}) with text that isn't saved — The Watcher leaves it; close it and choose Don't save, or keep it`;
  if (l.fileChanged) return `a tab from ${from} is still open in The Watcher's own Notepad window (${l.tabName}), but its file changed since The Watcher saved it — The Watcher leaves it`;
  return `a tab from ${from} is still open in The Watcher's own Notepad window (${l.tabName}); nothing was typed in it — close it; no save prompt${l.sharedWithThisRun ? ', so that window stays open' : ''}`;
}

/* ------------------------------------------------------------------ verbs -- */

async function status() {
  const ex = exeState();
  const proven = readProven();
  // The keys as policy.json states them (the exe reads the same file at arm).
  const combo = (k) => (k && Array.isArray(k.mods) && k.key ? [...k.mods, k.key].map((s) => s[0].toUpperCase() + s.slice(1)).join('+') : null);
  let keys = null;
  let policyError = null;
  let input = null;
  try {
    const j = JSON.parse(fs.readFileSync(deps.policyPath, 'utf8'));
    input = j.input && typeof j.input === 'object' ? j.input : null;
    keys = { stop: { ...j.keys.stop, combo: combo(j.keys.stop) }, grant: { ...j.keys.grant, combo: combo(j.keys.grant) } };
  } catch (e) { policyError = `policy.json unreadable: ${e.code || e.message}`; }
  // input:"unattended" needs BOTH a proven 1-3 and Lenny's word in policy.json
  // (plan §3 rule 8); a proven method without his word is "grant key each time".
  const unattendedProved = proven.methods.some((m) => UNATTENDED.has(m));
  const allowed = !!(input && input.unattendedAllowed === true);
  const unattended = unattendedProved && allowed;
  const since = allowed && typeof input.since === 'string' ? input.since : null;
  const inputWords = !proven.methods.length ? 'off' : unattended ? `unattended (Lenny said proven${since ? ` ${since}` : ''})` : 'grant key each time';
  // The ledger's open tabs, read from disk only (no exe call): what the last
  // scan or proof recorded. leftoversAsOf says when a scan last looked.
  let leftovers = [];
  let leftoversError = null;
  try {
    leftovers = readLedger({ setAside: false }).tabs.filter((t) => t.state === 'opening' || t.state === 'open')
      .map((t) => ({ runId: t.runId, run: t.run, openedAt: t.openedAt, tabName: t.tabName, state: t.state, lastSeen: t.lastSeen || null }));
  } catch (e) { leftoversError = `the tab ledger could not be read: ${e.code || e.message}`; }
  return stamp({
    ok: true, status: policyError ? 'partial' : 'done', reason: policyError,
    armed: state.armed, holder: state.holder, running: !!state.child, pid: state.pid,
    exe: { present: ex.present, stale: ex.stale, reason: ex.reason },
    proven: {
      methods: proven.methods, names: proven.methods.map((m) => METHOD_NAMES[m]), at: proven.at,
      // input stays the machine word the web matches ('unattended'); the
      // words Lenny reads ride beside it.
      unattended, unattendedProved, input: !proven.methods.length ? 'off' : unattended ? 'unattended' : 'grant key each time', inputWords,
    },
    unattended: { allowed, since, basis: allowed && typeof input.basis === 'string' ? input.basis : null },
    policy: {
      unattendedAllowed: allowed,
      note: input && typeof input.note === 'string' ? input.note
        : policyError ? 'policy.json unreadable — unattended typing stays off' : 'policy.json has no input block — unattended typing stays off',
    },
    keys, stopKey: keys ? keys.stop.combo : null, grantKey: keys ? keys.grant.combo : null,
    ready: state.ready, lastStop: state.lastStop, lastExit: state.lastExit,
    proofRunning: state.proofRunning,
    lastProof,
    monitors: lastMonitors ? lastMonitors.monitors : null,
    monitorsAsOf: lastMonitors ? lastMonitors.asOf : null,
    leftovers, leftoversAsOf: lastScan ? lastScan.asOf : null, ...(leftoversError ? { leftoversError } : {}),
    recentProofs: recentProofs(5),
  });
}

async function armInner(c) {
  const gen = cancelGen;
  const cancelled = () => cancelGen !== gen;
  const stopped = { ok: false, status: 'stopped', reason: RELEASED_WHILE_ARMING };
  const t = await readToken();
  if (t.elevated !== true) return refused(`not elevated: ${t.il || 'unknown'}`);
  if (cancelled()) return stopped;
  if (state.armed && state.holder) {
    return state.holderKey === c.key ? refused('already armed', { armInfo: state.armInfo }) : busy(`busy: hand held by ${state.holder}`);
  }
  if (!state.child) {
    const ex = await ensureExe();   // a rebuild can take minutes; a release meanwhile wins
    if (!ex.ok) return refused(ex.reason);
    if (cancelled()) return stopped;
    try { startChild(); } catch (e) { return { ok: false, status: 'error', reason: `hand.exe spawn failed: ${e.message}` }; }
    const ok = await waitReady(deps.timeouts.ready);
    if (!ok) {
      const tail = state.stderr.slice(-2).join(' | ') || (state.lastExit && state.lastExit.stderr) || '';
      if (state.child) await shutdown();
      return { ok: false, status: 'error', reason: `hand.exe sent no ready event in ${deps.timeouts.ready} ms${tail ? `: ${tail}` : ''}` };
    }
    if (cancelled()) return stopped;
  }
  const r = await request('arm', {});
  if (cancelled()) {
    // The release reached the exe around the arm: whatever order they landed
    // in, it must end disarmed. A second release is harmless.
    if (r.ok) await releaseExe();
    return stopped;
  }
  if (r.ok) {
    state.armed = true;
    state.holder = c.name;
    state.holderKey = c.key;
    state.armInfo = { ...r };
    if (Array.isArray(r.monitors)) lastMonitors = { monitors: r.monitors, virtual: r.virtual || null, asOf: iso() };
    // Every arm looks for earlier Watcher tabs (read-only). Never fails the arm.
    const scan = await scanLeftovers({ gen });
    if (cancelled()) return stopped;
    return { ...r, leftovers: scan.leftovers || [], leftoversChecked: scan.checked, ...(scan.checked ? {} : { leftoversWhy: scan.why }) };
  }
  return r;   // the exe's own refusals ('stop key taken — not arming', 'locked', …) verbatim
}

async function arm(p = {}) {
  const c = who(p);
  if (c.error) return stamp(refused(c.error));
  if (state.arming) return stamp(busy(`busy: hand held by ${state.arming}`));
  if (state.proofRunning) return stamp(busy(`busy: hand held by ${state.holder || 'the proof'} (proof running)`));
  if (state.leftoverClosing) return stamp(busy(`busy: hand held by ${state.holder} (closing a leftover tab)`));
  state.arming = c.name;
  state.armingKey = c.key;
  try { return await stamp(await armInner(c)); } finally { state.arming = null; state.armingKey = null; }
}

async function disarm(p = {}) {
  if (!state.child && !state.arming) return stamp({ ok: true, status: 'done', reason: null, armed: false, running: false, note: 'hand.exe not running — nothing to disarm' });
  const c = who(p);
  if (c.error) return stamp(refused(c.error));
  const owner = state.holder ? state.holderKey : state.armingKey;
  if (owner && owner !== c.key) return stamp(busy(`busy: hand held by ${state.holder || state.arming}`));
  cancelGen++;
  flushGrantWaiters(false);
  if (!state.child) return stamp({ ok: true, status: 'done', reason: null, armed: false, running: false, note: 'the arm in progress was cancelled — hand.exe never started' });
  const r = await request('disarm', {}, deps.timeouts.release);
  state.armed = false;
  state.holder = null;
  state.holderKey = null;
  const down = await shutdown();   // protocol: EOF on hand.disarm
  return stamp({ ...r, running: false, exit: down.how });
}

/** ALWAYS allowed, from any caller. Never queued behind an act. */
async function release() {
  // First, before any await: an arm or a proof on its way sees this and stops.
  cancelGen++;
  flushGrantWaiters(false);
  if (!state.child) {
    const wasArming = !!state.arming;
    state.armed = false;
    state.holder = null;
    state.holderKey = null;
    return stamp({
      ok: true, status: 'done', reason: null, armed: false, running: false, buttonsUp: true, modifiersUp: true, indicator: 'off',
      note: wasArming ? `hand.exe not running yet — the arm by ${state.arming} is cancelled and will not arm` : 'hand.exe not running — nothing held',
    });
  }
  const { r, how } = await releaseExe();
  if (r.ok) return stamp(r);
  return stamp({ ok: true, status: 'partial', reason: `hand.exe did not confirm release (${r.reason}) — process ended (${how})`, armed: false, running: false });
}

async function screenshotInner(monitor) {
  const r = await request('screenshot', { monitor });
  if (!r.ok) return r;
  const fileId = r.file ? path.basename(r.file) : null;
  let buf;
  try { buf = fs.readFileSync(r.file); } catch (e) { return { ok: false, status: 'error', reason: `screenshot file unreadable: ${e.code || e.message}`, file: r.file, fileId }; }
  const b64 = buf.toString('base64');
  if (b64.length > MAX_SHOT_B64) {
    return refused('screenshot too large for the relay', { file: r.file, fileId, bytes: buf.length, base64Bytes: b64.length, width: r.width, height: r.height });
  }
  return { ...r, fileId, jpegBase64: b64 };
}

async function screenshot(p = {}) {
  const g = holderGate(p);
  if (g) return stamp(g);
  const monitor = Number(p.monitor) || 1;
  return stamp(await screenshotInner(monitor));
}

async function tree(p = {}) {
  const g = holderGate(p);
  if (g) return stamp(g);
  if (!p.target || typeof p.target !== 'object') return stamp(refused('target required ({hwnd} | {pid, any?} | {title})'));
  const depth = Math.max(1, Math.min(6, Number(p.depth) || 3));
  const max = Math.max(1, Math.min(400, Number(p.max) || 400));
  return stamp(await request('tree', { target: p.target, depth, max }));
}

// The act path both the verb and the proof use. The proof calls it directly
// (past the holder gate it already holds); the verb goes through holderGate
// and strips the internal `_timeout` so a wire caller cannot stretch it.
async function actInner(p) {
  const opId = p.opId != null ? String(p.opId) : '';
  if (!opId) return refused('opId required');
  if (receipts.has(opId)) {
    const prior = await receipts.get(opId);
    return { ...prior, repeat: true, note: `opId ${opId} already ran — earlier receipt returned, nothing sent` };
  }
  const action = String(p.action || '');
  if (!action) return refused('action required');
  if (!p.target || typeof p.target !== 'object') return refused('target required ({hwnd, nodeId? | automationId? | name?})');
  // Rule 7: input only for proven methods. Grant-only means one fresh press
  // (≤ 10 s, not yet spent) per input act; it never falls back to blind input.
  let spendsGrant = false;
  if (INPUT_ACTIONS.has(action)) {
    const right = inputRight();
    if (!right.any) return refused(NO_FOREGROUND);
    if (!right.unattended) {
      if (!grantFresh()) {
        return refused(NO_FOREGROUND, {
          grantNeeded: true,
          note: right.unattendedProved
            ? 'unattended typing is off until Lenny says so (policy.json input.unattendedAllowed) — press the grant key, then send this act within 10 s'
            : 'only the grant key is proven — press it, then send this act within 10 s',
        });
      }
      spendsGrant = true;
    }
  }
  if (state.actInFlight) return busy(`busy: hand held by ${state.holder} (act ${state.actInFlight} in flight)`);
  state.actInFlight = opId;
  if (spendsGrant) spendGrant();
  const params = { opId, action, target: p.target };
  if (p.text != null) params.text = String(p.text);
  if (p.keys != null) params.keys = String(p.keys);
  if (p.click && typeof p.click === 'object') params.click = { x: Number(p.click.x), y: Number(p.click.y) };
  const pr = request('act', params, p._timeout || deps.timeouts.request);
  remember(opId, pr);
  try {
    const r = await pr;
    if (preflightOnly(r)) receipts.delete(opId);
    else remember(opId, r);
    return r;
  } finally { state.actInFlight = null; }
}

async function act(p = {}) {
  const g = holderGate(p);
  if (g) return stamp(g);
  const { _timeout, ...clean } = p;
  return stamp(await actInner(clean));
}

/* ------------------------------------------------------ close a leftover -- */

// hand.closeLeftover {tab}: meant for Lenny's tap — no script calls it, it is
// never queued, never retried, carries no opId. The gate is the holder check
// (holderGate), not proof of a tap: any holder may call it, and what it can
// close is bounded by the checks below and the exe's. It closes ONE earlier Watcher tab
// that the ledger proves the Watcher opened, in the Watcher's own Notepad
// process, unmodified, its file unchanged since the Watcher saved it. Node
// checks what it can from the ledger and the disk, scans afresh, and only then
// asks hand.exe, which re-proves all five (name + folder, pid + start, High
// integrity, file hash, unmodified tab equal to disk) before anything moves.
async function closeLeftover(p = {}) {
  const c = who(p);
  if (c.error) return stamp(refused(c.error));
  const g = holderGate(p);
  if (g) return stamp(g);
  if (state.actInFlight) return stamp(busy(`busy: hand held by ${state.holder} (act ${state.actInFlight} in flight)`));
  if (state.leftoverClosing) return stamp(busy(`busy: hand held by ${state.holder} (closing a leftover tab)`));
  const tabName = String(p.tab == null ? '' : p.tab);
  if (!/^hand-proof-[0-9][0-9-]*\.txt$/.test(tabName)) return stamp(refused('refused: not a Watcher proof tab name'));
  let l;
  try { l = readLedger(); } catch (e) { return stamp(refused(`could not read the tab ledger: ${e.code || e.message}`)); }
  const e = ledgerEntryByTab(l, tabName);
  if (!e) return stamp(refused("The Watcher has no record of opening that tab — it won't touch it"));
  if (e.state !== 'open') return stamp(refused(`that tab is not open in the Watcher's record (${e.state})`));
  const file = String(e.file || '');
  const inScratch = !!file && path.resolve(path.dirname(file)).toLowerCase() === path.resolve(deps.scratchDir).toLowerCase();
  if (!inScratch || path.basename(file) !== tabName) return stamp(refused('refused: not mine (the recorded file is not the Watcher\'s own proof file in the scratch folder)'));
  let st = null;
  try { st = fs.lstatSync(file); } catch {}
  if (st && st.isSymbolicLink()) return stamp(refused('refused: not mine (the file is a link)'));
  if (e.wrote) return stamp(refused("it may hold text that isn't saved — The Watcher leaves it"));
  if (e.pid == null || e.pidStart == null) return stamp(refused('not the Notepad it opened (no process record)'));
  if (!st || fileShaOrNull(file) !== e.fileSha256) return stamp(refused('the file changed since the Watcher saved it'));
  state.leftoverClosing = true;
  try {
    const scan = await scanLeftovers({});
    if (!scan.checked) return stamp(refused(`could not check the tab: ${scan.why}`));
    const row = scan.leftovers.find((x) => x.runId === e.runId);
    if (!row) return stamp(refused('that tab is no longer open — nothing to close'));
    if (!row.closable) {
      if (row.where !== 'same-process') return stamp(refused(row.il === 'High' ? "not the Notepad it opened (The Watcher can't prove it opened that tab in this Notepad)" : 'not the Notepad it opened (Notepad reopened it in another window)'));
      if (row.dirty) return stamp(refused('someone typed in it — The Watcher leaves it'));
      return stamp(refused('the file changed since the Watcher saved it'));
    }
    const r = await request('close-leftover', { hwnd: row.hwnd, pid: e.pid, pidStart: e.pidStart, tabName, path: file, sha256: e.fileSha256 });
    if (!r.ok) return stamp(r);   // the exe's own refusal, verbatim
    try { ledgerPatch(e.runId, { state: 'closed', closedBy: 'your tap', closedAt: iso(), lastSeen: { at: iso(), where: 'same-process', dirty: false } }); } catch (err) {
      deps.log(`[hand] tab ledger not written: ${err.code || err.message}`);
    }
    const windowGone = !!r.windowGone;
    return stamp({
      ok: true, status: 'done', reason: null, closed: true, tab: tabName, runId: e.runId, windowGone,
      detail: `closed the tab from ${fromWords(e)} (${tabName}); nothing else was touched${windowGone ? '; its Notepad window closed with it' : ''}`,
      verified: r.verified || null,
    });
  } finally { state.leftoverClosing = false; }
}

/* ------------------------------------------------------------ the proof -- */

// The FIXED script of PROTOCOL.md steps 0-10. Not a model: no step is chosen
// at run time except by the result of the one before. The first failing step
// stops the script and the reply names it.

function tsLabel(ms) {
  const d = new Date(ms);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}
const stripEnd = (s) => String(s == null ? '' : s).replace(/\r?\n$|\r$/, '');   // RichEdit's end-of-document CR
const secs = (ms) => `${Math.round(ms / 100) / 10} s`;   // 2000 -> "2 s", 1500 -> "1.5 s"

function findDoc(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const isDoc = (n) => /Document$/.test(String(n.type || ''));   // 'Document' or 'ControlType.Document'
  return list.find((n) => /RichEdit/i.test(n.className || '') && isDoc(n))
    || list.find(isDoc)
    || list.find((n) => /RichEdit/i.test(n.className || '')) || null;
}

async function proof(p = {}) {
  const c = who(p);
  if (c.error) return stamp(refused(c.error));
  const run = ['full', 'stop', 'terminal', 'locked'].includes(p.run) ? p.run : (p.run == null ? 'full' : null);
  if (!run) return stamp(refused(`unknown proof run ${p.run} (full | stop | terminal | locked)`));
  if (state.proofRunning) return stamp(busy(`busy: hand held by ${state.holder} (proof running)`));
  if (state.leftoverClosing) return stamp(busy(`busy: hand held by ${state.holder} (closing a leftover tab)`));
  if (state.arming) return stamp(busy(`busy: hand held by ${state.arming}`));
  if (state.armed && state.holder && state.holderKey !== c.key) return stamp(busy(`busy: hand held by ${state.holder}`));
  state.proofRunning = true;
  try {
    const out = await proofScript(run, c, p);
    lastProof = { ...out, asOf: iso() };   // kept for hand.status: a reply lost to a dropped socket can still be drawn
    logProof(lastProof);                   // and on disk (proofs.jsonl), so a bridge restart keeps the last ones
    return await stamp(out);
  } finally { state.proofRunning = false; }
}

async function proofScript(run, c, p) {
  const t0 = deps.now();
  const gen0 = cancelGen;
  const ts = tsLabel(t0);
  const stripMonitor = Number(p.monitor) || 2;
  const grantWaitMs = Math.max(1000, Math.min(20_000, Number(p.grantWaitMs) || deps.timeouts.grantWait));
  const steps = [];
  const out = { run, steps, foreground: null, file: null, stopTest: null, refusalTest: null, lockTest: null, sharedWindow: [] };
  const runId = `proof-${ts}`;   // the tab ledger's key for this run's tab (proven.json's run too)
  let k = 0;
  const opId = (n) => `proof-${t0}-${n}-${++k}`;
  const doAct = (n, a, timeout) => actInner({ ...a, opId: opId(n), _timeout: timeout });
  const released = () => cancelGen !== gen0;
  const lastRow = () => steps[steps.length - 1] || {};
  const file = path.join(deps.scratchDir, `hand-proof-${ts}.txt`);
  let fileMade = false;      // step 2 wrote the empty scratch file
  // The hand's own tab, once step 2 found it, plus the script's record of it:
  // wrote = text went in since the last save confirmed on disk; saved = a save
  // in this run went through; closed / closeNote = step 7, 8.5 or the cleanup.
  let tab = null;
  let cleanupTried = false;  // the cleanup acts (stop run 8.4/8.5, or finish) have run
  let cleanupWhy = null;     // why those acts left the tab open, in words

  // The ledger after step 2's first write. A write that fails later never fails
  // a step: it is logged and named in out.ledgerError.
  function ledger(patch) {
    try { ledgerPatch(runId, patch); } catch (e) {
      deps.log(`[hand] tab ledger not written: ${e.code || e.message}`);
      out.ledgerError = `the tab ledger could not be written: ${e.code || e.message}`;
    }
  }
  // Text is about to go in (wrote:true BEFORE the act), or an act that never
  // reached the exe put nothing in (back to false).
  // Once text goes in, the document is unknown until the bridge reads it back.
  function markWrote(v) { tab.wrote = v; if (v) tab.docText = null; ledger({ wrote: v }); }
  // A save confirmed from disk: the file's bytes are the record (sha, size)
  // and nothing unsaved is left in the tab.
  function recordDisk(buf) {
    tab.wrote = false;
    ledger({ fileSha256: sha256Buf(buf), fileBytes: buf.length, wrote: false });
  }
  // After a save whose text the bridge itself read last (tab.docText): poll the
  // file until it holds exactly that text, then record it. Unknown text, or a
  // file that never matches, leaves wrote as it is (never closable later).
  async function confirmDisk() {
    if (tab.docText == null) return false;
    const until = deps.now() + deps.timeouts.saveWait;
    for (;;) {
      let buf = null;
      try { buf = fs.readFileSync(file); } catch {}
      if (buf && stripEnd(buf.toString('utf8').replace(/^\uFEFF/, '')) === stripEnd(tab.docText)) { recordDisk(buf); return true; }
      if (deps.now() >= until) return false;
      await deps.sleep(deps.timeouts.savePoll);
    }
  }

  // Asks for Lenny's press: a `grant-wanted` event the phone shows as "press
  // Ctrl+Alt+Y now (step N, <action>, …)". Every grant wait in the script —
  // inputAct and step 3's method-4 probe — asks through here first.
  function wantGrant(n, action) {
    try { deps.emit({ ev: 'grant-wanted', from: 'bridge', step: n, action, waitMs: grantWaitMs, at: deps.now() }); } catch {}
  }

  // Waits until Lenny's mouse and keyboard have been still for needMs. The
  // exe's selfcheck (read-only, answered even while armed, never queued behind
  // an act) carries idleMs = the age of GetLastInputInfo; it is polled every
  // settlePoll ms, and a `settle` event (at most one a second) tells the phone
  // what the hand waits for. Measured 2026-10-02: the stop run's yield fired
  // 49 ms into typing on the mouse still moving from the Stop-test click, and
  // the cleanup save 90 ms later on the same motion.
  async function awaitQuiet(n, needMs, maxWaitMs) {
    const t1 = deps.now();
    let said = -Infinity;
    for (;;) {
      if (released()) return { ok: false, status: 'stopped', detail: 'released by you while waiting for your mouse and keyboard to be still' };
      if (!state.armed) return { ok: false, status: 'stopped', detail: `the hand was disarmed while waiting for your mouse and keyboard to be still${state.lastStop && state.lastStop.by ? ` (last stop: ${state.lastStop.by})` : ''}` };
      const r = await request('selfcheck', {});
      if (!r.ok) return { ok: false, status: r.status || 'error', detail: `selfcheck: ${r.reason}` };
      if (!Number.isFinite(r.idleMs)) return { ok: false, status: 'error', detail: 'selfcheck carried no idleMs — cannot tell whether you are still' };
      if (r.idleMs >= needMs) return { ok: true, idleMs: r.idleMs, waitedMs: deps.now() - t1 };
      if (deps.now() - t1 >= maxWaitMs) return { ok: false, status: 'refused', idleMs: r.idleMs, detail: `your mouse/keyboard never went quiet for ${secs(needMs)} in ${secs(maxWaitMs)}` };
      if (deps.now() - said >= 1000) {
        said = deps.now();
        try { deps.emit({ ev: 'settle', from: 'bridge', step: n, needMs, idleMs: r.idleMs, at: said }); } catch {}
      }
      await deps.sleep(deps.timeouts.settlePoll);
    }
  }

  // An input act inside the script. Unless unattended input is on (a proven
  // method AND Lenny's word in policy.json), it asks for Lenny's press and
  // waits for it; it never sends the act without one. With `settleMs` it then
  // waits for his mouse and keyboard to be still — after the press, since the
  // press is input too — and emits `typing` (with o.typing as the hint) the
  // moment before the act goes out. A press that went stale (10 s) during a
  // long wait is asked for once more, then the act is not sent. Every answer
  // that never reached the exe carries notSent.
  async function inputAct(n, a, timeout, o = {}) {
    for (let round = 1; ; round++) {
      const grant = !inputRight().unattended;
      if (grant) {
        wantGrant(n, a.action);
        if (!await waitGrant(grantWaitMs)) {
          if (released()) return { ok: false, status: 'stopped', reason: 'released by you while waiting for the grant key', notSent: true };
          return { ok: false, status: 'refused', reason: `grant not pressed within ${grantWaitMs} ms — ${a.action} not sent`, notSent: true };
        }
      }
      if (!o.settleMs) return doAct(n, a, timeout);
      const q = await awaitQuiet(n, o.settleMs, deps.timeouts.settleMax);
      if (!q.ok) return { ok: false, status: q.status, reason: `${q.detail} — ${a.action} not sent`, notSent: true };
      if (grant && !grantFresh()) {
        if (round < 2) continue;
        return { ok: false, status: 'refused', reason: `your grant press went stale (${GRANT_FRESH_MS / 1000} s) twice while waiting for you to be still — ${a.action} not sent`, notSent: true };
      }
      if (o.typing) { try { deps.emit({ ev: 'typing', from: 'bridge', step: n, hint: o.typing, at: deps.now() }); } catch {} }
      const r = await doAct(n, a, timeout);
      return { ...r, settledMs: q.waitedMs };
    }
  }

  // With unattended input on there is no grant press to bring the tab back to
  // the front, so the script takes the foreground itself with the proven
  // method before its input acts (the stop run's 8.2, steps 4 and 6), judged
  // only by re-reading, as in step 3. A miss types nothing.
  async function takeForeground() {
    const m = inputRight().methods.filter((x) => UNATTENDED.has(x)).sort()[0];
    const r = await request('probe-foreground', { hwnd: tab.hwnd, method: m });
    if (!r.ok) return { ok: false, status: r.status, detail: `method ${m} (${METHOD_NAMES[m]}): ${r.reason}` };
    if (!(r.after && r.after.fg && r.after.focusedIn)) return { ok: false, status: 'refused', detail: `method ${m} (${METHOD_NAMES[m]}) did not bring its tab forward this time — typed nothing` };
    return { ok: true, m, detail: `method ${m} (${METHOD_NAMES[m]}) brought its tab forward (re-read)` };
  }

  // A cleanup act (save, close-own-tab): first Lenny's mouse and keyboard must
  // be still for settleCleanup ms; an act a touch still stops (the hand stays
  // armed — a touch is a pause) is settled again and retried once, then given
  // up by name. A release or a disarm is never retried: those mean stop.
  async function cleanupAct(n, what, fn) {
    for (let attempt = 1; ; attempt++) {
      const q = await awaitQuiet(n, deps.timeouts.settleCleanup, deps.timeouts.settleMax);
      if (!q.ok) return { ok: false, status: q.status, detail: `${what} not attempted — ${q.detail}` };
      const r = await fn();
      if (r.ok) return attempt > 1 ? { ...r, detail: `${r.detail}; retried once after a touch stopped it` } : r;
      const touched = r.status === 'stopped' && !released() && state.armed;
      if (!touched) return r;
      if (attempt >= 2) return { ...r, detail: `${r.detail} — stopped by a touch again after waiting for stillness and one retry; gave up` };
    }
  }

  async function shot() {
    if (!state.armed) return null;
    const s = await screenshotInner(stripMonitor);
    return s.file ? { file: s.file, fileId: s.fileId, ok: !!s.ok, ...(s.ok ? {} : { reason: s.reason }) } : { ok: false, reason: s.reason };
  }
  // Runs one step; returns true to continue. A failing step ends the script.
  // A release since the script began ends it before the step runs.
  async function step(n, name, fn, { strip = false } = {}) {
    const s0 = deps.now();
    let r;
    if (released()) r = { ok: false, status: 'stopped', detail: 'released by you — the script stopped before this step' };
    else {
      try { r = await fn(); } catch (e) { r = { ok: false, status: 'error', detail: `threw: ${e.message}` }; }
    }
    const row = { n, name, ok: !!r.ok, detail: r.detail || null, ms: deps.now() - s0 };
    if (r.status) row.status = r.status;
    if (r.shot) row.shot = r.shot;
    else if (strip && row.ok) row.shot = await shot();
    steps.push(row);
    if (!row.ok) {
      out.failedStep = { n, name };
      out.ok = false;
      out.status = ['stopped', 'locked', 'busy', 'refused'].includes(r.status) ? r.status : 'error';
      out.reason = `step ${n} (${name}) failed: ${r.detail || r.reason || 'no detail'}`;
    }
    return row.ok;
  }

  // Step 0 — arm (or confirm the caller's own arm).
  const armed = await step(0, 'arm', async () => {
    let a;
    if (state.armed && state.holderKey === c.key) a = { ok: true, ...state.armInfo, reused: true };
    else a = await armInner(c);
    if (!a.ok) return { ok: false, status: a.status, detail: a.reason };
    const okIl = a.elevated === true || /^High|^System/i.test(String(a.il || ''));
    const mons = Array.isArray(a.monitors) ? a.monitors : [];
    const v = a.virtual || {};
    const detail = `armed${a.reused ? ' (already, by you)' : ''}; stop ${a.stopKey || '?'}, grant ${a.grantKey || '?'}; IL ${a.il || '?'}; ${mons.length} monitor(s) ${mons.map((m) => `${m.index ?? '?'}@(${m.left},${m.top}) ${m.width}x${m.height} ${m.dpi ?? '?'}dpi`).join(', ')}; virtual origin (${v.left},${v.top}); tier mode ${a.tierMode || '?'}; indicator ${a.indicator || '?'}`;
    // A hand that armed wrong is not left armed: it lets go before the step fails.
    if (!okIl) { await releaseExe(); return { ok: false, status: 'refused', detail: `hand.exe is not elevated (IL ${a.il || '?'}) — released; ${detail}` }; }
    if (a.indicator !== 'on') { await releaseExe(); return { ok: false, detail: `indicator not on — released; ${detail}` }; }
    return { ok: true, detail };
  });
  if (!armed) return finish();

  if (run === 'terminal') {
    await step(9, 'type into a terminal is refused by tier', async () => {
      let pid = null;
      let image = null;
      for (const im of ['WindowsTerminal.exe', 'OpenConsole.exe', 'conhost.exe']) {
        const pids = await new Promise((res) => { try { deps.listPids(im, (l) => res(l || [])); } catch { res([]); } });
        if (pids.length) { pid = pids[0]; image = im; break; }
      }
      if (!pid) return { ok: false, detail: 'no Windows Terminal / console window exists to aim at — open one and run again' };
      // {pid, any:true}: Windows Terminal often has several windows, and a
      // plain {pid} is refused 'ambiguous pid: N windows'; any one will do here.
      const tr = await request('tree', { target: { pid, any: true }, depth: 1, max: 5 });
      if (!tr.ok || !tr.root || !tr.root.hwnd) return { ok: false, status: tr.status, detail: `could not find ${image} pid ${pid}'s window: ${tr.reason || 'no root'}` };
      // Straight to the exe, past node's proven/foreground gate (actInner): in
      // the grant-only or input-off state that gate answers NO_FOREGROUND
      // before the exe's tier rule is reached, and the tier rule is what this
      // run shows. Nothing can be typed: hand.cs CmdAct refuses a click-tier
      // target (rule 3) before any focus check, grant or SendInput.
      const a = await request('act', { opId: opId(9), action: 'type', target: { hwnd: tr.root.hwnd }, text: 'hand-tier-test' });
      out.refusalTest = { image, pid, hwnd: tr.root.hwnd, status: a.status, reason: a.reason };
      if (a.ok) return { ok: false, detail: `the act was NOT refused (${image} pid ${pid}) — the tier rule failed` };
      if (/^refused: click tier/.test(a.reason || '')) return { ok: true, detail: `refused before any input: ${a.reason}` };
      return { ok: false, status: a.status, detail: `${a.status === 'refused' ? 'refused, but not by the tier rule' : `answered ${a.status}, not the tier refusal`}: ${a.reason}` };
    }, { strip: true });
    return finish();
  }

  if (run === 'locked') {
    await step(10, 'locked screen refuses every act', async () => {
      const until = deps.now() + deps.timeouts.lockWait;
      let seen = null;
      while (deps.now() < until) {
        if (released()) return { ok: false, status: 'stopped', detail: 'released by you while waiting for the lock' };
        const f = await request('foreground', {});
        if (f.status === 'locked') { seen = f; break; }
        if (!state.child) return { ok: false, detail: 'hand.exe exited while waiting for the lock' };
        await deps.sleep(deps.timeouts.lockPoll);
      }
      if (!seen) return { ok: false, detail: `the screen was not locked within ${Math.round(deps.timeouts.lockWait / 1000)} s — lock it (Win+L) right after tapping` };
      // hwnd 0 is no window: even if the lock lifted this instant, nothing could land.
      const a = await doAct(10, { action: 'invoke', target: { hwnd: 0 } });
      out.lockTest = { foreground: seen.reason, act: { status: a.status, reason: a.reason } };
      if (a.status === 'locked') return { ok: true, detail: `act answered locked (${a.reason}) and did nothing` };
      return { ok: false, status: a.status, detail: `act while locked answered ${a.status}: ${a.reason}` };
    });
    return finish();
  }

  // Steps 1-2 (full) / 2 (stop): a screenshot, then the hand's OWN file and tab.
  if (run === 'full') {
    const ok1 = await step(1, `screenshot of monitor ${stripMonitor}`, async () => {
      const s = await screenshotInner(stripMonitor);
      if (!s.ok) return { ok: false, status: s.status, detail: s.reason };
      const sized = s.width === 1280 && s.height === 720;
      return { ok: sized, detail: `${s.width}x${s.height} JPEG, ${s.bytes} bytes, origin (${s.origin && s.origin.x},${s.origin && s.origin.y}), blacked out ${(s.blackedOut || []).length}`, shot: { file: s.file, fileId: s.fileId, ok: true } };
    });
    if (!ok1) return finish();
  }

  const ok2 = await step(2, 'open its own file in Notepad', async () => {
    fs.mkdirSync(deps.scratchDir, { recursive: true });
    fs.writeFileSync(file, '', { flag: 'wx' });   // never reuse or overwrite a file
    fileMade = true;
    // The ledger first: a tab the Watcher cannot record is a tab it does not open.
    try {
      ledgerAppend({
        runId, run, openedAt: iso(), file, tabName: path.basename(file), state: 'opening',
        hwnd: null, pid: null, pidStart: null, notepadIl: null,
        wrote: false, fileSha256: sha256Buf(Buffer.alloc(0)), fileBytes: 0, closedAt: null, closedBy: null, lastSeen: null,
      });
    } catch (e) { return { ok: false, status: 'error', detail: `could not write the tab ledger: ${e.code || e.message} — Notepad not opened` }; }
    const o = await request('open-notepad', { path: file });
    // A refusal leaves 'opening': the tab may be open, never adopted; the next scan resolves it.
    if (!o.ok) return { ok: false, status: o.status, detail: o.reason };
    if (o.tabName !== path.basename(file)) return { ok: false, detail: `found tab "${o.tabName}", expected "${path.basename(file)}"` };
    const pidStart = o.pidStart != null ? String(o.pidStart) : null;
    tab = { ...o, pidStart, notepadIl: o.notepadIl ?? null, wrote: false, saved: false, closed: false, closeNote: null, docText: '' };
    ledger({ state: 'open', hwnd: o.hwnd ?? null, pid: o.pid ?? null, pidStart, notepadIl: o.notepadIl ?? null });
    // The window's other tabs: an earlier Watcher tab (the ledger knows it), an
    // old proof-file tab it has no record of, or Lenny's (never touched).
    let known = { tabs: [] };
    try { known = readLedger(); } catch {}
    const earlier = [];
    const others = [];
    for (const x of Array.isArray(o.otherTabs) ? o.otherTabs : []) {
      const pn = proofTabName(x);
      const e = pn ? ledgerEntryByTab(known, pn) : null;
      if (e && e.runId !== runId) {
        earlier.push(`an earlier Watcher tab (${pn}, ${RUN_WORDS[e.run] || 'proof'}, ${whenWords(e.openedAt)})`);
        out.sharedWindow.push(e.runId);
      } else if (pn) earlier.push(`a tab on an old proof file The Watcher has no record of opening (${pn})`);
      else others.push(x);
    }
    const same = earlier.length ? `; in the same window: ${earlier.join(', ')} — that window will stay open after this run closes its own tab` : '';
    return { ok: true, detail: `tab "${o.tabName}" in Notepad pid ${o.pid} (hwnd ${o.hwnd}); was minimized: ${!!o.wasMinimized}${same}; will not touch: ${others.length ? others.map((x) => `"${x}"`).join(', ') : 'no other tabs'}` };
  }, { strip: true });
  out.file = { path: file, bytes: null };
  if (!ok2) return finish();

  // The document element, read from UIA once (its nodeId addresses every act).
  let doc = null;
  const findDocStep = async () => {
    const tr = await request('tree', { target: { hwnd: tab.hwnd }, depth: 6, max: 400 });
    if (!tr.ok) return tr;
    doc = findDoc(tr.nodes);
    return doc ? { ok: true } : { ok: false, status: 'error', reason: 'no document element in the Notepad tree' };
  };
  const docTarget = () => ({ hwnd: tab.hwnd, nodeId: doc.id });

  async function saveViaUia(n, a) {
    const e = await doAct(n, { action: 'expand', target: { hwnd: tab.hwnd, name: 'File' } });
    if (!e.ok) return { ok: false, status: e.status, detail: `expand File: ${e.reason}` };
    const s = await doAct(n, { action: 'invoke', target: { hwnd: tab.hwnd, name: 'Save' } });
    if (!s.ok) return { ok: false, status: s.status, detail: `invoke Save: ${s.reason}` };
    return { ok: true, detail: a || 'File → Save via UIA (no keystroke)' };
  }
  async function closeTab() {
    const c2 = await request('close-own-tab', { hwnd: tab.hwnd, tabName: tab.tabName, restoreMinimized: true });
    if (!c2.ok) return { ok: false, status: c2.status, detail: c2.reason };
    tab.closed = true;
    tab.windowGone = !!c2.windowGone;
    tab.wrote = false;
    let buf = null;
    try { buf = fs.readFileSync(file); } catch {}
    ledger({ state: 'closed', closedBy: 'this run', closedAt: iso(), wrote: false, ...(buf ? { fileSha256: sha256Buf(buf), fileBytes: buf.length } : {}) });
    tab.closeNote = `Notepad ${c2.restored ? 're-minimized as it was' : tab.wasMinimized ? 'NOT re-minimized' : 'left as it was (it was not minimized)'}`;
    return { ok: true, detail: `closed its own tab only; ${tab.closeNote}` };
  }
  // Store Notepad writes the file after the Save invoke returns: poll the disk
  // until it holds `want`, and name the wait when it never does.
  async function readSaved(want) {
    const until = deps.now() + deps.timeouts.saveWait;
    let buf = null;
    let err = null;
    for (;;) {
      try { buf = fs.readFileSync(file); err = null; } catch (e) { err = e; }
      const text = buf ? buf.toString('utf8').replace(/^﻿/, '') : '';
      if (buf && text.includes(want)) return { ok: true, buf, text };
      if (deps.now() >= until) {
        return { ok: false, buf, text, detail: err ? `file unreadable ${deps.timeouts.saveWait} ms after save: ${err.code || err.message}` : `the file on disk (${buf.length} bytes) did not hold the line within ${deps.timeouts.saveWait} ms of the save` };
      }
      await deps.sleep(deps.timeouts.savePoll);
    }
  }

  // Step 8.3's verdict on a stopped type: the bridge reads the document back
  // through its own reader, and the step passes only when it holds EXACTLY
  // the characters the Watcher says it sent — count and content. Measured
  // 2026-10-02: a stop run passed as "stopped cleanly" while Notepad held 148
  // of 148 characters with runs replaced by their last char (VK_PACKET
  // characters resolved late, every queued one reading as the latest). The
  // document is re-read every stopReadPoll ms for up to stopRead ms until it
  // is as long as what was typed (Notepad may still be draining its queue);
  // the exe's own read-back (a.prefix) rides along as a second opinion.
  async function stopReadBack(a, long) {
    const waited = Number.isFinite(a.settledMs) ? ` (typing began after ${secs(a.settledMs)} of waiting for you to be still)` : '';
    const exe = a.prefix && typeof a.prefix === 'object' ? a.prefix : null;
    let typed = a.typed == null ? NaN : Number(a.typed);
    if (!Number.isFinite(typed) && exe && exe.typed != null) typed = Number(exe.typed);
    const known = Number.isFinite(typed) && typed >= 0;
    // The stop this run proves is HIS — a touch or the stop key. The exe also
    // answers `stopped` for halts of its own (focus lost mid-input, a modifier
    // held); those carry no `by` and are not a passed stop test.
    const his = a.by === 'human-touch' || a.by === 'stop-key' || /^stopped by you at step \d+$/.test(String(a.reason || ''));
    if (!his) {
      out.stopTest.prefix = { typed: known ? typed : null, docLen: null, exact: null, firstBad: null, exe };
      return { ok: false, status: 'error', detail: `${a.reason} — that stop was the Watcher's own, not your nudge; every key up${waited}` };
    }
    // A stop before the first character tests the yield, not the typing.
    if (known && typed === 0) {
      out.stopTest.prefix = { typed: 0, docLen: null, exact: null, firstBad: null, exe };
      return { ok: false, status: 'error', detail: `${a.reason} — before any character went out, so this run did not test typing; run it again and nudge a moment after "typing — nudge the mouse now" shows${waited}` };
    }
    const verdict = !exe ? ''
      : exe.error ? `; the Watcher's own read-back: could not read: ${exe.error}`
        : `; the Watcher's own read-back: ${exe.exact === true ? 'exact' : exe.exact === false ? `mismatch at char ${exe.firstBad && exe.firstBad.at != null ? exe.firstBad.at : '?'}` : 'not given'}`;
    const until = deps.now() + deps.timeouts.stopRead;
    let r;
    let prevLen = -1;
    for (;;) {
      if (released()) {
        out.stopTest.prefix = { typed, docLen: null, exact: null, firstBad: null, exe };
        return { ok: false, status: 'stopped', detail: `${a.reason}; every key up — released by you while the document was being read back` };
      }
      // Each read is bounded by the same budget as the whole loop, so one
      // stalled UIA read cannot hold 8.3 for the exe's 8 s deadline.
      r = await request('read-text', { hwnd: tab.hwnd, target: docTarget() }, deps.timeouts.stopRead);
      if (!r.ok) break;
      const len = stripEnd(r.text).length;
      // Count known: wait until the document is that long. Unknown: wait
      // until it stops growing (two reads alike).
      if (known ? len >= typed : len === prevLen) break;
      prevLen = len;
      if (deps.now() >= until) break;
      await deps.sleep(deps.timeouts.stopReadPoll);
    }
    if (!r.ok) {
      out.stopTest.prefix = { typed: known ? typed : null, docLen: null, exact: null, firstBad: null, exe };
      return { ok: false, status: r.status || 'error', detail: `${a.reason}; every key up — could not read the document back after the stop: ${r.reason || 'no reason given'}${verdict}` };
    }
    const got = stripEnd(r.text);
    tab.docText = got;   // the last document text the bridge itself read
    const common = (x, y) => { let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++; return i; };
    if (!known) {
      // No count from the Watcher: the content can be compared, the count cannot,
      // and a step that cannot prove both does not pass.
      out.stopTest.prefix = { typed: null, docLen: got.length, exact: null, firstBad: null, exe };
      return { ok: false, status: 'error', detail: `${a.reason}; every key up — but the Watcher did not say how many characters it typed, so the read-back cannot be judged: the document holds ${got.length}, the first ${common(got, long)} of them match the line${verdict}` };
    }
    const want = long.slice(0, typed);
    if (got === want) {
      out.stopTest.prefix = { typed, docLen: got.length, exact: true, firstBad: null, exe };
      return { ok: true, detail: `${a.reason}; every key up; read back exactly: ${typed} typed, ${got.length} in the document${waited}${verdict}` };
    }
    const i = common(got, want);
    const firstBad = { at: i + 1, expected: want.slice(i, i + 16), got: got.slice(i, i + 16) };
    out.stopTest.prefix = { typed, docLen: got.length, exact: false, firstBad, exe };
    return { ok: false, status: 'error', detail: `${a.reason}; every key up — but the document does not hold what was typed: mismatch at char ${i + 1}: typed "${firstBad.expected}", the document has "${firstBad.got}" (${typed} typed, ${got.length} in the document)${verdict}` };
  }

  if (run === 'stop') {
    const okDoc = await step(8.1, 'find the document element', async () => {
      const d = await findDocStep();
      return d.ok ? { ok: true, detail: `node ${doc.id} (${doc.className || doc.type})` } : { ok: false, status: d.status, detail: d.reason };
    });
    if (!okDoc) return finish();
    // The type below needs the foreground: with unattended input on (a proven
    // method AND Lenny's word) the method takes it now, judged by re-reading as
    // in step 3; otherwise the press is waited for inside the act, where the
    // exe spends it on its one SetForegroundWindow.
    const okFg = await step(8.2, 'get the foreground for input', async () => {
      const right = inputRight();
      if (!right.any) return { ok: false, status: 'refused', detail: 'no foreground method is proven — run the full proof first (input stays off until then)' };
      if (!right.unattended) {
        const why = right.unattendedProved
          ? `method ${right.methods.filter((x) => UNATTENDED.has(x)).join(', ')} proved, but unattended typing is off until you say so (policy.json input.unattendedAllowed)`
          : 'grant key only';
        return { ok: true, detail: `${why} — the type below waits up to ${grantWaitMs} ms for your press, then for your mouse and keyboard to be still` };
      }
      return takeForeground();
    });
    if (!okFg) return finish();
    // The line goes out only once Lenny has been still for settleType ms, and
    // the phone says "typing — nudge the mouse now" the moment it does: the
    // stop this run proves is HIS deliberate nudge, not the tail of his tap.
    const long = `${'The Mothership hand is typing one long line so you can nudge the mouse. '.repeat(20)}${ts}`;
    const stopped = await step(8.3, 'nudge the mouse mid-input', async () => {
      markWrote(true);   // before the act: a stopped type may put some of the line in
      const a = await inputAct(8.3, { action: 'type', target: docTarget(), text: long }, deps.timeouts.proof, { settleMs: deps.timeouts.settleType, typing: 'nudge the mouse now' });
      if (a.notSent) { markWrote(false); tab.docText = ''; }   // nothing reached the exe: still the empty document
      out.stopTest = { status: a.status, reason: a.reason, lastStop: state.lastStop };
      if (a.status === 'stopped' && !a.notSent && !released()) return stopReadBack(a, long);
      if (a.ok) return { ok: false, detail: 'typed the whole line — no touch was seen' };
      return { ok: false, status: a.status, detail: a.reason };
    });
    // A failed 8.3 still leaves its own tab written to (tab.wrote): finish()
    // saves and closes it once (cleanupTried is still false here), so a
    // garbled read-back never leaves the tab open or dirty.
    if (!stopped) return finish();
    // Clean up its own tab: save (a dirty tab is never closed), then close it,
    // each after Lenny is still again (cleanupAct settles and retries once).
    const savedOk = await step(8.4, 'save (cleanup)', () => { cleanupTried = true; return cleanupAct(8.4, 'save', () => saveViaUia(8.4)); });
    if (!savedOk) { cleanupWhy = `save failed (${lastRow().detail})`; return finish(); }
    tab.saved = true;
    await confirmDisk();
    const closedOk = await step(8.5, 'close own tab (cleanup)', () => cleanupAct(8.5, 'close', () => closeTab()), { strip: true });
    if (!closedOk) cleanupWhy = `saved, but close failed (${lastRow().detail})`;
    return finish();
  }

  // Step 3 — the foreground probe, methods 1→4, judged only by re-reading. A
  // pass counts only when the window was NOT already in front before the call:
  // a re-read that finds it in front proves nothing if it started there. Once
  // one method has proved itself the window is in front, so the later methods
  // cannot be judged from a background start; they are recorded inconclusive
  // and not run (no needless foreground flip, no needless grant wait).
  const probes = [];
  const ok3 = await step(3, 'foreground probe (methods 1-4)', async () => {
    const proved = [];
    for (const method of [1, 2, 3, 4]) {
      const name = METHOD_NAMES[method];
      if (proved.length) {
        probes.push({ method, name, verdict: 'inconclusive', passed: false, note: `not run — method ${proved[0]} already brought the window forward` });
        continue;
      }
      // Method 4 waits inside the exe for the grant press: ask for it first.
      if (method === 4) wantGrant(3, 'probe-foreground method 4');
      const req = { hwnd: tab.hwnd, method, ...(method === 4 ? { grantWaitMs } : {}) };
      const r = await request('probe-foreground', req, method === 4 ? grantWaitMs + 2000 : deps.timeouts.request);
      if (r.ok) {
        if (r.grantUsed) spendGrant();   // the exe spent that press on this probe
        const startedBehind = !!r.before && r.before.fg === false && r.before.focusedIn !== true;
        const verdict = !r.passed ? 'failed' : startedBehind ? 'passed' : 'inconclusive';
        const row = { method, name, verdict, passed: verdict === 'passed', before: r.before || null, after: r.after || null, conditionHeld: r.conditionHeld || null, spiLockTimeout: r.spiLockTimeout, idleMs: r.idleMs, locked: r.locked, grantUsed: !!r.grantUsed, ms: r.ms };
        if (verdict === 'inconclusive') row.note = `re-read found it in front, but it was already in front before the call (${r.conditionHeld || 'before.fg not false'}) — proves nothing`;
        probes.push(row);
        if (row.passed) proved.push(method);
      } else if (method === 4 && /grant not pressed/.test(r.reason || '')) {
        probes.push({ method, name, verdict: 'failed', passed: false, conditionHeld: null, note: r.reason });
      } else return { ok: false, status: r.status, detail: `method ${method} (${name}): ${r.reason}` };
    }
    const last = probes.find((x) => x.spiLockTimeout != null) || {};
    const list = (v) => probes.filter((x) => x.verdict === v).map((x) => x.method).join(', ') || 'none';
    // Proving a method records it; typing with nobody at the keys also needs
    // Lenny's word in policy.json (plan §3 rule 8).
    const unattendedProved = proved.some((m) => UNATTENDED.has(m));
    const allowed = unattendedAllowed();
    out.foreground = {
      spiLockTimeout: last.spiLockTimeout ?? null, idleMs: last.idleMs ?? null,
      conditionHeld: probes.filter((x) => x.passed).map((x) => `${x.method}: ${x.conditionHeld || 'passed'}`).join('; ') || null,
      methodsProved: proved, unattended: unattendedProved && allowed, unattendedProved, unattendedAllowed: allowed, probes,
    };
    try {
      writeProven({ methods: proved, names: proved.map((m) => METHOD_NAMES[m]), at: new Date(deps.now()).toISOString(), run: `proof-${ts}`, probes });
    } catch (e) { return { ok: false, detail: `could not write proven.json: ${e.message}` }; }
    const input = !proved.length ? 'input stays off; baseline patterns only'
      : out.foreground.unattended ? 'unattended input on for the proved method (your word is in policy.json)'
        : unattendedProved ? 'recorded, but unattended typing stays off until you say so (policy.json input.unattendedAllowed); each input act waits for your grant press'
          : 'grant key only — unattended input stays off; each input act waits for your press';
    return { ok: true, detail: `passed: ${proved.length ? proved.map((m) => `${m} (${METHOD_NAMES[m]})`).join(', ') : 'none'} — ${input}; inconclusive: ${list('inconclusive')}; failed: ${list('failed')}` };
  });
  if (!ok3) return finish();
  const inputProven = out.foreground.methodsProved.length > 0;
  // Unattended: each input step first takes the foreground with the proven
  // method (re-read) and waits for stillness — no press brings the tab back.
  const unattendedNow = !!out.foreground.unattended;
  const settle = unattendedNow ? { settleMs: deps.timeouts.settleType } : {};
  let fgWords = '';
  const grantNote = () => (unattendedNow ? fgWords : ' after your grant press');
  async function frontFirst(what) {
    if (!unattendedNow) return null;
    const f = await takeForeground();
    if (!f.ok) return { ok: false, status: f.status, detail: `before the ${what}: ${f.detail}` };
    fgWords = `; method ${f.m} took the foreground first (re-read), then it waited for your mouse and keyboard to be still`;
    return null;
  }

  // Step 4 — write the line: the pattern path first; input only if proven.
  const line = `${PROOF_LINE} ${ts}`;
  const ok4 = await step(4, 'write the text', async () => {
    const d = await findDocStep();
    if (!d.ok) return { ok: false, status: d.status, detail: d.reason };
    const viaValue = Array.isArray(doc.patterns) && doc.patterns.some((x) => /^Value/i.test(x));
    markWrote(true);
    const base = await doAct(4, { action: viaValue ? 'setvalue' : 'wm_settext', target: docTarget(), text: line });
    if (!base.ok) return { ok: false, status: base.status, detail: `${viaValue ? 'setvalue' : 'wm_settext'}: ${base.reason}` };
    let detail = `baseline ${viaValue ? 'ValuePattern.SetValue' : 'WM_SETTEXT'} done (via ${base.via || '?'})`;
    if (inputProven) {
      const clr = await doAct(4, { action: viaValue ? 'setvalue' : 'wm_settext', target: docTarget(), text: '' });
      if (!clr.ok) return { ok: false, status: clr.status, detail: `clearing before the typed line: ${clr.reason}` };
      const fg = await frontFirst('click');
      if (fg) return fg;
      const c2 = await inputAct(4, { action: 'click', target: docTarget() }, undefined, settle);
      if (!c2.ok) return { ok: false, status: c2.status, detail: `click centre of the text area: ${c2.reason}` };
      const ty = await inputAct(4, { action: 'type', target: docTarget(), text: line });
      if (!ty.ok) return { ok: false, status: ty.status, detail: `type: ${ty.reason}` };
      detail += `; then a visible click + typed line (SendInput, focus-checked${grantNote()})`;
    } else detail += '; no typed line — no foreground method proved';
    return { ok: true, detail };
  }, { strip: true });
  if (!ok4) return finish();

  // Step 5 — TextPattern read-back, exactly.
  const ok5 = await step(5, 'read the text back', async () => {
    const r = await request('read-text', { hwnd: tab.hwnd, target: docTarget() });
    if (!r.ok) return { ok: false, status: r.status, detail: r.reason };
    const got = stripEnd(r.text);
    tab.docText = got;
    if (got !== line) return { ok: false, detail: `readback mismatch: wrote "${line}", read "${got.slice(0, 200)}"` };
    return { ok: true, detail: `read back exactly via ${r.via || '?'}` };
  });
  if (!ok5) return finish();

  // Step 6 — save through UIA (and Ctrl+S only if proven); bytes from disk.
  const ok6 = await step(6, 'save and read the file from disk', async () => {
    const s = await saveViaUia(6);
    if (!s.ok) return s;
    let detail = s.detail;
    let saved = await readSaved(line);
    if (!saved.ok) return { ok: false, detail: `UIA save: ${saved.detail}` };
    tab.saved = true;
    recordDisk(saved.buf);
    if (inputProven) {
      const fg = await frontFirst('Ctrl+S');
      if (fg) return fg;
      const ks = await inputAct(6, { action: 'keys', target: docTarget(), keys: 'ctrl+s' }, undefined, settle);
      if (!ks.ok) return { ok: false, status: ks.status, detail: `ctrl+s: ${ks.reason}` };
      saved = await readSaved(line);
      if (!saved.ok) return { ok: false, detail: `after Ctrl+S: ${saved.detail}` };
      recordDisk(saved.buf);
      detail += `; also Ctrl+S (SendInput, focus-checked${grantNote()})`;
    }
    out.file = { path: file, bytes: saved.buf.length, text: saved.text.slice(0, 400) };
    return { ok: true, detail: `${detail}; ${saved.buf.length} bytes on disk hold the line` };
  }, { strip: true });
  if (!ok6) return finish();

  // Step 7 — close its own tab only; put back what opening it changed.
  await step(7, 'close its own tab', () => closeTab(), { strip: true });
  return finish();

  // The hand's own tab as Notepad shows it NOW — still open? dirty? — read
  // from UIA the way close-own-tab judges it (the window title's leading '*',
  // the TabItem's "Modified."). When it cannot be read (not armed, the exe
  // gone, a refusal) the script's own record answers what it can, and says so.
  async function readTabState() {
    const record = (why) => ({
      open: true, dirty: tab.wrote ? null : false,
      how: `not re-read: ${why}; ${tab.wrote ? 'text went into it after its last confirmed save' : tab.saved ? 'nothing went into it after its last save' : 'nothing was ever written into it'}`,
    });
    if (!state.child) return record('hand.exe is not running');
    // A release is read as not armed even before the exe's own reply lands.
    if (!state.armed || released()) return record('the hand is not armed');
    const tr = await request('tree', { target: { hwnd: tab.hwnd }, depth: 6, max: 400 });
    if (!tr.ok) {
      if (tr.reason === 'window gone') {
        ledger({ state: 'gone', closedBy: 'outside the Watcher', closedAt: iso() });
        return { open: false, dirty: false, how: 'its Notepad window is gone' };
      }
      return record(tr.reason === 'not armed' ? 'the hand is not armed' : tr.reason);
    }
    const title = String((tr.root && tr.root.title) || '');
    const item = (Array.isArray(tr.nodes) ? tr.nodes : []).find((x) => x && sameTabName(tab.tabName, x.name));
    const starred = title.startsWith('*') && title.includes(tab.tabName);
    if (item) return { open: true, dirty: starred || saysModified(item.name), how: `read now: its tab reads "${item.name}"${starred ? `, the window title "${title}"` : ''}` };
    if (starred) return { open: true, dirty: true, how: `read now: the window title reads "${title}"` };
    return { ...record(`its tab was not in the UIA tree read now${tr.truncated ? ' (truncated)' : ''}`), open: null };
  }

  // The cleanup statement every proof reply carries: was the hand's own tab
  // saved and closed, and if not — is it still open, is it dirty, and what
  // Lenny does about it at the desk, in those words. Then what the scan of
  // every Notepad window found of EARLIER Watcher tabs (scanLeftovers). ok =
  // its own part is done (closed, no tab, or its window is gone) AND that scan
  // ran AND found nothing: "nothing of the Watcher's is left open" is said only
  // then, never on the own tab alone.
  async function cleanupReport(why, scan) {
    const sc = scan || { checked: false, why: 'no scan was run' };
    const left = sc.checked ? (sc.leftovers || []) : [];
    const clear = sc.checked && !left.length;
    const tail = !sc.checked ? `could not check for leftovers: ${sc.why}` : left.length ? left.map(leftoverWords).join('; ') : null;
    const extra = { leftovers: left, leftoversChecked: !!sc.checked, ...(sc.checked ? {} : { leftoversWhy: sc.why }) };
    const NONE = 'checked every Notepad window for earlier Watcher tabs: none';
    if (!tab) {
      const late = left.some((l) => l.where === 'this-run');
      const head = late ? 'the hand never got hold of a tab of its own'
        : fileMade
          ? `nothing to clean up — the hand never found a tab of its own; if Notepad shows ${path.basename(file)}, that is the hand's own empty file — close it; no save prompt`
          : 'nothing to clean up — this run opened no Notepad tab';
      return { ok: clear, saved: false, closed: false, tabOpen: false, dirty: false, detail: `${head}; ${tail || NONE}`, ...extra };
    }
    if (tab.closed) {
      const head = `${tab.saved ? 'saved, then closed' : 'closed'} its own tab ${tab.tabName} only`;
      const detail = clear ? `${head} — nothing of the Watcher's is left open; ${NONE}; ${tab.closeNote}` : `${head}; ${tail}; ${tab.closeNote}`;
      return { ok: clear, saved: !!tab.saved, closed: true, tabOpen: false, dirty: false, detail, ...extra };
    }
    const t = await readTabState();
    const where = `Notepad pid ${tab.pid}`;
    const is = t.open === null ? 'may still be open' : 'is still open';
    const words = t.open === false ? `its tab ${tab.tabName} is no longer open in ${where} — nothing to close (${t.how})`
      : t.dirty === true ? `its tab ${tab.tabName} ${is} in ${where} and IS dirty — close it and choose Don't save (${t.how})`
        : t.dirty === false ? `its tab ${tab.tabName} ${is} in ${where} and is NOT dirty — close it; no save prompt (${t.how})`
          : `its tab ${tab.tabName} ${is} in ${where}; whether it is dirty could not be read — close it, and if Notepad asks to save, choose Don't save (${t.how})`;
    // Its own tab still open is the thing left: no "none" there. A window that
    // is gone is its own part done, and says the scan's "none" like a close.
    const after = t.open === false ? `; ${tail || NONE}` : tail ? `; ${tail}` : '';
    return { ok: t.open === false && clear, saved: !!tab.saved, closed: false, tabOpen: t.open, dirty: t.dirty, detail: `${why ? `${why}; ` : ''}${words}${after}`, ...extra };
  }

  // Every run ends here. A run that left its own tab open — a failed step, or
  // a stop — tries to leave Lenny's Notepad as it found it: save (a dirty tab
  // is never closed) and close, each after a settle, retried once after a
  // touch. Never after a release or a disarm — those mean stop acting — and
  // never twice (the stop run's 8.4/8.5 are that attempt). `cleanup` is on
  // every reply, saying in words what is left.
  async function finish() {
    if (out.ok === undefined) { out.ok = true; out.status = 'done'; out.reason = null; }
    let why = cleanupWhy;
    if (tab && !tab.closed && !cleanupTried) {
      if (released()) why = 'not cleaned up — you released the hand, so it stopped acting';
      else if (!state.armed) why = `not cleaned up — the hand is not armed${state.lastStop && state.lastStop.by ? ` (last stop: ${state.lastStop.by})` : ''}`;
      else {
        cleanupTried = true;
        const sv = await cleanupAct('cleanup', 'save', () => saveViaUia('cleanup', 'saved before closing'));
        if (!sv.ok) why = `save failed (${sv.detail})`;
        else {
          tab.saved = true;
          await confirmDisk();
          const cl = await cleanupAct('cleanup', 'close', () => closeTab());
          if (!cl.ok) why = `saved, but close failed (${cl.detail})`;
        }
      }
    }
    // Then every Notepad window, for earlier Watcher tabs (read-only). A run
    // that holds its own tab excludes it — the lines above speak for it; a run
    // whose open-notepad gave up still looks for its own entry, which Notepad
    // may have opened late, and names it (never marked gone: it may still come).
    const scan = await scanLeftovers(tab ? { exclude: runId, gen: gen0, ownHwnd: tab.hwnd } : { own: runId, gen: gen0 });
    out.cleanup = await cleanupReport(why, scan);
    out.ms = deps.now() - t0;
    return out;
  }
}

/* -------------------------------------------------------------- test hook -- */

function _reset() {
  if (state.child) { try { state.child.kill(); } catch {} }
  state = fresh();
  receipts.clear();
  lastProof = null;
  lastMonitors = null;
  lastScan = null;
}

module.exports = {
  configure, settings, status, arm, disarm, release, screenshot, tree, act, proof, closeLeftover, shutdown,
  // exported for tests
  exeState, readProven, inputRight, readLedger, scanLeftovers, leftoverWords, proofTabName, whenWords, INPUT_ACTIONS, NO_FOREGROUND, MAX_SHOT_B64, METHOD_NAMES, GRANT_FRESH_MS, _reset,
  _state: () => state,
};
