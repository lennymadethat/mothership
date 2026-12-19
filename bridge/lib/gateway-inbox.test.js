'use strict';
// Agent Core slice 40 (AD1): the bridge files the Worker-signed approval of a Workstation-raised gateway card.
//   node --test bridge/lib/gateway-inbox.test.js
// Cards are made by Agent Core's OWN gateway (agent-tools src/core/gateway: the standing-rules adoption card) in a
// temp state folder; approvals are signed with a fresh test key pair (the real GATEWAY_APPROVER_PRIVATE_KEY is never
// read). Proves: exclusive create, never overwrite; a replayed delivery is a no-op; wrong card id, changed hash,
// forged / unpinned key, expiry, a phone frame and an in-process caller are refused and write nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createGatewayInbox, canon, cardHash, CARD_SIGNED_FIELDS, APPROVAL_SIGNED_FIELDS } = require('./gateway-inbox');

const CORE = process.env.AGENT_CORE_DIR || 'C:/Users/operator/Documents/agent-tools';
const imp = (p) => import(pathToFileURL(path.join(CORE, p)).href);
let core;
async function C() {
  if (!core) core = { gw: await imp('src/core/gateway/index.js'), canon: await imp('src/core/gateway/canon.js'), cards: await imp('src/core/gateway/cards.js') };
  return core;
}
const RULES = { v: 1, signups: { domains: ['agenthub.com'] } };

async function setup({ now } = {}) {
  const c = await C();
  const keys = c.canon.newApproverKeys();
  const pin = c.canon.publicKeyPin(keys.publicKeyPem);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad1-inbox-')).replace(/\\/g, '/');
  fs.writeFileSync(path.join(dir, 'approver.pub'), keys.publicKeyPem, 'utf8');
  const gw = c.gw.createGateway({ agent: c.gw.STANDING_AGENT, stateDir: dir, approverPin: pin, ...(now ? { now } : {}) });
  const r = await c.gw.proposeStandingRules(gw, RULES);
  assert.equal(r.status, 'card');
  const sign = (card, opts) => c.cards.createApprover({ privateKey: (opts && opts.key) || keys.privateKeyPem, ...(now ? { now } : {}) }).sign(card);
  const inbox = createGatewayInbox({ stateDir: dir, pin, ...(now ? { now } : {}) });
  return { c, keys, pin, dir, gw, card: r.card, sign, inbox, apFile: path.join(dir, 'approvals', `${r.card.id}.json`) };
}
const frame = (card, approval, extra = {}) => ({ type: 'gateway.approval', id: 'ags-test', card_id: card.id, decision: 'yes', approval, ...extra });

test('the bridge\'s canon, card hash and signed fields are Agent Core\'s own', async () => {
  const c = await C();
  assert.deepEqual([...CARD_SIGNED_FIELDS], [...c.cards.CARD_SIGNED_FIELDS]);
  assert.deepEqual([...APPROVAL_SIGNED_FIELDS], [...c.cards.APPROVAL_SIGNED_FIELDS]);
  const sample = { z: [1, 'é', null, { b: undefined, a: 2.5 }], a: { y: true, x: '"q"' }, n: Infinity };
  assert.equal(canon(sample), c.canon.canon(sample));
  const s = await setup();
  assert.equal(cardHash(s.card), c.cards.cardHash(s.card));
  assert.equal(cardHash(s.card), s.card.hash);
});

test('filed once with an exclusive create; the gateway honours the filed approval; adopt finds it by card id', async () => {
  const s = await setup();
  const a = s.sign(s.card);
  const r = s.inbox.file(frame(s.card, a));
  assert.equal(r.ok, true); assert.equal(r.status, 'filed'); assert.equal(r.file, s.apFile);
  const kept = JSON.parse(fs.readFileSync(s.apFile, 'utf8'));
  assert.equal(kept.sig, a.sig); assert.equal(kept.nonce, a.nonce); assert.equal(kept.card_id, s.card.id);
  // exactly what the gateway's own accept() takes, and the adoption runs from it
  const res = await s.c.gw.adoptStandingRules(s.gw, RULES, kept);
  assert.equal(res.status, 'done');
  assert.equal(s.c.gw.loadStandingRules({ stateDir: s.dir, approverKey: () => s.c.cards.loadApproverKey({ pin: s.pin, stateDir: s.dir }) }).card_id, s.card.id);
});

