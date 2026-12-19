// C2 model step (Nov 17, 2026): the one-shot door's counting-gate route
// branch. When the gate is configured, oneShot must ride /route/text under
// the door's own key with the workload as purpose, must NOT fire a /receipt
// (the route row is the receipt), must answer cb(null) on a gate failure,
// and must leave the incumbent walk in charge when no gate is configured.
const test = require('node:test');
const assert = require('node:assert');

const runners = require('./index.js');

function stubFetch(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return handler(String(url), init); };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const anthropicOk = (text) => ({
  ok: true, status: 200,
  json: async () => ({ content: [{ type: 'text', text }], model: 'gemini-3.8-flash-high', usage: { input_tokens: 10, output_tokens: 5 } }),
  text: async () => '',
});

test('routed: key configured -> /route/text, purpose from workload, no receipt', async () => {
  const { calls, restore } = stubFetch(async () => anthropicOk('SUMMARY'));
  try {
    runners.configureCountingGate({ key: 'test-key', url: 'https://gate.invalid' });
    const out = await new Promise((res) => runners.oneShot('summarize this', res, { workload: 'bridge-recap' }));
    assert.equal(out, 'SUMMARY');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://gate.invalid/route/text');
    assert.equal(calls[0].init.headers['x-gate-key'], 'test-key');
    assert.equal(calls[0].init.headers['x-cg-purpose'], 'bridge-recap');
  } finally { restore(); runners.configureCountingGate(null); }
});

test('routed: gate failure -> cb(null)', async () => {
  const { restore } = stubFetch(async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => 'down' }));
  try {
    runners.configureCountingGate({ key: 'test-key', url: 'https://gate.invalid' });
    const out = await new Promise((res) => runners.oneShot('summarize this', res, {}));
    assert.equal(out, null);
  } finally { restore(); runners.configureCountingGate(null); }
});

test('unconfigured: incumbent walk stays in charge (no /route call)', async () => {
  const { calls, restore } = stubFetch(async () => anthropicOk('SHOULD NOT BE USED'));
  try {
    runners.configureCountingGate(null);
    let consulted = false;
    runners.configureSharedPolicy({ resolve: async () => { consulted = true; return { rungs: [] }; } });
    const out = await new Promise((res) => runners.oneShot('summarize this', res, {}));
    assert.equal(out, null);
    assert.equal(consulted, true);
    assert.equal(calls.filter((c) => c.url.includes('/route/text')).length, 0);
  } finally { restore(); runners.configureSharedPolicy(null); }
});
