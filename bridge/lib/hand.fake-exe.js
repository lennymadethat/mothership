#!/usr/bin/env node
// A FAKE hand.exe for lib/hand.test.js and lib/operator/verbs.test.js — a node
// script speaking hand/PROTOCOL.md over stdio so the tests never start the real
// exe and never touch a window. It writes only into the --shots dir it is given
// and into the scratch file the proof created (when "Save" is invoked).
//
// Behaviour is steered by the FAKE_HAND env var (JSON):
//   refuseArm: '<reason>'      arm answers refused with that reason
//   notElevated: true          ready/arm report IL Medium
//   noReady: true              never sends the ready event
//   probePass: [4]             probe-foreground methods that pass (default [4])
//   focusFail: true            input acts answer 'focus check failed, typed nothing'
//   typeStops: true            a type act is stopped by a human touch
//   bigShot: true              screenshot writes a file too big for the relay
//   locked: true               every command but arm/selfcheck/release/disarm answers locked
//   openFail: '<reason>'       open-notepad refuses with that reason
//   ignoreEof: true            stays alive after stdin EOF (tests the kill)
//   slowAct: ms                every act waits this long before answering
//   alreadyFront: true         probe-foreground reports the target already in front BEFORE the call
//   grantEvery: ms             while armed, emit a grant event every ms (Lenny pressing Ctrl+Alt+Y)
//   crashOn: '<cmd>'           exit(3) on receiving that cmd, answering nothing
//   hangOn: '<cmd>'            never answer that cmd
//   slowSave: ms               a UIA Save writes the file this long after answering (Store Notepad)
//   saveNever: true            a UIA Save answers done but never writes the file
//   readBack: '<text>'         read-text answers this instead of the document
//   fgMonitor: 1|2|null        the monitor the screenshot's system foreground sits on (default 1)
//   policyError: '<text>'      the ready event names this policy.json load error (policyLoaded false)
//   terminalReason: '<text>'   an act on the fake terminal (hwnd 999) answers this instead of 'refused: click tier'
//   dirtyTab: true             a save never clears its own tab's "Modified." (close-own-tab then refuses 'tab is dirty (Modified)')
//   bareMatcher: true          open-notepad looks for the EXACT bare file name, as hand.cs did before 2026-10-02 —
//                              it never matches Notepad's "<file>. Unmodified.", so step 2 fails as it did on Workstation
//   idleSeq: [0, 300, 2500]    selfcheck's idleMs, one value per call, the last one repeating (default 60000:
//                              Lenny's mouse and keyboard long still) — drives lib/hand.js awaitQuiet
//   stopCleanup: n             the first n 'expand' acts (the save's "expand File") answer 'stopped by you at
//                              step 3', as a touch would (2026-10-02: the cleanup save stopped on a moving mouse)
//   stopClose: n               the first n close-own-tab answer 'stopped by you at step 3'
//   typeStopsAfter: '<text>'   with typeStops, that much of the line landed before the stop (the tab is then dirty);
//                              the stopped reply carries typed = its length, prefix {typed, matched, exact, firstBad}
//                              read back from the document, keys {scan, unicode, enter, tab} and layout, as hand.cs
//   typeGarble: '<text>'       with typeStops, what lands in the document for the stopped type INSTEAD of the sent
//                              prefix (padded with its last char / cut to the prefix's length) — the 2026-10-02 garble:
//                              count kept, characters substituted; the reply's prefix then says exact:false + firstBad
//   readTextFails: '<reason>'  read-text answers ok:false status 'error' with that reason
//   preTabs: [{file, modified}] tabs already in window 4242 at start (an earlier run's leftover tab, by file name)
//   pidStart: '<decimal>'      open-notepad's pidStart (FILETIME ticks, a decimal string; default "133000000000000000")
//   pidStartNow: '<decimal>'   the start time notepad-tabs / close-leftover read for pid 777 NOW (default pidStart) —
//                              a different value is pid 777 reused by a new process
//   notepadIl: '<level>'       window 4242's integrity level (open-notepad's notepadIl, notepad-tabs' il; default "High")
//   elsewhere: [{file, modified}]  a second Notepad window 5151 (pid 888, Medium) holding these tabs — Store Notepad
//                              restoring a session into another process
//   tabsUnreadable: true       notepad-tabs reports window 4242's tabs unreadable (row error, no proofTabs)
//   tabsEmpty: true            notepad-tabs reports window 4242 with NO tabs and no error — an older exe's
//                              answer when the XAML tree was not ready (every real Notepad window has a tab)
//   probeFailAfter: n          after n probe-foreground calls, every later one leaves the window behind
//                              (after.fg false) — something took the foreground after step 3
//   goneWindow: true           after open-notepad, window 4242 vanishes: tree answers 'window gone', notepad-tabs
//                              omits it, close-own-tab answers 'tab not found'
//
// notepad-tabs and close-leftover follow hand.cs: notepad-tabs is read-only and names only proof-file tabs
// (hand-proof-<ts>.txt), counting the rest; close-leftover re-checks, in order, the proof name, the window and
// its pid, the pid's start time, High integrity, the file's sha256, then the tab (present, not "Modified.").
//
// Notepad's tabs are named the way Store Notepad 11.2607 names its TabItems:
// "<file>. Unmodified." / "<file>. Modified." (measured 2026-10-02). The fake
// models the rarer window case — its tab lands in a pre-existing, minimized
// window that holds one of Lenny's tabs — so otherTabs and the re-minimize stay
// covered; the real hand's Notepad is normally its own elevated instance.
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const cfg = (() => { try { return JSON.parse(process.env.FAKE_HAND || '{}'); } catch { return {}; } })();
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const shots = arg('--shots');
const il = cfg.notElevated ? 'Medium' : 'High';

