'use strict';
// Agent Core slice 40 (AD1): the Workstation end of a gateway card that was raised FROM Workstation.
//
// scripts/standing-rules.mjs (agent-tools) raises its adoption card in the Mothership with
// source.hub = 'workstation'. When Lenny taps Yes, the Worker signs the approval (Ed25519, the key only
// the Worker holds) and sends it here over the machine relay as one `gateway.approval` frame. This
// module files it where the gateway on this machine already looks for approvals:
//
//   <state>/approvals/<card id>.json     state = ~/.agent-core/gateway (cfg.gatewayStateDir or
//                                        AGENT_CORE_GATEWAY_STATE override it)
//
// with an EXCLUSIVE create: it never overwrites. A second delivery of the same approval is a no-op
// ("already"), a different approval for a filed card is refused. A No is filed the same way under
// denials/<card id>.json (never over a filed approval).
//
// Nothing here grants anything: the gateway re-verifies every approval against its PINNED approver
// key when it is used (cards.js / gateway.js verify()). This module checks the same things first so
// the read-back on the Mothership row is honest, and so junk never lands in the gateway's folder:
//   - the frame came from the Worker (no clientId: a phone's frame always carries one; no in-process
//     caller, so CARL's door cannot file an approval);
//   - the card id is a gateway card id and the approval names that same id;
//   - the card exists in <state>/cards/ (the gateway on this machine made it) and matches its hash;
//   - the approval names that hash, agent, binding and expiry, says yes, and is not expired;
//   - the approval verifies against <state>/approver.pub, trusted only when its SHA-256 equals the
//     pin (AGENT_CORE_APPROVER_PIN, cfg.gatewayApproverPin, or <state>/approver.pin).
//   - case (nn), bridge 1.9.130: a card bound to a machine gateway (agent "gateway", an action "gateway.*", a target
//     inside a .agent-core folder) is filed only with a v3 approval, whose signature also covers words_v and
//     shown_sha256 (the hash of the words Lenny saw); the words that travel with it must hash to that signed value.
//     The gateway re-checks the hash against the words its own card renders (agent-tools words.js wordsRefusal).
//   - case (pp), bridge 1.9.131: nothing is filed without signed words (v3), whatever the card's target says: a
//     trailing dot, an 8.3 name, a junction or a shell command could hide that a card touches the state folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CARD_ID_RX = /^card_[0-9a-f]{24}$/;
// Must equal agent-tools src/core/gateway/cards.js (gateway-inbox.test.js checks it against Core).
const CARD_SIGNED_FIELDS = Object.freeze(['v', 'id', 'agent', 'route', 'action', 'target', 'payload_sha256', 'binding_sha256', 'categories', 'issued_at', 'expires_at']);
const APPROVAL_SIGNED_FIELDS = Object.freeze(['v', 'card_id', 'hash', 'agent', 'binding_sha256', 'decision', 'at', 'by', 'nonce', 'expires_at']);
// Case (nn): a v3 approval also signs the words Lenny saw (must equal agent-tools cards.js APPROVAL_WORDS_FIELDS).
const APPROVAL_WORDS_FIELDS = Object.freeze(['words_v', 'shown_sha256']);
const APPROVAL_KEPT = [...APPROVAL_SIGNED_FIELDS, ...APPROVAL_WORDS_FIELDS, 'sig'];
// Twin of agent-tools words.js machineBound, pure part (case pp: never the raw target text). The inbox itself no longer
// needs it to decide: every approval it files must sign the words (v3), see file().
const STATE_SEG = /(^|\/)\.agent-core(\/|$)/i;
const SHORT_SEG = /^[^./~]{1,6}~\d{1,6}(\.[^./]{0,3})?$/i;
const ODD_SEG = (seg) => /^[. ]+$/.test(seg) && seg !== '.' && seg !== '..'; // case (rr): `...`, `. .`, `.. `: no trusted reading
const MOVE_OPS = /^file\.(move|rename|copy)$/i;
function windowsSpelling(p) {
  const s = (p == null ? '' : typeof p === 'string' ? p : JSON.stringify(p)).replace(/\\/g, '/').replace(/^\/\/[?.]\/(unc\/)?/i, (m, unc) => (unc ? '//' : ''));
  const out = [];
  s.split('/').forEach((seg0, i) => {
    let seg = seg0; let drive = '';
    if (i === 0 && /^[a-z]:/i.test(seg)) { drive = seg.slice(0, 2); seg = seg.slice(2); }
    const colon = seg.indexOf(':'); if (colon >= 0) seg = seg.slice(0, colon);
    // case (rr): only the exact '.' and '..' fold; another dots-and-spaces segment keeps its literal name (textBound: bound)
    if (seg !== '.' && seg !== '..' && !/^[. ]+$/.test(seg)) seg = seg.replace(/[. ]+$/, '');
    if (i === 0) { out.push(drive + seg); return; }
    if (seg === '' || seg === '.') return;
    if (seg === '..') { if (out.length > 1) out.pop(); return; }
    out.push(seg);
  });
  return (out.join('/') || '/').toLowerCase();
}
function machineBound(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (Number(card.v) >= 2) return true;
  if (String(card.agent == null ? '' : card.agent).toLowerCase() === 'gateway') return true;
  if (/^gateway\./i.test(String(card.action == null ? '' : card.action))) return true;
  if (String(card.route == null ? '' : card.route).toLowerCase() === 'shell') return true;
  const t = card.target && typeof card.target === 'object' && !Array.isArray(card.target) ? card.target : {};
  if (String(card.route == null ? '' : card.route).toLowerCase() === 'file' && (t.path == null || (MOVE_OPS.test(String(card.action == null ? '' : card.action)) && t.dest == null))) return true;
  return ['path', 'dest', 'cwd'].some((k) => {
    if (t[k] == null) return false;
    const w = windowsSpelling(t[k]);
    return STATE_SEG.test(w) || w.split('/').some((seg) => SHORT_SEG.test(seg) || ODD_SEG(seg));
  });
}
// Case (mm): the words Lenny tapped travel with the approval and are filed with it, so the gateway's adopt can refuse
// an approval whose words are not the words of the signed card (agent-tools src/core/gateway/words.js shownDiff).
// The bridge only carries them (it does not judge them): strings, clipped, nothing else.
const SHOWN_FIELDS = Object.freeze(['topic', 'lastTurn', 'proposedAction', 'whyNeeded', 'title', 'where']);
function shownOf(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return undefined;
  const o = { v: Number(x.v) === 1 ? 1 : null };
  for (const f of SHOWN_FIELDS) o[f] = x[f] == null ? null : String(x[f]).slice(0, 600);
  return o;
}