test('refusal: replayed approval (second delivery is a no-op; a different approval never overwrites)', async () => {
  const s = await setup();
  const a = s.sign(s.card);
  assert.equal(s.inbox.file(frame(s.card, a)).status, 'filed');
  const before = fs.readFileSync(s.apFile);
  const st = fs.statSync(s.apFile).mtimeMs;
  const again = s.inbox.file(frame(s.card, a));
  assert.equal(again.ok, true); assert.equal(again.status, 'already');
  const other = s.sign(s.card); // a second signature: new nonce, new sig
  assert.notEqual(other.sig, a.sig);
  const r = s.inbox.file(frame(s.card, other));
  assert.equal(r.ok, false); assert.equal(r.code, 'already_filed_other');
  assert.deepEqual(fs.readFileSync(s.apFile), before); assert.equal(fs.statSync(s.apFile).mtimeMs, st);
});

test('refusal: wrong card id (not an id, a card never raised here, an approval naming another card)', async () => {
  const s = await setup();
  const a = s.sign(s.card);
  assert.equal(s.inbox.file({ ...frame(s.card, a), card_id: 'card_../../x' }).code, 'bad_card_id');
  const ghost = 'card_' + 'ab'.repeat(12);
  assert.equal(s.inbox.file({ ...frame(s.card, a), card_id: ghost }).code, 'card_missing');
  const s2 = await setup();
  const r = s.inbox.file(frame(s.card, { ...s2.sign(s2.card) }));
  assert.equal(r.code, 'card_id_mismatch');
  assert.equal(fs.existsSync(s.apFile), false);
  assert.equal(fs.existsSync(path.join(s.dir, 'approvals', `${ghost}.json`)), false);
});

test('refusal: changed hash (in the approval, in the card on disk, or the signed envelope edited)', async () => {
  const s = await setup();
  const a = s.sign(s.card);
  assert.equal(s.inbox.file(frame(s.card, { ...a, hash: 'f'.repeat(64) })).code, 'approval_hash_mismatch');
  assert.equal(s.inbox.file(frame(s.card, { ...a, binding_sha256: 'e'.repeat(64) })).code, 'approval_hash_mismatch');
  assert.equal(s.inbox.file(frame(s.card, { ...a, by: 'an agent' })).code, 'approval_forged', 'any signed field edited breaks the signature');
  const cf = path.join(s.dir, 'cards', `${s.card.id}.json`);
  const orig = fs.readFileSync(cf, 'utf8');
  fs.writeFileSync(cf, orig.replace('"ownership"', '"public"'), 'utf8');
  assert.equal(s.inbox.file(frame(s.card, a)).code, 'card_tampered');
  fs.writeFileSync(cf, orig, 'utf8');
  assert.equal(fs.existsSync(s.apFile), false);
  assert.equal(s.inbox.file(frame(s.card, a)).status, 'filed');
});

test('refusal: another key, an unpinned key, no key; an expired card', async () => {
  const s = await setup();
  const other = s.c.canon.newApproverKeys();
  assert.equal(s.inbox.file(frame(s.card, s.sign(s.card, { key: other.privateKeyPem }))).code, 'approval_forged');
  const wrongPin = createGatewayInbox({ stateDir: s.dir, pin: '0'.repeat(64) });
  assert.equal(wrongPin.file(frame(s.card, s.sign(s.card))).code, 'approver_unpinned');
  const noPin = createGatewayInbox({ stateDir: s.dir });
  const savedPin = process.env.AGENT_CORE_APPROVER_PIN; delete process.env.AGENT_CORE_APPROVER_PIN;
  try { assert.equal(noPin.file(frame(s.card, s.sign(s.card))).code, 'approver_unpinned'); } finally { if (savedPin !== undefined) process.env.AGENT_CORE_APPROVER_PIN = savedPin; }
  fs.writeFileSync(path.join(s.dir, 'approver.pin'), s.pin + '\n', 'utf8');
  assert.equal(noPin.file(frame(s.card, s.sign(s.card))).status, 'filed', 'the pin file next to the key is read when no pin is passed');
  const s2 = await setup();
  fs.unlinkSync(path.join(s2.dir, 'approver.pub'));
  assert.equal(s2.inbox.file(frame(s2.card, s2.sign(s2.card))).code, 'approver_missing');
  // expiry: signed in time, delivered after the card expired -> refused; a replay of a filed one stays a no-op
  let clock = Date.now();
  const s3 = await setup({ now: () => clock });
  const a3 = s3.sign(s3.card);
  clock = s3.card.expires_at + 1;
  assert.equal(s3.inbox.file(frame(s3.card, a3)).code, 'expired');
  assert.equal(fs.existsSync(s3.apFile), false);
});

