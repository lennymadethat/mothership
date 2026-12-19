'use strict';
// card.model's rules (lib/fleet/card-model.js). setProvider is a fake that
// mimics session.setprovider's answer; no card, runner or session is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCardModel } = require('./card-model.js');

const PROVIDERS = { anthropic: {}, codex: {}, openai: {}, grok: {}, antigravity: {} };
const MENUS = { anthropic: ['claude-opus-5-5', 'claude-sonnet-5'], codex: ['gpt-6-astra'], grok: ['grok-4.7'] };

function rig(card = {}) {
  const cards = { 'fleet-x': { provider: 'anthropic', model: 'claude-sonnet-5', effort: 'low', ...card } };
  const sent = [];
  const rows = [];
  const set = createCardModel({
    getCard: (k) => cards[k] || null,
    isBusy: (k) => !!(cards[k] && cards[k].busy),
    providers: PROVIDERS,
    defaultProvider: 'codex',
    oplog: { record: (e, r) => rows.push({ e, r }) },
    // session.setprovider: a model off the brain's menu is dropped (null).
    setProvider: async (m) => {
      sent.push(m);
      const c = cards[m.key];
      c.provider = m.provider;
      if (m.model !== undefined) c.model = m.model && (MENUS[m.provider] || []).includes(m.model) ? m.model : null;
      c.effort = m.effort || null;
      return { ok: true, provider: c.provider, model: c.model, effort: c.effort };
    },
  });
  return { set, cards, sent, rows };
}

test('a model on the same brain: effort is kept when not given, the change applies from the next turn, one log row', async () => {
  const r = rig();
  const out = await r.set({ key: 'fleet-x', model: 'claude-opus-5-5', caller: 'operator' });
  assert.deepEqual(out, { ok: true, status: 'done', reason: null, key: 'fleet-x', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'low', appliesFrom: 'its next turn' });
  assert.deepEqual(r.sent, [{ key: 'fleet-x', provider: 'anthropic', model: 'claude-opus-5-5', effort: 'low' }]);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].e.verb, 'card.model');
  assert.equal(r.rows[0].e.caller, 'operator');
});

test('effort alone keeps the model; Claude takes low/medium/high only; "" clears it', async () => {
  const r = rig();
  assert.equal((await r.set({ key: 'fleet-x', effort: 'HIGH' })).effort, 'high');
  assert.equal(r.sent[0].model, undefined, 'the model is not touched');
  const bad = await r.set({ key: 'fleet-x', effort: 'max' });
  assert.equal(bad.status, 'refused');
  assert.match(bad.reason, /Claude takes low, medium or high/);
  assert.equal((await r.set({ key: 'fleet-x', effort: '' })).effort, null);
});

test('a brain with no effort setting is refused by name; a brain switch without a model takes that brain\'s default and drops the old effort', async () => {
  const r = rig();
  const g = await r.set({ key: 'fleet-x', provider: 'grok', effort: 'high' });
  assert.equal(g.status, 'refused');
  assert.match(g.reason, /grok has no effort setting/);
  assert.equal(r.sent.length, 0);
  const sw = await r.set({ key: 'fleet-x', provider: 'grok' });
  assert.equal(sw.ok, true);
  assert.deepEqual(r.sent[0], { key: 'fleet-x', provider: 'grok', model: null, effort: null });
  const cx = await r.set({ key: 'fleet-x', provider: 'codex', model: 'gpt-6-astra', effort: 'xhigh' });
  assert.equal(cx.ok, true, 'Codex levels are checked by the bridge, not refused here');
});

test('a model off the brain\'s menu is partial, never a success; busy, unknown and archived cards are refused; a setprovider error is named', async () => {
  const r = rig();
  const p = await r.set({ key: 'fleet-x', model: 'gpt-6-astra' });
  assert.equal(p.status, 'partial');
  assert.match(p.reason, /not on anthropic's menu/);
  assert.equal((await r.set({ key: 'nope', model: 'x' })).reason, 'unknown card nope');
  assert.equal((await rig({ busy: true }).set({ key: 'fleet-x', model: 'claude-opus-5-5' })).status, 'busy');
  assert.equal((await rig({ archived: true }).set({ key: 'fleet-x', model: 'claude-opus-5-5' })).status, 'refused');
  assert.match((await r.set({ key: 'fleet-x', provider: 'muse' })).reason, /unknown provider muse/);
  const e = createCardModel({ getCard: () => ({ provider: 'anthropic' }), isBusy: () => false, providers: PROVIDERS, setProvider: async () => ({ error: 'anthropic is killed — unkill it in Settings first' }) });
  assert.match((await e({ key: 'k', model: 'claude-opus-5-5' })).reason, /^card\.model: anthropic is killed/);
});