/** Canonical JSON, byte for byte the gateway's canon(): keys sorted, no whitespace, undefined dropped. */
function canon(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) return 'null';
    return JSON.stringify(v ?? null);
  }
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canon(x))).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
function cardHash(card) {
  const o = { t: 'card' };
  for (const f of CARD_SIGNED_FIELDS) o[f] = card?.[f] ?? null;
  return sha256(canon(o));
}
function approvalCore(a) {
  const o = { t: 'approval' };
  for (const f of APPROVAL_SIGNED_FIELDS) o[f] = a?.[f] ?? null;
  if (Number(a?.v) >= 3) for (const f of APPROVAL_WORDS_FIELDS) o[f] = a?.[f] ?? null;
  return o;
}
function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a + b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
function verifySig(key, a) {
  const sig = a && a.sig;
  if (!key || typeof sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(sig)) return false;
  try { return crypto.verify(null, Buffer.from(canon(approvalCore(a)), 'utf8'), key, Buffer.from(sig, 'base64')); } catch { return false; }
}

const WHY = {
  not_from_worker: 'a gateway approval is filed only when the Mothership Worker sends it after Lenny\'s tap',
  bad_card_id: 'that is not a gateway card id',
  card_id_mismatch: 'the approval names a different card than the one it was sent for',
  card_missing: 'no card with that id was raised on this machine',
  card_tampered: 'the card on this machine does not match its hash',
  approval_hash_mismatch: 'the approval names a different card hash, agent, binding or expiry than the card on this machine',
  not_yes: 'the approval does not say yes',
  expired: 'the card expired before the approval arrived',
  approver_missing: 'no approver public key (approver.pub) is on this machine',
  approver_unpinned: 'the approver public key on this machine does not match the pin (or no pin is set)',
  approval_forged: 'the approval is not signed by the pinned approver key',
  already_filed_other: 'a different approval is already filed for this card; nothing was overwritten',
  denied: 'a No is already filed for this card',
  approved: 'a Yes is already filed for this card',
  bad_decision: 'the decision must be yes or no',
  shown_missing: 'this card belongs to the gateway on this machine, and the approval does not sign the words Lenny was shown',
  shown_mismatch: 'the words sent with the approval are not the words signed into it',
};