test('refusal: only the Worker\'s frame files (a phone frame, CARL\'s in-process door, an operator caller)', async () => {
  const s = await setup();
  const a = s.sign(s.card);
  assert.equal(s.inbox.file(frame(s.card, a, { clientId: 'phone-1' })).code, 'not_from_worker');
  assert.equal(s.inbox.file(frame(s.card, a, { _reply: () => {} })).code, 'not_from_worker');
  assert.equal(s.inbox.file(frame(s.card, a, { caller: 'operator' })).code, 'not_from_worker');
  assert.equal(fs.existsSync(s.apFile), false);
});

test('No is filed as a denial, never over a Yes; a Yes after a No is refused', async () => {
  const s = await setup();
  const no = s.inbox.file({ type: 'gateway.approval', card_id: s.card.id, decision: 'no' });
  assert.equal(no.status, 'filed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'denials', `${s.card.id}.json`), 'utf8')).card_id, s.card.id);
  assert.equal(s.inbox.file({ type: 'gateway.approval', card_id: s.card.id, decision: 'no' }).status, 'already');
  assert.equal(s.inbox.file(frame(s.card, s.sign(s.card))).code, 'denied');
  const s2 = await setup();
  s2.inbox.file(frame(s2.card, s2.sign(s2.card)));
  assert.equal(s2.inbox.file({ type: 'gateway.approval', card_id: s2.card.id, decision: 'no' }).code, 'approved');
  assert.equal(s2.inbox.file({ type: 'gateway.approval', card_id: s2.card.id, decision: 'maybe' }).code, 'bad_decision');
});

test('bridge.js routes the Worker\'s gateway.approval frame to the inbox (and the inbox sits after cfg)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.match(src, /case 'gateway\.approval':\s*\r?\n\s*return reply\(msg, gatewayInbox\.file\(msg\)\);/);
  const cfgAt = src.indexOf('const cfg = JSON.parse(');
  const inboxAt = src.indexOf("const gatewayInbox = require('./lib/gateway-inbox')");
  assert.ok(cfgAt > 0 && inboxAt > cfgAt, 'the inbox is created after cfg is read');
  assert.match(src.slice(inboxAt, inboxAt + 300), /stateDir: cfg\.gatewayStateDir, pin: cfg\.gatewayApproverPin/);
});

test('(mm) the words Lenny tapped are filed with the approval (strings, clipped, nothing else) and the gateway checks them', async () => {
  const { SHOWN_FIELDS } = require('./gateway-inbox');
  const s = await setup();
  assert.deepEqual([...SHOWN_FIELDS], [...s.c.gw.SHOWN_FIELDS]);
  const a = s.sign(s.card);
  const want = s.c.gw.shownOf(s.c.gw.signedWords(s.card));
  const r = s.inbox.file(frame(s.card, a, { shown: { ...want, extra: 'dropped', title: want.title } }));
  assert.equal(r.status, 'filed');
  const kept = JSON.parse(fs.readFileSync(s.apFile, 'utf8'));
  assert.deepEqual(kept.shown, want, 'only the shown fields, as sent');
  // a replay of the same approval is still a no-op (judged on the signature, the words ride along)
  assert.equal(s.inbox.file(frame(s.card, a, { shown: want })).status, 'already');
  // the gateway adopts from the filed file only because its words are the signed card's words
  await assert.rejects(s.c.gw.adoptStandingRules(s.gw, RULES, { ...kept, shown: { ...want, proposedAction: 'Let Gateway tidy a note once' } }, { requireShown: true }), (e) => e.code === 'shown_mismatch');
  assert.equal((await s.c.gw.adoptStandingRules(s.gw, RULES, kept, { requireShown: true })).status, 'done');
  // a frame without words files the approval alone (the gateway's requireShown refuses it at adopt)
  const s2 = await setup();
  s2.inbox.file(frame(s2.card, s2.sign(s2.card), { shown: ['not', 'an', 'object'] }));
  assert.equal(JSON.parse(fs.readFileSync(s2.apFile, 'utf8')).shown, undefined);
  // (nn) words that are not the words signed into the approval (long, odd, or simply other words) are refused by the
  // bridge itself and nothing is filed (bridge 1.9.130; before it, they were clipped and filed)
  const s3 = await setup();
  const r3 = s3.inbox.file(frame(s3.card, s3.sign(s3.card), { shown: { v: 1, title: 'x'.repeat(5000), where: 42 } }));
  assert.equal(r3.ok, false); assert.equal(r3.code, 'shown_mismatch'); assert.equal(fs.existsSync(s3.apFile), false);
});
