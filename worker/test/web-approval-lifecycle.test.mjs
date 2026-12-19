import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInboxStore } from '../../web/js/supercarl-store.js';
import { isDecisionNotification, ordinaryNotifications } from '../../web/js/decision-notifications.js';

const storage = () => {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
};
const notice = (status, id = 'decision-1') => ({
  id, kind: 'decision', status, at: Date.now() - 180000,
  source: { type: 'card', key: 'session-0x8o', name: '3D LOFT' },
  action: { proposedAction: 'Open the session picker', whyNeeded: 'Lenny chooses the chats.' },
  summary: 'Pick the chats to show.', canProceed: true,
});

test('an answer or dismissal on another device clears the waiting and red counts after sync', () => {
  const store = createInboxStore({ storage: storage() });
  const machine = 'workstation';
  store.applyServer({ ok: true, waiting: 1, notices: [notice('pending')] }, { machine });
  assert.equal(store.getSnapshot().waitingCount, 1);
  assert.equal(store.getSnapshot().unseenCount, 1);
  store.applyServer({ ok: true, waiting: 0, notices: [notice('answered')] }, { machine });
  assert.equal(store.getSnapshot().waitingCount, 0);
  assert.equal(store.getSnapshot().unseenCount, 0);
  store.applyServer({ ok: true, waiting: 1, notices: [notice('pending', 'decision-2')] }, { machine });
  assert.equal(store.getSnapshot().waitingCount, 1);
  store.applyServer({ ok: true, waiting: 0, notices: [notice('dismissed', 'decision-2')] }, { machine });
  assert.equal(store.getSnapshot().waitingCount, 0);
  assert.equal(store.getSnapshot().unseenCount, 0);
});

test('a newer Carl question replaces the older one, then the answer clears both', () => {
  const store = createInboxStore({ storage: storage() });
  const old = notice('pending', 'old-picker');
  const newer = { ...notice('pending', 'new-picker'), action: { proposedAction: 'Add the empty picker fix to the builder queue' } };
  store.applyServer({ ok: true, waiting: 2, notices: [old, newer] }, { machine: 'workstation' });
  assert.equal(store.getSnapshot().waitingCount, 2);
  store.applyServer({ ok: true, waiting: 1, notices: [{ ...old, status: 'expired' }, newer] }, { machine: 'workstation' });
  assert.equal(store.getSnapshot().waitingCount, 1);
  store.applyServer({ ok: true, waiting: 0, notices: [{ ...old, status: 'expired' }, { ...newer, status: 'answered' }] }, { machine: 'workstation' });
  assert.equal(store.getSnapshot().waitingCount, 0);
  assert.equal(store.getSnapshot().unseenCount, 0);
});

test('Carl decisions use the Session inbox, never the ordinary Notifications bell', () => {
  const decision = { sc: { id: 'old-picker', kind: 'decision' }, title: 'Carl asks' };
  const regular = { title: 'A file is ready' };
  assert.equal(isDecisionNotification(decision), true);
  assert.deepEqual(ordinaryNotifications([decision, regular]), [regular]);
  assert.deepEqual(ordinaryNotifications([{ supercarl: { kind: 'decision' } }, regular]), [regular]);
});