function createGatewayInbox(opts = {}) {
  const stateDir = () => path.resolve(opts.stateDir || process.env.AGENT_CORE_GATEWAY_STATE || path.join(os.homedir(), '.agent-core', 'gateway'));
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const fileOf = (kind, id) => path.join(stateDir(), kind, `${id}.json`);
  const refuse = (code, card_id) => ({ ok: false, status: 'refused', code, reason: WHY[code] || code, card_id: card_id || null });

  function pin() {
    const p = opts.pin || process.env.AGENT_CORE_APPROVER_PIN;
    if (p) return String(p).trim().toLowerCase();
    try { return fs.readFileSync(path.join(stateDir(), 'approver.pin'), 'utf8').trim().toLowerCase(); } catch { return null; }
  }
  function approverKey() {
    let key;
    try {
      key = crypto.createPublicKey(fs.readFileSync(path.join(stateDir(), 'approver.pub'), 'utf8'));
      if (key.asymmetricKeyType !== 'ed25519') return { problem: 'approver_missing' };
    } catch { return { problem: 'approver_missing' }; }
    const got = crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
    const want = pin();
    if (!want || !sameHex(want, got)) return { problem: 'approver_unpinned' };
    return { key };
  }
  function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return e && e.code === 'ENOENT' ? undefined : null; } }
  /** Exclusive create. -> true when written, false when the file already exists. */
  function createOnce(p, obj) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let fd;
    try { fd = fs.openSync(p, 'wx'); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    try { fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n', 'utf8'); } finally { fs.closeSync(fd); }
    return true;
  }

  /**
   * One `gateway.approval` frame from the Worker. Never throws.
   * msg: { card_id, decision: 'yes'|'no', approval?, shown?, clientId?, _reply?, caller? }
   * -> { ok, status: 'filed'|'already'|'refused'|'error', code?, reason, card_id, file? }
   */
  function file(msg) {
    try {
      if (!msg || msg.clientId || typeof msg._reply === 'function' || msg.caller) return refuse('not_from_worker', msg && msg.card_id);
      const id = String(msg.card_id || '');
      if (!CARD_ID_RX.test(id)) return refuse('bad_card_id', null);
      const decision = msg.decision;
      if (decision !== 'yes' && decision !== 'no') return refuse('bad_decision', id);
      const card = readJson(fileOf('cards', id));
      if (card === undefined) return refuse('card_missing', id);
      if (!card || card.id !== id || typeof card.hash !== 'string' || !sameHex(card.hash, cardHash(card))) return refuse('card_tampered', id);
      const apFile = fileOf('approvals', id);
      const denFile = fileOf('denials', id);

      if (decision === 'no') {
        if (fs.existsSync(apFile)) return refuse('approved', id);
        const wrote = createOnce(denFile, { card_id: id, at: now(), by: 'lenny (Mothership tap)' });
        log(`[gateway] ${wrote ? 'filed No' : 'No already filed'} for ${id}`);
        return { ok: true, status: wrote ? 'filed' : 'already', reason: wrote ? 'your No is filed on Workstation' : 'your No was already filed', card_id: id, file: denFile };
      }

      const a = msg.approval;
      if (!a || typeof a !== 'object') return refuse('approval_forged', id);
      if (a.card_id !== id) return refuse('card_id_mismatch', id);
      if (typeof a.hash !== 'string' || !sameHex(a.hash, card.hash) || a.agent !== card.agent || a.binding_sha256 !== card.binding_sha256 || a.expires_at !== card.expires_at) return refuse('approval_hash_mismatch', id);
      if (a.decision !== 'yes') return refuse('not_yes', id);
      const ak = approverKey();
      if (ak.problem) return refuse(ak.problem, id);
      if (!verifySig(ak.key, a)) return refuse('approval_forged', id);
      // Case (nn): the words he saw are signed into the approval for a machine-bound card, and the words that travel
      // with it are those words.
      // Case (pp), bridge 1.9.131: this door carries only cards raised FROM a machine (source workstation), and the Worker
      // signs every one of those as v3, so EVERY approval filed here must sign the words; no judging of target text.
      const v3 = Number(a.v) >= 3;
      if (!v3) return refuse('shown_missing', id);
      if (typeof a.shown_sha256 !== 'string' || a.words_v == null) return refuse('shown_missing', id);
      const sentShown = shownOf(msg.shown);
      if (v3 && sentShown && sha256(canon(sentShown)) !== a.shown_sha256) return refuse('shown_mismatch', id);
      if (fs.existsSync(denFile)) return refuse('denied', id);
      const kept = {};
      for (const k of APPROVAL_KEPT) if (a[k] !== undefined) kept[k] = a[k];
      const shown = shownOf(msg.shown);
      const filedObj = shown ? { ...kept, shown } : kept;
      // A replay is judged BEFORE the clock: the same approval delivered again is a no-op, even late.
      const old = readJson(apFile);
      if (old !== undefined) {
        if (old && typeof old.sig === 'string' && old.sig === kept.sig) return { ok: true, status: 'already', reason: 'this approval was already filed; nothing changed', card_id: id, file: apFile };
        return refuse('already_filed_other', id);
      }
      if (!(now() < Number(card.expires_at))) return refuse('expired', id);
      if (!createOnce(apFile, filedObj)) {
        const again = readJson(apFile);
        if (again && again.sig === kept.sig) return { ok: true, status: 'already', reason: 'this approval was already filed; nothing changed', card_id: id, file: apFile };
        return refuse('already_filed_other', id);
      }
      log(`[gateway] filed the signed approval for ${id} (${card.agent}: ${String(card.action || '')})`);
      return { ok: true, status: 'filed', reason: 'the signed approval is filed on Workstation', card_id: id, file: apFile };
    } catch (e) {
      return { ok: false, status: 'error', code: 'io', reason: `could not file it: ${String((e && e.message) || e).slice(0, 160)}`, card_id: (msg && msg.card_id) || null };
    }
  }

  return { file, stateDir };
}

module.exports = { createGatewayInbox, canon, cardHash, approvalCore, machineBound, CARD_SIGNED_FIELDS, APPROVAL_SIGNED_FIELDS, APPROVAL_WORDS_FIELDS, CARD_ID_RX, SHOWN_FIELDS };
