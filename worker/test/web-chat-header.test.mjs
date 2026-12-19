// The slim chat header's machine dot and the composer's attachment persistence (2026-10-24).
// Pure web modules, no DOM: the browser half is scripts/chat-header-browser.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machineState } from '../../web/js/chat-look.js';
import { bindComposerDraft, fileRecord, restoreAttachments } from '../../web/js/composer-draft.js';

test('machine dot: the four states the connection dot can be in', () => {
  assert.deepEqual(machineState({ cls: 'dot on', name: 'workstation' }), { k: 'on', word: 'online', machine: 'workstation', label: 'Workstation online' });
  assert.deepEqual(machineState({ cls: 'dot mid', name: 'workstation' }), { k: 'off', word: 'offline', machine: 'workstation', label: 'Workstation offline' });
  assert.deepEqual(machineState({ cls: 'dot ', name: 'workstation · reconnecting…' }), { k: 'wait', word: 'reconnecting', machine: 'workstation', label: 'Reconnecting to workstation' });
  assert.deepEqual(machineState({ cls: 'dot', name: '—' }), { k: 'none', word: 'not connected', machine: 'The machine', label: 'The machine not connected' });
  // "mid" never reads as online even when the name carries a stale suffix
  assert.equal(machineState({ cls: 'dot mid', name: 'laptop · reconnecting…' }).k, 'off');
});

const storage = () => { const data = new Map(); return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k), data }; };
function composer(store, events = new EventTarget()) {
  const input = new EventTarget(); input.value = '';
  input.parentElement = { before() {} };
  input.ownerDocument = { createElement: () => ({ style: {}, remove() {}, addEventListener() {} }) };
  const draft = bindComposerDraft(input, { storage: store, machine: 'workstation', thread: 'operator:forever', events });
  return { input, draft, events };
}
const PATH = 'C:/Users/operator/Documents/mothership-access-hub/bridge/data/uploads/Screenshot_084447.jpg';

test('an uploaded attachment comes back after leaving the page (and a reload) as a real, sendable chip', () => {
  const store = storage();
  let c = composer(store);
  const att = { name: 'Screenshot_084447.jpg', size: 2048, pct: 100, done: true, failed: false, path: PATH };
  c.draft.files([att]);
  c.draft.destroy();
  // the page again (a reload reads the same localStorage record)
  c = composer(store);
  const back = c.draft.savedAttachments();
  assert.equal(back.length, 1);
  assert.equal(back[0].done, true, 'sendable');
  assert.equal(back[0].path, PATH, 'the path the machine saved it under');
  assert.equal(back[0].name, 'Screenshot_084447.jpg');
  assert.equal(back[0].id, att.id, 'same identity');
  // mounting with the restored list writes nothing new
  const before = store.data.get([...store.data.keys()][0]);
  c.draft.files(back);
  assert.equal(JSON.parse(store.data.get([...store.data.keys()][0])).files.length, 1);
  assert.equal(JSON.parse(before).files[0].path, PATH);
});

test('a file still uploading: "uploading" while this page still runs the upload, "lost" after a reload', () => {
  const store = storage();
  const c = composer(store);
  const att = { name: 'big.mov', size: 9e6, pct: 40, done: false, failed: false, path: null };
  c.draft.files([att]);
  const rec = JSON.parse(store.data.get([...store.data.keys()][0])).files[0];
  assert.equal(rec.state, 'uploading');
  assert.equal(rec.path, null);
  // same page (the upload's closure is alive): it waits
  const live = new Set([att.id]);
  assert.equal(restoreAttachments([rec], live)[0].waiting, true);
  // a reload (no live upload): the browser dropped the bytes, the chip says so
  const lost = restoreAttachments([rec], new Set())[0];
  assert.equal(lost.lost, true);
  assert.equal(lost.done, false);
});

test('an upload that finishes after the view left updates the draft, and the new view hears it', () => {
  const store = storage(); const events = new EventTarget();
  const a = composer(store, events);
  const att = { name: 'late.png', size: 10, pct: 10, done: false, failed: false, path: null };
  a.draft.files([att]);
  a.draft.destroy();                         // he left the page mid-upload
  const b = composer(store, events);         // ... and came back
  const restored = b.draft.savedAttachments();
  assert.equal(restored[0].waiting, true, 'still uploading in this page');
  let heard = null;
  b.draft.onFiles((files) => { heard = files; });
  Object.assign(att, { done: true, path: PATH, pct: 100 });
  a.draft.files([att]);                      // the old view's upload finishes
  assert.equal(heard && heard[0].state, 'done');
  assert.equal(heard[0].path, PATH);
  // a dead view can update a record but never add one back
  a.draft.files([att, { name: 'ghost.png', done: true, path: 'x' }]);
  assert.equal(JSON.parse(store.data.get([...store.data.keys()][0])).files.length, 1);
});

test('legacy name-only drafts come back as lost chips, never a fake sendable one; no "Reattach" text line', () => {
  const store = storage();
  const key = `ms_composer:${JSON.stringify(['workstation', 'operator:forever'])}`;
  store.setItem(key, JSON.stringify({ text: 'hi', revision: 'r', files: ['old.jpg'], pending: null }));
  let noteText = null;
  const input = new EventTarget(); input.value = '';
  input.parentElement = { before() {} };
  input.ownerDocument = { createElement: () => { const n = { style: {}, remove() {}, addEventListener() {} }; Object.defineProperty(n, 'textContent', { set(v) { noteText = v; }, get() { return noteText; } }); return n; } };
  const d = bindComposerDraft(input, { storage: store, machine: 'workstation', thread: 'operator:forever', events: new EventTarget() });
  const back = d.savedAttachments();
  assert.equal(back.length, 1);
  assert.equal(back[0].lost, true);
  assert.equal(back[0].done, false);
  assert.ok(!/Reattach/.test(noteText || ''), 'the chips carry it now');
  assert.equal(fileRecord('x.png').state, 'lost');
});

test('a send clears the stored attachments', () => {
  const store = storage(); const c = composer(store);
  c.draft.files([{ name: 'a.png', done: true, path: PATH }]);
  c.input.value = 'look';
  c.draft.begin('look');
  assert.deepEqual(composer(store).draft.savedAttachments(), []);
});