let armed = false;
let grantTimer = null;
let actSeq = 0;
let selfchecks = 0;
let probes = 0;
let expandStops = cfg.stopCleanup || 0;
let closeStops = cfg.stopClose || 0;
let openPath = null;
let docText = '';
// Notepad window 4242's tabs. Lenny's unsaved tab is there before the hand's
// (and any preTabs: an earlier run's tab, left open).
const tabs = [{ file: 'someone else.txt', modified: true }, ...(Array.isArray(cfg.preTabs) ? cfg.preTabs : []).map((t) => ({ file: path.basename(String(t.file)), modified: !!t.modified }))];
const elsewhere = (Array.isArray(cfg.elsewhere) ? cfg.elsewhere : []).map((t) => ({ file: path.basename(String(t.file)), modified: !!t.modified }));
const PID_START = cfg.pidStart || '133000000000000000';
const startNow = () => cfg.pidStartNow || PID_START;
const NOTEPAD_IL = cfg.notepadIl || 'High';
let gone = false;   // goneWindow: window 4242 vanished after open-notepad
let ownTab = null;
const tabUia = (t) => `${t.file}. ${t.modified ? 'Modified' : 'Unmodified'}.`;
// hand.cs SameTabName: after a leading '*', ' ' or '●', `have` equals tabName,
// or starts with it followed at once by '.', ' ' or ','.
function sameTabName(tabName, have) {
  if (!tabName || have == null) return false;
  const t = String(have).replace(/^[* \u25CF]+/, '');
  if (t === tabName) return true;
  if (t.length <= tabName.length || !t.startsWith(tabName)) return false;
  const next = t[tabName.length];
  if (next === ' ' || next === ',') return true;
  // '.' only as Notepad's ". Unmodified." / ". Modified." separator \u2014 never "<file>.bak".
  return next === '.' && (t.length === tabName.length + 1 || t[tabName.length + 1] === ' ');
}
// hand.cs TabSaysModified.
const saysModified = (n) => /Modified\.$/i.test(n) && !/Unmodified\.$/i.test(n);
// hand.cs ProofName / ProofTabName.
const PROOF_NAME = /^hand-proof-[0-9][0-9-]*\.txt$/i;
function proofTabName(raw) {
  const t = String(raw).replace(/^[* \u25CF]+/, '');
  const i = t.toLowerCase().indexOf('.txt');
  if (i < 0) return null;
  const cut = t.slice(0, i + 4);
  return PROOF_NAME.test(cut) && sameTabName(cut, raw) ? cut : null;
}
const sha256Hex = (file) => require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function notepadRow(hwnd, pid, pidStart, il, minimized, list) {
  const proofTabs = [];
  let otherTabCount = 0;
  for (const t of list) {
    const raw = tabUia(t);
    const tabName = proofTabName(raw);
    if (tabName) proofTabs.push({ name: raw, tabName, modified: saysModified(raw), own: t === ownTab });
    else otherTabCount++;
  }
  return { hwnd, pid, pidStart, il, minimized, proofTabs, otherTabCount };
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const ok = (id, extra) => out({ id, ok: true, status: 'done', reason: null, ...extra });
const no = (id, reason, status = 'refused') => out({ id, ok: false, status, reason });
// A human touch mid-command, as hand.cs answers it: the stopped event, then the reply.
const touched = (id, extra) => {
  out({ ev: 'stopped', by: 'human-touch', step: 3, at: Date.now() });
  return out({ id, ok: false, status: 'stopped', reason: 'stopped by you at step 3', ...extra });
};
// hand.cs's stop read-back: of the `sent` characters, the longest prefix the
// document holds, and — when that is not all of them — the first bad char with
// up to 16 typed vs the up-to-16 that follow the matched prefix in the document.
function prefixOf(sent, doc) {
  let n = 0;
  while (n < sent.length && doc.includes(sent.slice(0, n + 1))) n++;
  if (n === sent.length) return { typed: sent.length, matched: n, exact: true, firstBad: null };
  const at = doc.indexOf(sent.slice(0, n));
  return { typed: sent.length, matched: n, exact: false, firstBad: { at: n + 1, expected: sent.slice(n, n + 16), got: doc.slice(at + n, at + n + 16) } };
}
const LAYOUT = '04090409';   // US English, as GetKeyboardLayout reads on Workstation
const idleNow = () => {
  const seq = Array.isArray(cfg.idleSeq) && cfg.idleSeq.length ? cfg.idleSeq : [60000];
  return seq[Math.min(selfchecks++, seq.length - 1)];
};

if (!cfg.noReady) out({ ev: 'ready', il, elevated: !cfg.notElevated, desktop: 'Default', pid: process.pid, policyLoaded: !cfg.policyError, policyError: cfg.policyError || null });

const MONITORS = [
  { index: 1, left: 0, top: 0, width: 1920, height: 1080, dpi: 96, primary: true, device: 'DISPLAY1' },
  { index: 2, left: -1920, top: 4, width: 1920, height: 1080, dpi: 96, primary: false, device: 'DISPLAY2' },
];
const DOC = { id: 'n7', parent: 'n1', type: 'Document', name: 'Text editor', automationId: '', className: 'RichEditD2DPT', patterns: ['Value', 'Text'], enabled: true, focused: false, isPassword: false, offscreen: false };
// A minimal valid JPEG: SOI, an APP0 marker, EOI.
const TINY_JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

async function handle(m) {
  const { id, cmd } = m;
  if (cfg.crashOn === cmd) process.exit(3);
  if (cfg.hangOn === cmd) return;
  if (cfg.locked && !['arm', 'selfcheck', 'release', 'disarm'].includes(cmd)) return no(id, 'locked', 'locked');
  switch (cmd) {
    case 'selfcheck': return ok(id, { il, elevated: !cfg.notElevated, desktop: 'Default', locked: false, monitors: MONITORS, idleMs: idleNow(), policyLoaded: true, uia: true, armed });
    case 'arm':
      if (cfg.refuseArm) return no(id, cfg.refuseArm);
      if (armed) return no(id, 'already armed');
      armed = true;
      if (cfg.grantEvery && !grantTimer) grantTimer = setInterval(() => { if (armed) out({ ev: 'grant', at: Date.now() }); }, cfg.grantEvery);
      out({ ev: 'state', armed: true, indicator: 'on' });
      return ok(id, { armed: true, stopKey: 'Ctrl+Alt+Pause', grantKey: 'Ctrl+Alt+Y', il, elevated: !cfg.notElevated, tierMode: 'full', monitors: MONITORS, virtual: { left: -1920, top: 0, width: 3840, height: 1084 }, indicator: 'on' });
    case 'disarm':
    case 'release':
      armed = false;
      out({ ev: 'stopped', by: 'release', step: null, at: Date.now() });
      out({ ev: 'state', armed: false, indicator: 'off' });
      return ok(id, { armed: false, indicator: 'off', buttonsUp: true, modifiersUp: true });
    default: break;
  }
  if (!armed) return no(id, 'not armed');
  switch (cmd) {
    case 'foreground': return ok(id, { hwnd: 1, pid: 1, exe: 'explorer.exe', title: 'x', tier: 'full' });
    case 'screenshot': {
      if (![1, 2].includes(m.monitor)) return no(id, 'no such monitor');
      const file = path.join(shots, `${id}.jpg`);
      fs.writeFileSync(file, cfg.bigShot ? Buffer.alloc(600 * 1024, 7) : TINY_JPEG);
      // The SYSTEM foreground, as hand.cs reports it: hwnd + rect + the monitor its centre is on.
      const fm = 'fgMonitor' in cfg ? cfg.fgMonitor : 1;
      const on = fm ? MONITORS[fm - 1] : null;
      const rect = on ? { l: on.left + 100, t: on.top + 100, w: 800, h: 600 } : { l: -32000, t: -32000, w: 160, h: 28 };
      const foreground = { hwnd: 31337, pid: 1, exe: 'explorer.exe', title: 'x', tier: 'full', rect, monitor: fm || null };
      return ok(id, { file, bytes: fs.statSync(file).size, width: 1280, height: 720, scale: 1.5, origin: { x: MONITORS[m.monitor - 1].left, y: MONITORS[m.monitor - 1].top }, monitor: m.monitor, foreground, blackedOut: [], ms: 3 });
    }
    case 'tree':
      // A pid target stands for Windows Terminal with two windows: plain {pid}
      // is ambiguous, as in hand.cs; {pid, any:true} takes the topmost one.
      if (m.target && m.target.pid) {
        if (m.target.any !== true) return no(id, 'ambiguous pid: 2 windows');
        return ok(id, { root: { hwnd: 999, pid: m.target.pid, exe: 'WindowsTerminal.exe', title: 'Terminal', tier: 'click' }, nodes: [], truncated: false, ms: 2 });
      }
      if (gone && m.target && m.target.hwnd === 4242) return no(id, 'window gone');
      // Notepad 4242's tree: the document, the File menu and the TabView with
      // every tab by its raw TabItem name; the title is the hand's own tab's,
      // with Notepad's leading '*' while it is modified.
      return ok(id, {
        root: { hwnd: m.target.hwnd, pid: 777, exe: 'Notepad.exe', title: ownTab ? `${ownTab.modified ? '*' : ''}${ownTab.file} - Notepad` : 'Notepad', tier: 'full' },
        nodes: [{ id: 'n1', parent: null, type: 'Window', name: 'Notepad', className: 'Notepad' }, DOC, { id: 'n9', parent: 'n1', type: 'MenuItem', name: 'File' },
          { id: 'n3', parent: 'n1', type: 'Tab', name: 'Tabs' }, ...tabs.map((t, i) => ({ id: `t${i}`, parent: 'n3', type: 'TabItem', name: tabUia(t), className: 'ListViewItem' }))],
        truncated: false, ms: 4,
      });
    case 'probe-foreground': {
      probes++;
      const pass = (cfg.probePass || [4]).includes(m.method) && !(cfg.probeFailAfter != null && probes > cfg.probeFailAfter);
      if (m.method === 4 && !pass) return no(id, `grant not pressed within ${m.grantWaitMs || 20000} ms`);
      const front = !!cfg.alreadyFront;
      return ok(id, { method: m.method, name: `m${m.method}`, passed: pass, before: { fg: front, focusedIn: front }, after: { fg: pass, focusedIn: pass }, spiLockTimeout: 2147483647, idleMs: 1200, locked: false, grantUsed: m.method === 4, conditionHeld: front ? 'the target was already the foreground window' : pass ? 'received the last input event (grant key)' : null, ms: 5 });
    }
    case 'open-notepad': {
      if (cfg.openFail) return no(id, cfg.openFail);
      if (!fs.existsSync(m.path)) return no(id, 'file missing');
      const file = path.basename(m.path);
      const there = tabs.find((t) => sameTabName(file, tabUia(t)));
      if (there) return no(id, `tab already exists: ${tabUia(there)}`);
      const t = { file, modified: false };
      tabs.push(t);
      const names = tabs.map(tabUia);
      const hit = cfg.bareMatcher ? names.find((n) => n === file) : names.find((n) => sameTabName(file, n));
      if (!hit) return no(id, 'notepad did not open the tab in 5 s');   // the tab is open, never adopted
      ownTab = t;
      openPath = m.path;
      docText = '';   // a new tab holds its new, empty file
      if (cfg.goneWindow) gone = true;
      return ok(id, { hwnd: 4242, pid: 777, pidStart: PID_START, notepadIl: NOTEPAD_IL, exe: 'Notepad.exe', tabName: file, tabUiaName: hit, newWindow: false, wasMinimized: true, otherTabs: names.filter((n) => !sameTabName(file, n)), ms: 30 });
    }
    case 'read-text':
      if (cfg.readTextFails) return no(id, cfg.readTextFails, 'error');
      return ok(id, { text: `${cfg.readBack != null ? cfg.readBack : docText}\r`, via: 'TextPattern', ms: 2 });
    case 'close-own-tab': {
      // As hand.cs: only its own tab (SameTabName on the recorded name), never while it reads "Modified.".
      if (!ownTab || m.hwnd !== 4242 || !sameTabName(ownTab.file, m.tabName)) return no(id, 'that is not my tab');
      if (closeStops > 0) { closeStops--; return touched(id); }
      if (gone) return no(id, 'tab not found');
      const i = tabs.findIndex((t) => sameTabName(ownTab.file, tabUia(t)));
      if (i < 0) return no(id, 'tab not found');
      const name = tabUia(tabs[i]);
      if (saysModified(name)) return no(id, 'tab is dirty (Modified)');
      tabs.splice(i, 1);
      ownTab = null;
      return ok(id, { closed: true, restored: !!m.restoreMinimized, windowGone: false, tabUiaName: name });
    }
    case 'notepad-tabs': {
      // Read-only: no select, no invoke, no focus change.
      const windows = [];
      if (!gone) {
        const row = notepadRow(4242, 777, startNow(), NOTEPAD_IL, true, tabs);
        if (cfg.tabsUnreadable) { row.proofTabs = []; row.error = 'tabs unreadable: UIA timeout'; }
        if (cfg.tabsEmpty) { row.proofTabs = []; row.otherTabCount = 0; }
        windows.push(row);
      }
      if (elsewhere.length) windows.push(notepadRow(5151, 888, '133000000000000999', 'Medium', false, elsewhere));
      return ok(id, { windows, ms: 3 });
    }
    case 'close-leftover': {
      // hand.cs order: name, window + pid, pid start, integrity, file hash, then the tab itself.
      const file = String(m.path || '');
      if (!path.isAbsolute(file) || !PROOF_NAME.test(path.basename(file)) || path.basename(file) !== m.tabName) {
        return no(id, 'refused: not mine (close-leftover closes only the Watcher\'s own proof file, hand-proof-<ts>.txt)');
      }
      if (!fs.existsSync(file)) return no(id, 'file missing');
      const win = m.hwnd === 4242 && !gone ? { pid: 777, start: startNow(), il: NOTEPAD_IL, list: tabs }
        : m.hwnd === 5151 && elsewhere.length ? { pid: 888, start: '133000000000000999', il: 'Medium', list: elsewhere } : null;
      if (!win) return no(id, 'not the Notepad it opened (window gone)');
      if (win.pid !== m.pid || !m.pidStart || win.start !== String(m.pidStart)) return no(id, 'not the Notepad it opened (pid/start differ)');
      if (win.il !== 'High') return no(id, `that Notepad is not the Watcher's (integrity ${win.il || 'unreadable'})`);
      if (sha256Hex(file) !== m.sha256) return no(id, 'the file changed since the Watcher saved it');
      const i = win.list.findIndex((t) => sameTabName(m.tabName, tabUia(t)));
      if (i < 0) return no(id, 'tab not found');
      const name = tabUia(win.list[i]);
      if (saysModified(name)) return no(id, 'tab is dirty (Modified)');
      win.list.splice(i, 1);
      return ok(id, { closed: true, windowGone: false, tabUiaName: name, verified: { how: 'TabItem re-read after Invoke on its close button', readback: 'tab gone' } });
    }
    case 'act': {
      actSeq++;
      if (cfg.slowAct) await new Promise((r) => setTimeout(r, cfg.slowAct));
      const a = m.action;
      // hwnd 999 is the fake Windows Terminal: click tier. As in hand.cs CmdAct
      // (rule 3), anything but click/scroll there is refused before the focus
      // check — whatever the grant or proven state, and before focusFail.
      if (m.target && m.target.hwnd === 999 && a !== 'click' && a !== 'scroll') return no(id, cfg.terminalReason || 'refused: click tier');
      if (['click', 'type', 'keys', 'scroll'].includes(a)) {
        if (cfg.focusFail) return no(id, 'refused: focus check failed, typed nothing');
        if (a === 'type' && cfg.typeStops) {
          const sent = cfg.typeStopsAfter || '';
          let landed = sent;
          if (cfg.typeGarble != null && sent) {
            const g = String(cfg.typeGarble);
            landed = (g.length >= sent.length ? g : g + (g.slice(-1) || ' ').repeat(sent.length - g.length)).slice(0, sent.length);
          }
          if (landed) { docText += landed; if (ownTab) ownTab.modified = true; }
          const fields = {
            typed: sent.length, prefix: prefixOf(sent, docText),
            keys: { scan: sent.length, unicode: 0, enter: 0, tab: 0 }, layout: LAYOUT,
            verified: { how: 'TextPattern read back after the stop', readback: docText },
          };
          // typeStopsBy 'focus': the exe's OWN halt (focus lost mid-input) — status
          // stopped, no `by`, no stopped event, the hand stays armed (hand.cs FocusFail).
          if (cfg.typeStopsBy === 'focus') return out({ id, ok: false, status: 'stopped', reason: `focus lost mid-input after ${sent.length} units — stopped`, ...fields });
          return touched(id, fields);
        }
      }
      if (a === 'expand' && expandStops > 0) { expandStops--; return touched(id); }
      if (a === 'setvalue' || a === 'wm_settext') { docText = m.text || ''; if (ownTab) ownTab.modified = true; }
      if (a === 'type') { docText += m.text || ''; if (ownTab) ownTab.modified = true; }
      if ((a === 'invoke' && m.target.name === 'Save') || (a === 'keys' && m.keys === 'ctrl+s')) {
        const p = openPath;
        const text = docText;
        const tab = ownTab;
        // Notepad flips its tab back to "Unmodified." once the file is written.
        const save = () => { fs.writeFileSync(p, text); if (tab && !cfg.dirtyTab) tab.modified = false; };
        if (p && !cfg.saveNever) {
          if (cfg.slowSave && a === 'invoke') setTimeout(save, cfg.slowSave);
          else save();
        }
      }
      const typeInfo = a === 'type' ? { keys: { scan: String(m.text || '').length, unicode: 0, enter: 0, tab: 0 }, layout: LAYOUT } : {};
      return ok(id, { done: true, action: a, via: ['click', 'type', 'keys', 'scroll'].includes(a) ? 'input' : 'uia', verified: { how: 'fake', readback: docText }, ...typeInfo, seq: actSeq, ms: 1 });
    }
    default: return no(id, `unknown cmd ${cmd}`, 'error');
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (l) => {
  let m;
  try { m = JSON.parse(l); } catch { return process.stderr.write(`bad line: ${l}\n`); }
  handle(m);
});
rl.on('close', () => {
  if (grantTimer) clearInterval(grantTimer);
  out({ ev: 'stopped', by: 'eof', step: null, at: Date.now() });
  if (cfg.ignoreEof) { setInterval(() => {}, 1000); return; }
  process.exit(0);
});
