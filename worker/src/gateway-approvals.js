// Agent Core gateway cards in the Mothership (slice 34, check HA1).
//
// A Hub agent's hands run on Workstation behind the Agent Core gateway. When it reaches for something on the
// ask-first list (a public post, an email, money, a delete ...), the gateway stops it and makes a CARD bound to
// action + target + payload + expiry. The Agent Hub sends that card here. Lenny sees it where he sees
// decisions (the notice strip on phone and desk, plus a push), with the card's own plain words and one
// "Yes, do it" button. His tap is SIGNED HERE with the Ed25519 private key that only this Worker holds
// (secret GATEWAY_APPROVER_PRIVATE_KEY), over the gateway's own canon (cards.js approvalCore: the card hash,
// which covers action, target, payload hash and expiry, plus agent, binding, decision, time, nonce, expiry).
// The signed approval goes back to the hub, which hands it to the agent-bridge hands door on Workstation; the
// gateway there verifies it against the PINNED approver.pub and runs the call once. This Worker never runs the
// action and never decides what it is: it can only sign the exact card the gateway made.
//
//   POST /api/gateway/cards              {card, source:{hub, agent, ref}}  a card raised on Workstation (hub -> here)
//   GET  /api/gateway/cards                                                 pending cards + the last day's answers
//   POST /api/gateway/cards/<id>/yes     {hash}                             Lenny's tap: sign, deliver, read back
//   POST /api/gateway/cards/<id>/no                                          Lenny's no: recorded and delivered
//   POST /api/gateway/google/start|token|signout, GET .../callback            Lenny's Google sign-in for the tap (GS1)
//
// Two sources (slice 40, AD1): source.hub 'agenthub' (a Hub agent's hand; the answer goes to the hub's
// /api/gateway/decided) and source.hub 'workstation' with source.machine (a card the gateway on that machine made
// for a script run there, e.g. agent-tools scripts/standing-rules.mjs, raised with the raise credential below, never
// the hub token or the page cookie). A Workstation card's answer goes back over the machine relay the Worker already has (the
// MachineRelay Durable Object, role 'gwdoor', one `gateway.approval` frame); the bridge files it under
// ~/.agent-core/gateway/approvals/<card id>.json with an exclusive create, and the row reads back what the bridge
// said: 'Signed and filed on Workstation' only after the bridge acknowledged, otherwise 'Signed, not delivered yet;
// tap again'.
//
// Who may tap (slice 45, GS1; Lenny 2026-11-03: "dont like the cloudflare access login. i like the google sign in
// thats already on most of my stack"): every /api route already needs HUB_TOKEN (or its cookie). HUB_TOKEN also sits
// in the Mothership bridge's config on Workstation, where an agent could read it, so a tap must ALSO carry Lenny's Google
// sign-in and come from this origin. The page signs in with Google once (the same "Lenny tools sign-in" client the
// Shelf, buildstory and the other sites use: Worker secrets GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, SIGNIN_KEY);
// the callback keeps Google's lasting sign-in on that device only, sealed in an HttpOnly cookie (ms_gtap). Every tap
// then carries a fresh Google ID token (header X-Google-Id-Token), and the Worker verifies it before signing:
// RS256 against Google's own certs, issuer accounts.google.com, audience GOOGLE_CLIENT_ID, not expired, a verified
// email listed in GATEWAY_APPROVER_EMAILS, and the same Google account as this device's sign-in cookie. With any of
// those settings missing the tap is refused (fail closed). There is no switch that turns the check off: the old
// Cloudflare Access path and its GATEWAY_TAP_ACCESS=off switch are gone.
//
// Case (mm) (slice 40, reopened 22:15Z): for a Workstation card every word Lenny reads (title, where, topic, lastTurn,
// proposedAction, whyNeeded, why) is rendered HERE from the card's signed fields (agent, route, action, target,
// categories) by signedWords(), the twin of agent-tools src/core/gateway/words.js (worker/test/gateway-words.test.mjs
// compares the two on every route). A raise whose words disagree is refused (422 display_mismatch); the row is
// re-rendered from the signed fields on every read (a record edited in KV cannot change the words); the preview is
// the file content only when it hashes into the signed payload (else a plain line); and the words he saw travel with
// the approval (`shown`) so the gateway's adopt can refuse an approval shown with other words.
//
// Cases (nn) and (oo) (slice 40, reopened 22:40Z): the guarantee is bound to the CARD, not to the caller-chosen
// source. machineBound(card) (twin of words.js) says from signed fields alone whether a card belongs to a machine
// gateway (agent "gateway", an action "gateway.*", a target inside a .agent-core state folder): such a card is
// rendered from its signed fields whatever its source, a AgentHub raise of one is refused (422 machine_bound), and
// Lenny's Yes on it (and on any Workstation card) is signed as a v3 approval whose Ed25519 signature also covers words_v
// and shown_sha256 = SHA-256 of the canonical words he saw, so the gateway on Workstation checks what he saw rather than an
// unsigned field. The verified preview summarises only the gateway's write of its standing-rules file whose content
// has exactly the standing-rules key set; anything else is a size line naming unknown keys, and a long list says that
// entries were cut off.
//
// Case (pp) (slice 40, reopened 23:05Z): machineBound never decides from raw target text. A path is read the way
// Windows reads it (trailing dots and spaces, NTFS streams, \\?\ prefixes), an 8.3 short name fails closed, every
// shell card is bound, and a card the gateway on the machine marked v2 is bound: that gateway judged it on the
// canonical target (realpath through links, junctions and 8.3 names, compared with its configured state folder), and
// v is inside the card hash, so this Worker trusts it rather than re-deriving it. What text cannot show (a junction)
// the gateway also enforces itself: it refuses an approval of a bound card that does not sign the words (v3).
//
// The raise credential (slice 43, RC2): a Workstation card is accepted ONLY with GATEWAY_RAISE_TOKEN, a Worker secret of its
// own, sent as the header X-Gateway-Raise-Token. Its value lives on Workstation in ~/.agent-core/gateway/raise.token (read
// by agent-tools src/core/gateway/raise-token.js with the approver pin's protections), never in bridge/config.json,
// where the hub token sits and an agent could read it. The hub token alone no longer raises a Workstation card (403
// raise_credential_required). The raise credential opens this one door only: index.js routes a request carrying the
// header to POST /api/gateway/cards before the hub-token gate, and here it may raise a Workstation card and nothing else
// (no list, no tap, no AgentHub card). Delivery back to Workstation (the relay, the bridge's inbox) is unchanged.
//
// Every card raised inside an agent's own session (slice 48, CR1): the Mothership bridge on the machine watches the
// gateway's cards folder (bridge/lib/gateway-relay.js + agent-tools src/core/gateway/relay.js) and raises each new
// pending card here as a Workstation card, through the same door, rules and credential as above (any agent: Chief's
// shell card, Coach, Fieldagent ...). Two additions:
//   - one row per card: a raise of a card that is already here answers `repeat` with the source that holds it, so the
//     bridge leaves a hands-door card to the hub (which raised it as 'agenthub' and holds the hand to re-run). If the
//     bridge raised it first, the hub's later raise of the SAME card (same hash, same agent, still pending) is judged
//     by hubHoldsCard (case iii): only a card the hub can prove it holds (a Hub agent's hands-door card: route browser,
//     or an mcp call on the agent-bridge / mail-hands servers) is handed over; the answer then goes to the hub, which
//     re-runs its stored hand, and the row keeps the words its signed fields render (and signs them: rec.words
//     'signed'). Any other Hub agent card stays workstation and the hub is only added as a forward (the answer goes to the
//     machine as before and a copy to the hub). A agenthub raise of a non-Hub agent's card (Coach, Fieldagent ...) is
//     refused (409 not_hub_card) and the row does not change. A machine-bound card never moves (422 machine_bound).
//   - the Hub agents' own chats: with the raise credential, {note:{card_id, stage}} asks this Worker to put one line in
//     the agent's Hub thread (stage 'asking' or 'outcome'). The Worker sends the hub's /api/gateway/noted the card's
//     STRUCTURED fields from the stored signed card and its own record of Lenny's answer (noteFields: action, title,
//     why, until, or the outcome enum; case hhh: never a free-text line) with the mirror bearer; the hub composes the
//     line itself. Each stage is sent at most once. No text from the caller reaches the thread.
//
// Single use: the Worker signs a card at most once (the record keeps the approval; a second tap re-sends the
// SAME approval and never mints another). The gateway's own ledger is the real single-use guard: a replayed
// approval is refused there (exclusive-create used/<id>.json).

const enc = new TextEncoder();

export const CARD_ID_RX = /^card_[0-9a-f]{24}$/;
// Must equal agent-tools src/core/gateway/cards.js (worker/test/gateway-approvals.test.mjs checks it against Core).
export const CARD_SIGNED_FIELDS = Object.freeze(['v', 'id', 'agent', 'route', 'action', 'target', 'payload_sha256', 'binding_sha256', 'categories', 'issued_at', 'expires_at']);
export const APPROVAL_SIGNED_FIELDS = Object.freeze(['v', 'card_id', 'hash', 'agent', 'binding_sha256', 'decision', 'at', 'by', 'nonce', 'expires_at']);
// Case (nn): a v3 approval also signs the words he saw (must equal agent-tools cards.js APPROVAL_WORDS_FIELDS).
export const APPROVAL_WORDS_FIELDS = Object.freeze(['words_v', 'shown_sha256']);
const MACHINE_RX = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Slice 43 (RC2): the raise credential's header and the shortest secret the Worker will honour (fail closed below it).
export const RAISE_HEADER = 'x-gateway-raise-token';
export const RAISE_MIN = 32;
const KEY_PREFIX = 'gw:card:';
const KEEP_S = 2 * 86400;
const HUB_DECIDED_URL = 'https://example.com';
// Slice 48 (CR1): where a Hub agent's chat line goes, and which agents have a Hub thread (agents:<slug>).
const HUB_NOTED_URL = 'https://example.com';
export const HUB_THREAD_AGENTS = Object.freeze(['content', 'chief', 'intake', 'engine', 'library', 'authors', 'listeners', 'finance']);
const isoHM = (t) => { try { return new Date(Number(t)).toISOString().slice(11, 16); } catch { return '??:??'; } };
// Case (iii): the hands door's own calls (agent-bridge src/hands-gate.mjs handCall): x_browser and signup_browser are
// route 'browser'; make_image / make_video are mcp on the server 'agent-bridge'; mail is mcp on 'mail-hands'. Only such
// a card of a Hub agent is one the hub can prove it holds (it raised it from bridgeHand and keeps the hand to re-run).
export const HUB_HAND_MCP_SERVERS = Object.freeze(['agent-bridge', 'mail-hands']);
export function hubHoldsCard(card) {
  if (!card || !HUB_THREAD_AGENTS.includes(String(card.agent))) return false;
  const route = String(card.route ?? '').toLowerCase();
  if (route === 'browser') return true;
  if (route === 'mcp') return HUB_HAND_MCP_SERVERS.includes(String((card.target && card.target.server) ?? ''));
  return false;
}

/* ---------------- the words of a Workstation card (twin of agent-tools src/core/gateway/words.js) ---------------- */
export const WORDS_V = 1;
const CATEGORY_WHY = Object.freeze({
  money: 'It spends, charges, refunds or moves money.',
  accounts: 'It signs up, logs in, or changes an account, password, key or secret.',
  domains: 'It buys, moves or changes a domain or its DNS.',
  ownership: 'It changes who owns or can control something.',
  public: 'It posts, publishes or sends a message other people will see.',
  delete: 'It deletes something that cannot simply be undone.',
  unclassified: 'The gateway cannot read what this call will do, so it asks instead of guessing.',
});
const PHRASE = Object.freeze({
  money: 'make this payment', public: 'post or send this', delete: 'delete this', accounts: 'change this account or key',
  domains: 'change this domain', ownership: 'change who controls this', unclassified: 'run this action the gateway cannot read',
});
export const SHOWN_FIELDS = Object.freeze(['topic', 'lastTurn', 'proposedAction', 'whyNeeded', 'title', 'where']);
const wclip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const wstr = (v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));
const wtail = (action, n) => String(action ?? '').split('.').slice(n).join('.');
const agentName = (agent) => { const a = String(agent || 'agent'); return a.charAt(0).toUpperCase() + a.slice(1); };
function hostPath(u) { try { const x = new URL(String(u)); return { hp: x.host + x.pathname, host: x.host }; } catch { return { hp: wclip(wstr(u), 120), host: null }; } }
export function signedTitle(card) {
  const t = card && typeof card.target === 'object' && card.target ? card.target : {};
  const route = String(card?.route ?? '');
  const action = String(card?.action ?? '');
  if (route === 'file') {
    const p = wstr(t.path); const d = t.dest != null ? wstr(t.dest) : '';
    return { title: wclip(`${wtail(action, 1)} ${p}${d ? ' → ' + d : ''}`, 200), where: p ? wclip(p, 200) : null };
  }
  if (route === 'http') { const u = hostPath(t.url); return { title: wclip(`${wtail(action, 1)} ${u.hp}`, 200), where: u.host ? wclip(u.host, 200) : null }; }
  if (route === 'mcp') { const sv = wstr(t.server); return { title: wclip(`${sv} → ${wtail(action, 2)}`, 200), where: sv ? wclip(sv, 200) : null }; }
  if (route === 'browser') {
    const page = t.page != null && t.page !== '' ? wstr(t.page) : t.url != null && t.url !== '' ? wstr(t.url) : '';
    const lab = t.label != null && t.label !== '' ? wstr(t.label) : '';
    return { title: wclip(`${wtail(action, 1)}${lab ? ` "${wclip(lab, 60)}"` : ''}${page ? ' on ' + wclip(page, 100) : ''}`, 200), where: page ? wclip(page, 200) : null };
  }
  if (route === 'shell') { const cwd = wstr(t.cwd); return { title: wclip(`Run a command${cwd ? ' in ' + cwd : ''} (the command itself is checked on the machine)`, 200), where: cwd ? wclip(cwd, 200) : null }; }
  return { title: wclip(action || 'an action the gateway cannot read', 200), where: null };
}
/** Every word a Workstation row shows, from the signed fields only (pure). */
export function signedWords(card) {
  const cats = Array.isArray(card?.categories) ? card.categories.map((k) => String(k)) : [];
  const cat = Object.prototype.hasOwnProperty.call(PHRASE, cats[0]) ? cats[0] : 'unclassified';
  const name = agentName(card?.agent);
  const { title, where } = signedTitle(card);
  return {
    v: WORDS_V,
    topic: wclip(`${name} asks before acting`, 80),
    lastTurn: wclip(`it tried to ${PHRASE[cat]}: ${title.slice(0, 90)}`, 200),
    proposedAction: wclip(`Let ${name} ${PHRASE[cat]} once`, 140),
    whyNeeded: wclip(CATEGORY_WHY[cat], 200),
    title, where,
    why: (cats.length ? cats : ['unclassified']).map((k) => CATEGORY_WHY[k] || CATEGORY_WHY.unclassified),
  };
}
export function shownOf(words) { const o = { v: WORDS_V }; for (const f of SHOWN_FIELDS) o[f] = words?.[f] == null ? null : String(words[f]); return o; }
/** Caller-sent display fields that disagree with the signed words (a field left out is not a disagreement). */
export function displayDiff(card) {
  const w = signedWords(card);
  const bad = [];
  const d = card && typeof card.decision === 'object' && card.decision ? card.decision : {};
  for (const f of ['topic', 'lastTurn', 'proposedAction', 'whyNeeded']) if (d[f] !== undefined && d[f] !== null && d[f] !== '' && String(d[f]) !== w[f]) bad.push(`decision.${f}`);
  if (card?.title !== undefined && card.title !== null && String(card.title) !== w.title) bad.push('title');
  if (card?.where !== undefined && card.where !== null && String(card.where) !== String(w.where ?? '')) bad.push('where');
  if (card?.why !== undefined && card.why !== null && JSON.stringify(card.why) !== JSON.stringify(w.why)) bad.push('why');
  return bad;
}
/* ---------------- (nn) cards bound to a machine gateway; (oo) the verified preview (twins of words.js) ---------------- */
/** Agents that only a machine gateway makes cards for (the gateway acting on its own state). */
export const MACHINE_AGENTS = Object.freeze(['gateway']);
// Case (pp): a card the gateway on the machine judged bound (on its canonical target: realpath, junctions, 8.3 names,
// its configured state folder) is made v2; v is a signed field (inside the card hash), so it is trusted here as is.
export const CARD_V_MACHINE = 2;
/** Routes whose effect is not a path on the card (a command can touch anything): always bound. */
export const BOUND_ROUTES = Object.freeze(['shell']);
const STATE_SEG = /(^|\/)\.agent-core(\/|$)/i;
/** An 8.3 short name (`AGENT-~2`): the text alone cannot say which folder it is, so it fails closed. */
const SHORT_SEG = /^[^./~]{1,6}~\d{1,6}(\.[^./]{0,3})?$/i;
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const ODD_SEG = (seg) => /^[. ]+$/.test(seg) && seg !== '.' && seg !== '..'; // case (rr): `...`, `. .`, `.. `: no trusted reading
const MOVE_OPS = /^file\.(move|rename|copy)$/i;
/** SHA-256 of the canonical words the row shows (what a v3 approval signs as shown_sha256; words.js shownSha256). */
export async function shownSha256(card) { return sha256hex(canon(shownOf(signedWords(card)))); }

/**
 * Case (pp): a path spelled the way Windows reads it (twin of words.js windowsSpelling): `\\?\` prefixes dropped,
 * forward slashes, every segment cut at an NTFS stream and stripped of trailing dots and spaces, `.`/`..` folded, lower case.
 */
export function windowsSpelling(p) {
  const s = wstr(p).replace(/\\/g, '/').replace(/^\/\/[?.]\/(unc\/)?/i, (m, unc) => (unc ? '//' : ''));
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
/** The text of a path says it is (or may be) inside a .agent-core state folder; an 8.3 name fails closed. */
export function textBound(p) {
  const w = windowsSpelling(p);
  return STATE_SEG.test(w) || w.split('/').some((seg) => SHORT_SEG.test(seg) || ODD_SEG(seg));
}

/**
 * True when the card belongs to a machine gateway, judged from SIGNED fields only (v, agent, route, action, target):
 * a card the gateway marked bound (v >= 2), the gateway's own agent, a "gateway.*" action, a shell route, or a target
 * path / dest / cwd whose Windows spelling is inside a .agent-core folder or uses an 8.3 short name (case pp: never
 * the raw text). A junction this Worker cannot see is the gateway's to judge: it marks the card v2, and refuses any
 * approval of a bound card that does not sign the words (v3).
 */
export function machineBound(card) {
  if (!isObj(card)) return false;
  if (Number(card.v) >= CARD_V_MACHINE) return true;
  if (MACHINE_AGENTS.includes(String(card.agent ?? '').toLowerCase())) return true;
  if (/^gateway\./i.test(String(card.action ?? ''))) return true;
  if (BOUND_ROUTES.includes(String(card.route ?? '').toLowerCase())) return true;
  const t = isObj(card.target) ? card.target : {};
  // case (ss): a file card whose path (or a move/copy/rename's dest) could not be resolved is bound: fail closed
  if (String(card.route ?? '').toLowerCase() === 'file' && (t.path == null || (MOVE_OPS.test(String(card.action ?? '')) && t.dest == null))) return true;
  return ['path', 'dest', 'cwd'].some((k) => t[k] != null && textBound(t[k]));
}

/* ---------------- (oo) the verified preview of a file write ---------------- */
export const STANDING_SCHEMA = Object.freeze({
  top: Object.freeze(['v', 'signups', 'drafts', 'scripts']),
  signups: Object.freeze(['domains', 'hosts']),
  drafts: Object.freeze(['servers']),
  script: Object.freeze(['name', 'path', 'sha256', 'imports', 'verbs']),
});
const PREVIEW_MAX = 600;
const SHOW = Object.freeze({ scripts: 8, verbs: 10, list: 10, keys: 8 });
const CUT_NOTE = ' [cut off here: the rest is in the signed file on Workstation]';

/** True only for the gateway writing its standing-rules file (signed fields: agent, route, action, target). */
export function isStandingRulesWrite(card) {
  if (!isObj(card)) return false;
  const t = isObj(card.target) ? card.target : {};
  return String(card.agent ?? '') === 'gateway' && card.route === 'file' && card.action === 'file.write'
    && /(^|[\\/])standing-rules\.json$/i.test(wstr(t.path)) && t.dest == null;
}

const shortStr = (x, n) => typeof x === 'string' && x.length > 0 && x.length <= n;
const shortList = (a, max, n) => Array.isArray(a) && a.length <= max && a.every((x) => shortStr(x, n));

/** -> { ok, unknown[] }: ok only when the JSON has exactly the standing-rules key set and short plain values. */
export function rulesShape(j) {
  const unknown = [];
  if (!isObj(j)) return { ok: false, unknown };
  let ok = j.v === 1;
  for (const k of Object.keys(j)) if (!STANDING_SCHEMA.top.includes(k)) unknown.push(k);
  if (j.signups !== undefined) {
    if (!isObj(j.signups)) ok = false;
    else {
      for (const k of Object.keys(j.signups)) if (!STANDING_SCHEMA.signups.includes(k)) unknown.push(`signups.${k}`);
      if (!shortList(j.signups.domains, 64, 253) || (j.signups.hosts !== undefined && !shortList(j.signups.hosts, 64, 253))) ok = false;
    }
  }
  if (j.drafts !== undefined) {
    if (!isObj(j.drafts)) ok = false;
    else {
      for (const k of Object.keys(j.drafts)) if (!STANDING_SCHEMA.drafts.includes(k)) unknown.push(`drafts.${k}`);
      if (!shortList(j.drafts.servers, 64, 64)) ok = false;
    }
  }
  if (j.scripts !== undefined) {
    if (!Array.isArray(j.scripts) || j.scripts.length > 200) ok = false;
    else for (const e of j.scripts) {
      if (!isObj(e)) { ok = false; continue; }
      for (const k of Object.keys(e)) if (!STANDING_SCHEMA.script.includes(k) && !unknown.includes(`scripts[].${k}`)) unknown.push(`scripts[].${k}`);
      if (!shortStr(e.name, 64) || (e.verbs !== undefined && !shortList(e.verbs, 200, 64))) ok = false;
    }
  }
  return { ok: ok && unknown.length === 0, unknown };
}

/** "a, b, c, 4 more <what> cut off here (all are in the signed file)" */
function some(arr, n, fmt, sep, what) {
  const head = arr.slice(0, n).map(fmt).join(sep);
  return arr.length > n ? `${head}${sep}${arr.length - n} more ${what} cut off here (all are in the signed file)` : head;
}

/**
 * The preview of a file write whose content was verified against the signed payload hash. Only the gateway's write of
 * its standing-rules file with exactly the standing-rules key set gets a plain summary (which hands, which verbs,
 * signups, drafts); a long list says how many entries were cut off. Anything else gets only its size (no raw text,
 * so a secret in a file never lands on the phone), plus the names of keys that are not standing-rules keys.
 * -> string (at most 600 characters)
 */
export function previewOfContent(content, card) {
  const s = String(content ?? '');
  const size = `${s.length} characters, checked against the card's hash`;
  if (!isStandingRulesWrite(card)) return `${size} (not shown here).`;
  let j = null; try { j = JSON.parse(s); } catch { j = null; }
  const shape = rulesShape(j);
  if (shape.unknown.length) return wclip(`${size} (not shown here: keys outside the standing-rules schema: ${some(shape.unknown, SHOW.keys, (k) => JSON.stringify(wclip(k, 40)), ', ', 'keys')}).`, PREVIEW_MAX);
  if (!shape.ok) return `${size} (not shown here: it is not in the standing-rules shape).`;
  const parts = [];
  if (j.scripts !== undefined) parts.push(`Trusted hands (run without a card): ${j.scripts.length ? some(j.scripts, SHOW.scripts, (x) => `${x.name} (${Array.isArray(x.verbs) ? some(x.verbs, SHOW.verbs, (v) => v, ' ', 'verbs') : ''})`, '; ', 'hands') : 'none'}`);
  if (j.signups !== undefined) parts.push(`Free newsletter signups on: ${some(j.signups.domains, SHOW.list, (x) => x, ', ', 'domains') || 'none'}${Array.isArray(j.signups.hosts) && j.signups.hosts.length ? `; subscribe pages on: ${some(j.signups.hosts, SHOW.list, (x) => x, ', ', 'hosts')}` : ''}`);
  if (j.drafts !== undefined) parts.push(`Mail drafts on: ${some(j.drafts.servers, SHOW.list, (x) => x, ', ', 'servers') || 'none'}`);
  const out = parts.length ? parts.join('. ') + '.' : 'No standing rules (an empty list).';
  return out.length > PREVIEW_MAX ? out.slice(0, PREVIEW_MAX - CUT_NOTE.length) + CUT_NOTE : out;
}

const NO_PREVIEW = 'The details stay on Workstation: only the words above are signed into this card.';

/** Canonical JSON, byte for byte the gateway's canon(): keys sorted, no whitespace, undefined dropped. */
export function canon(v) {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) return 'null';
    return JSON.stringify(v ?? null);
  }
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canon(x))).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function sha256hex(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }

/** The gateway's card hash: sha256(canon({t:'card', ...signed fields})). */
export async function cardHash(card) {
  const o = { t: 'card' };
  for (const f of CARD_SIGNED_FIELDS) o[f] = card?.[f] ?? null;
  return sha256hex(canon(o));
}
export function approvalCore(a) {
  const o = { t: 'approval' };
  for (const f of APPROVAL_SIGNED_FIELDS) o[f] = a?.[f] ?? null;
  if (Number(a?.v) >= 3) for (const f of APPROVAL_WORDS_FIELDS) o[f] = a?.[f] ?? null;
  return o;
}

function pemBytes(pem, label) {
  const m = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(String(pem || '').replace(/\\n/g, '\n'));
  if (!m) return null;
  const bin = atob(m[1].replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
const b64urlBytes = (s) => { const t = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; };
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

/**
 * Sign Lenny's "Yes, do it" for exactly this card. Re-derives the card hash first, so a card whose fields were
 * changed after he saw it cannot be signed under its old hash; refuses an expired card. Returns the approval
 * envelope the gateway's accept() takes ({...fields, sig}).
 */
export async function signApproval({ privateKeyPem, card, now = Date.now(), by = 'lenny (Mothership tap)', nonce = randomHex(16), signWords = machineBound(card) }) {
  if (!card || !CARD_ID_RX.test(String(card.id))) throw Object.assign(new Error('not a gateway card id'), { code: 'bad_card_id' });
  const h = await cardHash(card);
  if (card.hash !== h) throw Object.assign(new Error('the card does not match its hash'), { code: 'card_tampered' });
  if (!(now < Number(card.expires_at))) throw Object.assign(new Error('the card expired before the tap'), { code: 'expired' });
  const der = pemBytes(privateKeyPem, 'PRIVATE KEY');
  if (!der) throw Object.assign(new Error('GATEWAY_APPROVER_PRIVATE_KEY is not a PKCS8 PEM key'), { code: 'approver_missing' });
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  const a = { v: 2, card_id: card.id, hash: h, agent: card.agent, binding_sha256: card.binding_sha256, decision: 'yes', at: now, by: String(by), nonce, expires_at: card.expires_at };
  // Case (nn): the words he saw, signed: the renderer's version and the hash of the canonical shown words.
  if (signWords) Object.assign(a, { v: 3, words_v: WORDS_V, shown_sha256: await shownSha256(card) });
  a.sig = b64(await crypto.subtle.sign({ name: 'Ed25519' }, key, enc.encode(canon(approvalCore(a)))));
  return a;
}

/* ---------------- who is tapping: Lenny's Google sign-in (slice 45, GS1) ---------------- */
export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_ISSUERS = Object.freeze(['https://accounts.google.com', 'accounts.google.com']);
/** The header a tap carries its Google ID token in. */
export const ID_TOKEN_HEADER = 'x-google-id-token';
/** This device's lasting Google sign-in (sealed refresh token + Google account id), HttpOnly. */
export const SIGNIN_COOKIE = 'ms_gtap';
const STATE_COOKIE = 'ms_gstate';
export const GOOGLE_PATH = '/api/gateway/google/';
export const GOOGLE_CALLBACK_PATH = '/api/gateway/google/callback';
const SIGNIN_TTL_S = 90 * 86400;   // the same 90 days the rest of the stack keeps a Google sign-in
const STATE_TTL_S = 600;
const SKEW_S = 60;
const SIGNIN_KEY_MIN = 32;
const defaultFetch = (u, init) => fetch(u, init);

const approverList = (env) => String(env.GATEWAY_APPROVER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
/**
 * The Google settings this Worker needs. `secret: true` also needs GOOGLE_CLIENT_SECRET (the sign-in itself; a tap
 * does not). -> { ok, clientId, secret, emails } | { ok:false, reason }
 */
export function googleConfig(env, { secret = false } = {}) {
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const sec = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  const emails = approverList(env);
  const missing = [];
  if (!clientId) missing.push('GOOGLE_CLIENT_ID');
  if (secret && !sec) missing.push('GOOGLE_CLIENT_SECRET');
  if (String(env.SIGNIN_KEY || '').length < SIGNIN_KEY_MIN) missing.push('SIGNIN_KEY');
  if (!emails.length) missing.push('GATEWAY_APPROVER_EMAILS');
  if (missing.length) return { ok: false, reason: `The Yes button is not switched on: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set on the Mothership Worker.` };
  return { ok: true, clientId, secret: sec, emails };
}

// Google's signing keys, per fetcher (tests bring their own fake Google); an unknown kid refetches (Google rotates).
const googleKeyCache = new WeakMap();
async function googleKeys(fetchFn, kid, nowMs) {
  const hit = googleKeyCache.get(fetchFn);
  if (hit && hit.until > nowMs && hit.keys.some((k) => k.kid === kid)) return hit.keys;
  const r = await fetchFn(GOOGLE_CERTS_URL);
  if (!r || !r.ok) throw Object.assign(new Error(`Google's certs answered ${r ? r.status : 'nothing'}`), { code: 'certs' });
  const keys = ((await r.json()) || {}).keys || [];
  googleKeyCache.set(fetchFn, { keys, until: nowMs + 60 * 60 * 1000 });
  return keys;
}

const jsonPart = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
/**
 * Verify a Google ID token the way Google says to: RS256 signature against Google's published certs, iss
 * accounts.google.com, aud = this client, azp (when present) = this client, exp in the future, iat not in the future,
 * a verified email on the approver list, and (sign-in only) the nonce the sign-in asked for.
 * -> { ok:true, email, sub, exp } | { ok:false, code, reason }
 */
export async function verifyGoogleIdToken(jwt, { clientId, emails, fetchFn = defaultFetch, now = Date.now(), nonce = null } = {}) {
  const no = (code, reason) => ({ ok: false, code, reason });
  const parts = typeof jwt === 'string' ? jwt.split('.') : [];
  if (!jwt) return no('missing', 'There is no Google sign-in on this tap.');
  if (parts.length !== 3) return no('malformed', 'That is not a Google ID token.');
  let head; let body;
  try { head = jsonPart(parts[0]); body = jsonPart(parts[1]); } catch { return no('malformed', 'That is not a Google ID token.'); }
  if (!head || head.alg !== 'RS256' || typeof head.kid !== 'string') return no('alg', 'That token is not signed the way Google signs.');
  let keys;
  try { keys = await googleKeys(fetchFn, head.kid, now); } catch { return no('certs', 'Google could not be reached to check your sign-in. Nothing was signed; try again.'); }
  const jwk = keys.find((k) => k.kid === head.kid);
  if (!jwk) return no('kid', 'That token was not signed by Google.');
  let good = false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  } catch { good = false; }
  if (!good) return no('signature', 'That token was not signed by Google.');
  if (!GOOGLE_ISSUERS.includes(body.iss)) return no('issuer', 'That token was not issued by Google.');
  const auds = Array.isArray(body.aud) ? body.aud : [body.aud];
  if (!clientId || !auds.includes(clientId) || (auds.length > 1 && body.azp !== clientId) || (body.azp != null && body.azp !== clientId)) return no('audience', 'That Google sign-in was made for another app, not the Mothership.');
  const t = Math.floor(now / 1000);
  if (!(Number(body.exp) > t)) return no('expired', 'Your Google sign-in on this tap has expired.');
  if (Number(body.iat) > t + SKEW_S) return no('not_yet', 'That Google token is dated in the future.');
  if (nonce !== null && body.nonce !== nonce) return no('nonce', 'That Google answer belongs to another sign-in.');
  const email = String(body.email || '').toLowerCase();
  if (body.email_verified !== true && body.email_verified !== 'true') return no('unverified_email', 'Google has not verified that email address.');
  if (!(emails || []).includes(email)) return Object.assign(no('not_approver', `${email || 'That Google account'} cannot answer the Mothership's asks.`), { email });
  if (typeof body.sub !== 'string' || !body.sub) return no('malformed', 'That Google token names no account.');
  return { ok: true, email, sub: body.sub, exp: Number(body.exp) };
}

/* The sealed sign-in cookie: AES-GCM under a key derived from SIGNIN_KEY (a Worker secret). */
const b64u = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sealKey(env) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode('mothership gateway google sign-in v1|' + String(env.SIGNIN_KEY || '')));
  return crypto.subtle.importKey('raw', d, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
/** Seal {t, exp, ...} for a cookie. */
export async function sealSignin(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(env), enc.encode(JSON.stringify(obj)));
  return `${b64u(iv)}.${b64u(ct)}`;
}
/** Open a sealed cookie of kind `t`; null when missing, forged, of another kind or expired. */
export async function unsealSignin(env, sealed, t, now = Date.now()) {
  if (String(env.SIGNIN_KEY || '').length < SIGNIN_KEY_MIN) return null;
  const [iv, ct] = String(sealed || '').split('.');
  if (!iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlBytes(iv) }, await sealKey(env), b64urlBytes(ct));
    const o = JSON.parse(new TextDecoder().decode(pt));
    return o && o.v === 1 && o.t === t && Number(o.exp) > Math.floor(now / 1000) ? o : null;
  } catch { return null; }
}

/*
 * Case (eee) (orchestrator 03:30Z): a sign-in can be killed on the server, and it never outlives 90 days.
 *  - Every session has a random id (sid) and is born once (born); its lifetime is ABSOLUTE: born + 90 days, never
 *    extended by use (the token route re-seals with the same born and exp).
 *  - Sign-out revokes Google's lasting token (https://oauth2.googleapis.com/revoke) and writes the sid to a KV denylist
 *    (gw:gsi:out:<sid>, kept until that session would have ended anyway).
 *  - "Sign out everywhere" bumps a generation counter in KV (gw:gsi:gen); a session born under an older generation is
 *    refused. (KV is eventually consistent: allow up to a minute for a kill to reach every edge.)
 *  - Emergency kill switch for every device at once with no code: rotate the Worker secret SIGNIN_KEY
 *    (`npx wrangler secret put SIGNIN_KEY --env production` with a new random value); every sealed cookie stops opening.
 */
const KV_GEN = 'gw:gsi:gen';
const KV_OUT = 'gw:gsi:out:';
async function signinGeneration(env) {
  const raw = await env.HUB_KV.get(KV_GEN);
  const n = Number(raw || 0);
  return Number.isFinite(n) && n >= 0 ? n : Infinity; // an unreadable counter fails closed
}
/** The live session behind a sign-in cookie, or {dead: reason}. Fails closed when KV cannot be read. */
export async function liveSession(env, sealed, now = Date.now()) {
  const s = await unsealSignin(env, sealed, 'session', now);
  if (!s) return { dead: 'no_session' };
  const nowS = Math.floor(now / 1000);
  if (typeof s.sid !== 'string' || !/^[0-9a-f]{32}$/.test(s.sid) || !(Number(s.born) > 0)) return { dead: 'no_session' };
  if (nowS >= Number(s.born) + SIGNIN_TTL_S) return { dead: 'too_old' };
  if (!env.HUB_KV) return { dead: 'no_store' };
  try {
    if (await env.HUB_KV.get(KV_OUT + s.sid)) return { dead: 'signed_out' };
    if (!(Number(s.gen || 0) >= (await signinGeneration(env)))) return { dead: 'old_generation' };
  } catch { return { dead: 'no_store' }; }
  return { session: s };
}
async function newSession(env, { rt, sub, email }, nowS) {
  return { v: 1, t: 'session', sid: randomHex(16), born: nowS, gen: await signinGeneration(env), rt, sub, email, iat: nowS, exp: nowS + SIGNIN_TTL_S };
}
const DEAD_WORDS = {
  no_session: 'This device is not signed in with Google for the Mothership.',
  too_old: 'This device\'s Google sign-in is older than 90 days.',
  signed_out: 'This device\'s Google sign-in was signed out.',
  old_generation: 'Every Google sign-in for the Mothership was signed out.',
  no_store: 'The Mothership could not check this sign-in right now.',
};
function cookieJar(request) {
  const out = {};
  for (const p of (request.headers.get('Cookie') || '').split(/;\s*/)) { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i)] = p.slice(i + 1); }
  return out;
}
const setCookie = (name, val, url, maxAge, path) => `${name}=${val}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`;
const sessionCookie = (val, url, maxAge = SIGNIN_TTL_S) => setCookie(SIGNIN_COOKIE, val, url, maxAge, '/api/gateway');
const stateCookie = (val, url, maxAge = STATE_TTL_S) => setCookie(STATE_COOKIE, val, url, maxAge, GOOGLE_CALLBACK_PATH);
/** Only an app route (#/...) survives as the place to come back to after Google. */
export const safeHash = (h) => (typeof h === 'string' && h.length <= 300 && /^#\/[A-Za-z0-9_\-/?=&%.:~]*$/.test(h) ? h : '');

/**
 * The tap's identity: a Google ID token for an approver, from this device's Google sign-in.
 * -> {ok, who} | {ok:false, status, code, reason, signin}  (signin: the page should offer "Sign in with Google")
 */
export async function tapIdentity(request, env, { fetchFn = defaultFetch, now = Date.now() } = {}) {
  const cfg = googleConfig(env);
  if (!cfg.ok) return { ok: false, status: 503, code: 'signin_off', reason: cfg.reason };
  const jwt = request.headers.get(ID_TOKEN_HEADER) || '';
  if (!jwt) return { ok: false, status: 403, code: 'missing', signin: true, reason: 'This tap carries no Google sign-in. Sign in with Google on this device, then tap again. Nothing was signed.' };
  const v = await verifyGoogleIdToken(jwt, { clientId: cfg.clientId, emails: cfg.emails, fetchFn, now });
  if (!v.ok) return { ok: false, status: v.code === 'certs' ? 503 : 403, code: v.code, signin: v.code === 'expired', reason: `${v.reason} Nothing was signed.` };
  const live = await liveSession(env, cookieJar(request)[SIGNIN_COOKIE], now);
  if (!live.session) return { ok: false, status: live.dead === 'no_store' ? 503 : 403, code: live.dead, signin: live.dead !== 'no_store', reason: `${DEAD_WORDS[live.dead]} Sign in with Google, then tap again. Nothing was signed.` };
  const sess = live.session;
  if (sess.sub !== v.sub) return { ok: false, status: 403, code: 'other_account', signin: true, reason: 'This tap\'s Google account is not the one signed in on this device. Nothing was signed.' };
  return { ok: true, who: v.email };
}

function signinPage(msg, status, headers = {}) {
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mothership sign-in</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px system-ui;background:#0f1115;color:#e8e8ea;text-align:center;padding:16px}
a{display:inline-block;margin-top:18px;padding:14px 22px;border-radius:12px;background:#fff;color:#1f1f1f;text-decoration:none;font-weight:600}</style>
<div>${String(msg).replace(/[<>&]/g, '')}<br><a href="/#/sessions">Back to the Mothership</a></div>`;
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}
async function googleToken(fetchFn, params) {
  try {
    const r = await fetchFn(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data: data || {} };
  } catch (e) {
    return { ok: false, status: 0, data: { error: 'unreachable', error_description: clip(e && e.message, 120) } };
  }
}

/**
 * The Google sign-in routes (GS1). The callback is the one route reached WITHOUT the hub token (Google sends the
 * browser back to it); it is bound to the sealed state cookie that only /start, behind the hub token, sets.
 *   POST /api/gateway/google/start    {next}  -> {ok, url}: the Google sign-in page for this device (state cookie set)
 *   GET  /api/gateway/google/callback          Google's answer: verified, then this device's sign-in cookie, back to #next
 *   POST /api/gateway/google/token            -> {ok, id_token, email, exp} | {ok:false, signin:true}
 *   POST /api/gateway/google/signout  {everywhere?}  revokes Google's lasting token and kills this device's session
 *                                      (KV denylist); everywhere: true also bumps the generation (every device)
 */
export async function signinRoute(request, env, deps = {}) {
  const url = new URL(request.url);
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const nowS = Math.floor(now / 1000);
  const fetchFn = deps.fetchFn || defaultFetch;
  const p = url.pathname;
  if (p === GOOGLE_CALLBACK_PATH && request.method === 'GET') {
    const clearState = { 'Set-Cookie': stateCookie('', url, 0) };
    const cfg = googleConfig(env, { secret: true });
    if (!cfg.ok) return signinPage(cfg.reason, 503, clearState);
    const st = await unsealSignin(env, cookieJar(request)[STATE_COOKIE], 'state', now);
    if (!st || url.searchParams.get('state') !== st.state) return signinPage('That sign-in link expired or was not started on this device. Open the Mothership and tap Sign in with Google again.', 400, clearState);
    if (url.searchParams.get('error')) return signinPage(`Google did not sign you in (${clip(url.searchParams.get('error'), 60)}).`, 401, clearState);
    const code = url.searchParams.get('code');
    if (!code) return signinPage('Google sent no sign-in code. Try again.', 400, clearState);
    const t = await googleToken(fetchFn, { code, client_id: cfg.clientId, client_secret: cfg.secret, redirect_uri: url.origin + GOOGLE_CALLBACK_PATH, grant_type: 'authorization_code' });
    if (!t.ok) return signinPage('Google sign-in failed. Try again.', 401, clearState);
    const v = await verifyGoogleIdToken(t.data.id_token, { clientId: cfg.clientId, emails: cfg.emails, fetchFn, now, nonce: st.nonce });
    if (!v.ok) return signinPage(v.code === 'not_approver' ? v.reason : `Google's answer did not check out (${v.code}).`, 403, clearState);
    if (typeof t.data.refresh_token !== 'string' || !t.data.refresh_token) return signinPage('Google did not hand back a lasting sign-in. Tap Sign in with Google again.', 400, clearState);
    let born;
    try { born = await newSession(env, { rt: t.data.refresh_token, sub: v.sub, email: v.email }, nowS); } catch { return signinPage('The Mothership could not record this sign-in right now. Try again.', 503, clearState); }
    if (!Number.isFinite(born.gen)) return signinPage('The Mothership could not record this sign-in right now. Try again.', 503, clearState);
    const sealed = await sealSignin(env, born);
    const h = new Headers({ Location: '/' + (safeHash(st.next) || '#/sessions'), 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', sessionCookie(sealed, url));
    h.append('Set-Cookie', stateCookie('', url, 0));
    return new Response(null, { status: 302, headers: h });
  }
  if (request.method !== 'POST') return json({ ok: false, error: 'not found' }, 404);
  if (request.headers.get('Origin') !== url.origin) return json({ ok: false, error: 'Google sign-in must start from the Mothership page itself.' }, 403);
  if (p === '/api/gateway/google/signout') {
    // Case (eee): a real sign-out. Google forgets the lasting token, the server refuses this session from now on, and
    // "everywhere" refuses every session born before now. The cookie is cleared either way.
    let b = {}; try { b = await request.json(); } catch { b = {}; }
    if (b && b.everywhere === true) {
      // Case (fff) (orchestrator 03:40Z): signing out EVERY device is Lenny's act, not anyone's who reaches the route:
      // it needs this device's live sign-in AND a fresh Google ID token for the same account; otherwise nothing changes.
      const live = await liveSession(env, cookieJar(request)[SIGNIN_COOKIE], now);
      const gcfg = googleConfig(env);
      const v = live.session && gcfg.ok ? await verifyGoogleIdToken(request.headers.get(ID_TOKEN_HEADER) || '', { clientId: gcfg.clientId, emails: gcfg.emails, fetchFn, now }) : null;
      if (!live.session || !v || !v.ok || v.sub !== live.session.sub) {
        return json({ ok: false, code: 'everywhere_needs_signin', error: 'Signing out every device needs this device\'s own Google sign-in and a fresh Google token for the same account. Nothing was changed.' }, 403);
      }
    }
    const out = { ok: true, revoked: false, killed: false, everywhere: false };
    const s = await unsealSignin(env, cookieJar(request)[SIGNIN_COOKIE], 'session', now);
    if (s && typeof s.rt === 'string') {
      try {
        const r = await fetchFn(GOOGLE_REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: s.rt }).toString() });
        out.revoked = !!(r && (r.ok || r.status === 400)); // 400 invalid_token: Google had already forgotten it
      } catch { out.revoked = false; }
    }
    try {
      if (s && typeof s.sid === 'string') { await env.HUB_KV.put(KV_OUT + s.sid, String(nowS), { expirationTtl: Math.max(60, Number(s.born || nowS) + SIGNIN_TTL_S - nowS) }); out.killed = true; }
      if (b && b.everywhere === true) { const g = await signinGeneration(env); await env.HUB_KV.put(KV_GEN, String((Number.isFinite(g) ? g : 0) + 1)); out.everywhere = true; }
    } catch { out.ok = false; out.error = 'The Mothership could not record the sign-out; the cookie is cleared, tap Sign out again to finish.'; }
    return new Response(JSON.stringify(out), { status: out.ok ? 200 : 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie('', url, 0) } });
  }
  const cfg = googleConfig(env, { secret: true });
  if (!cfg.ok) return json({ ok: false, code: 'signin_off', error: cfg.reason }, 503);
  if (p === '/api/gateway/google/start') {
    let b = {}; try { b = await request.json(); } catch { b = {}; }
    const state = randomHex(16); const nonce = randomHex(16);
    const sealed = await sealSignin(env, { v: 1, t: 'state', state, nonce, next: safeHash(b && b.next), exp: nowS + STATE_TTL_S });
    const q = new URLSearchParams({
      client_id: cfg.clientId, redirect_uri: url.origin + GOOGLE_CALLBACK_PATH, response_type: 'code', scope: 'openid email',
      state, nonce, access_type: 'offline', prompt: 'consent select_account', login_hint: cfg.emails[0],
    });
    return new Response(JSON.stringify({ ok: true, url: `${GOOGLE_AUTH_URL}?${q}` }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': stateCookie(sealed, url) } });
  }
  if (p === '/api/gateway/google/token') {
    const live = await liveSession(env, cookieJar(request)[SIGNIN_COOKIE], now);
    if (!live.session) {
      if (live.dead === 'no_store') return json({ ok: false, code: 'no_store', error: DEAD_WORDS.no_store }, 503);
      return new Response(JSON.stringify({ ok: false, signin: true, code: live.dead, error: `${DEAD_WORDS[live.dead]} Sign in with Google.` }), { status: 403, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie('', url, 0) } });
    }
    const sess = live.session;
    const t = await googleToken(fetchFn, { grant_type: 'refresh_token', refresh_token: sess.rt, client_id: cfg.clientId, client_secret: cfg.secret });
    const forget = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie('', url, 0) };
    if (!t.ok) {
      if (t.data.error === 'invalid_grant') return new Response(JSON.stringify({ ok: false, signin: true, code: 'ended', error: 'Your Google sign-in on this device has ended. Sign in with Google again.' }), { status: 403, headers: forget });
      return json({ ok: false, code: 'google_down', error: 'Google did not answer. Nothing was signed; try again.' }, 502);
    }
    const v = await verifyGoogleIdToken(t.data.id_token, { clientId: cfg.clientId, emails: cfg.emails, fetchFn, now });
    if (!v.ok || v.sub !== sess.sub) return new Response(JSON.stringify({ ok: false, signin: true, code: v.ok ? 'other_account' : v.code, error: v.ok ? 'Google answered for another account. Sign in with Google again.' : v.reason }), { status: 403, headers: forget });
    // Case (eee): the lifetime is absolute. Re-sealed with a rotated token only; born and exp never move.
    const sealed = await sealSignin(env, { ...sess, rt: t.data.refresh_token || sess.rt, iat: nowS, exp: Number(sess.born) + SIGNIN_TTL_S });
    return new Response(JSON.stringify({ ok: true, id_token: t.data.id_token, email: v.email, exp: v.exp }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie(sealed, url, Math.max(0, Number(sess.born) + SIGNIN_TTL_S - nowS)) } });
  }
  return json({ ok: false, error: 'not found' }, 404);
}

/* ---------------- slice 48 (CR1): the chat line for a Workstation card ---------------- */
/** Twin of agent-tools src/core/gateway/relay.js askingLine / outcomeLine (worker/test/gateway-relay.test.mjs compares). */
export function noteLine(card, stage, state) {
  const w = signedWords(card);
  if (stage === 'asking') return wclip(`asking Lenny: ${w.proposedAction}: ${w.title}. Why: ${w.whyNeeded} (card ${card.id}, until ${isoHM(card.expires_at)} UTC)`, 600);
  const what = `${w.title}`;
  const name = w.topic.replace(/ asks before acting$/, '');
  if (state === 'approved') return wclip(`Lenny said yes: ${what}. It runs once when ${name} makes the same call again (card ${card.id}).`, 600);
  if (state === 'used') return wclip(`Lenny said yes and it ran once: ${what} (card ${card.id}).`, 600);
  if (state === 'denied') return wclip(`Lenny said no: ${what}. Nothing ran (card ${card.id}).`, 600);
  if (state === 'expired') return wclip(`No answer from Lenny before the card expired: ${what}. Nothing ran; ask again if it is still needed (card ${card.id}).`, 600);
  return wclip(`The card changed state (${state}): ${what} (card ${card.id}).`, 600);
}
/** Case (hhh): the STRUCTURED fields the hub builds its thread line from (never a free-text line). */
export const NOTE_OUTCOMES = Object.freeze(['approved', 'used', 'denied', 'expired', 'changed']);
export function noteFields(card, stage, state) {
  const w = signedWords(card);
  if (stage === 'asking') return { action: wclip(w.proposedAction, 140), title: wclip(w.title, 200), why: wclip(w.whyNeeded, 180), until: isoHM(card.expires_at) };
  return { outcome: NOTE_OUTCOMES.includes(state) ? state : 'changed', title: wclip(w.title, 200) };
}
/** POST the card's fields to the hub's /api/gateway/noted (mirror bearer); the hub writes the line. -> {delivered, http?, reason?} */
async function noteToHub(env, rec, stage, fields, deps) {
  const token = typeof env.AGENT_HUB_MIRROR_TOKEN === 'string' ? env.AGENT_HUB_MIRROR_TOKEN.trim() : '';
  const hub = deps.hub || env.HUB;
  if (!hub || !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(token)) return { delivered: false, reason: 'the Agent Hub is not connected to this Worker (HUB binding / AGENT_HUB_MIRROR_TOKEN)' };
  try {
    const r = await hub.fetch(HUB_NOTED_URL, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ card_id: rec.card.id, agent: rec.card.agent, stage, ...fields }) });
    const data = await r.json().catch(() => ({}));
    return { delivered: r.ok && data.ok !== false, http: r.status, reason: clip(data.error || '', 160) };
  } catch (e) { return { delivered: false, reason: 'the Agent Hub did not answer: ' + clip(e && e.message, 120) }; }
}

/* ---------------- records ---------------- */
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const NAMES = { content: 'ContentAgent', chief: 'Chief', intake: 'Intake', engine: 'Engine', library: 'Library', authors: 'Authors', listeners: 'Listeners', finance: 'Finance', rico: 'Writer' };
const nameOf = (agent) => NAMES[agent] || (String(agent || 'An agent').charAt(0).toUpperCase() + String(agent || 'agent').slice(1));

async function getRec(env, id) { const raw = await env.HUB_KV.get(KEY_PREFIX + id); try { return raw ? JSON.parse(raw) : null; } catch { return null; } }
async function putRec(env, rec) { await env.HUB_KV.put(KEY_PREFIX + rec.card.id, JSON.stringify(rec), { expirationTtl: KEEP_S }); }

/** What the phone and desk show: the card's own plain words, nothing it did not carry. */
export function cardView(rec, now = Date.now()) {
  const c = rec.card; const d = c.decision || {};
  const state = rec.state === 'pending' && !(now < c.expires_at) ? 'expired' : rec.state;
  if ((rec.source && rec.source.hub === 'workstation') || rec.words === 'signed' || machineBound(c)) {
    // Case (mm): re-rendered from the signed fields on every read; nothing the caller wrote reaches the row.
    // Case (nn): the same for any card bound to a machine gateway, whatever source raised it.
    const w = signedWords(c);
    return {
      id: c.id, hash: c.hash, agent: c.agent, who: agentName(c.agent), state,
      proposedAction: w.proposedAction, lastTurn: w.lastTurn, whyNeeded: w.whyNeeded,
      title: w.title, preview: rec.preview_verified ? clip(rec.preview_verified, 600) : NO_PREVIEW, where: w.where || '', categories: c.categories || [],
      words: 'signed',
      expires_at: c.expires_at, raised_at: rec.raised_at, decided_at: rec.decided_at || null,
      readback: rec.readback || null, delivery: rec.delivery || null, source: rec.source,
    };
  }
  return {
    id: c.id, hash: c.hash, agent: c.agent, who: nameOf(c.agent), state,
    proposedAction: clip(d.proposedAction || `Let ${nameOf(c.agent)} do this once`, 140),
    lastTurn: clip(d.lastTurn || '', 200), whyNeeded: clip(d.whyNeeded || (c.why || [])[0] || '', 200),
    title: clip(c.title, 200), preview: clip(c.preview, 600), where: clip(c.where, 200), categories: c.categories || [],
    expires_at: c.expires_at, raised_at: rec.raised_at, decided_at: rec.decided_at || null,
    readback: rec.readback || null, delivery: rec.delivery || null, source: rec.source,
  };
}

async function deliver(env, rec, deps) {
  const body = rec.state === 'denied' ? { card_id: rec.card.id, decision: 'no' } : { card_id: rec.card.id, decision: 'yes', approval: rec.approval };
  if (rec.source.hub === 'workstation') {
    const hubCopy = { ...body };
    if (body.decision === 'yes') body.shown = shownOf(signedWords(rec.card)); // the words he tapped, for the gateway's adopt
    const out = await deliverToMachine(env, rec, body, deps);
    // Case (iii): a Hub agent's card the hub raised but cannot prove it holds keeps the machine's route; the hub only
    // hears the answer as a copy (its own row closes; a Yes there re-runs its stored hand, which Workstation's gateway checks
    // against the same card and its single-use ledger). The copy never decides what the machine was told.
    if (rec.forward && rec.forward.hub === 'agenthub') {
      const fw = await deliverToHub(env, hubCopy, deps);
      out.forwarded = { delivered: !!fw.delivered, http: fw.http || null, ran: !!fw.ran, reason: clip(fw.reason || fw.error || '', 160) };
    }
    return out;
  }
  if (rec.source.hub !== 'agenthub') return { ok: false, delivered: false, reason: `no door back to ${rec.source.hub}` };
  return deliverToHub(env, body, deps);
}
/** POST one answer to the hub's /api/gateway/decided (mirror bearer). */
async function deliverToHub(env, body, deps) {
  const token = typeof env.AGENT_HUB_MIRROR_TOKEN === 'string' ? env.AGENT_HUB_MIRROR_TOKEN.trim() : '';
  const hub = deps.hub || env.HUB;
  if (!hub || !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(token)) return { ok: false, delivered: false, reason: 'the Agent Hub is not connected to this Worker (HUB binding / AGENT_HUB_MIRROR_TOKEN)' };
  try {
    const r = await hub.fetch(HUB_DECIDED_URL, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok && data.ok !== false, delivered: r.status !== 503 && r.status < 500 && r.status !== 401, http: r.status, ...data };
  } catch (e) {
    return { ok: false, delivered: false, reason: 'the Agent Hub did not answer: ' + clip(e && e.message, 120) };
  }
}

/**
 * A Workstation card's answer goes to that machine's bridge over the relay (MachineRelay role 'gwdoor').
 * delivered = the bridge FILED it (or had already filed the same approval); heard = the bridge answered at all.
 */
async function deliverToMachine(env, rec, body, deps) {
  const machine = rec.source.machine;
  const ns = deps.machines || env.MACHINES;
  if (!MACHINE_RX.test(String(machine || ''))) return { ok: false, delivered: false, heard: false, reason: 'the card names no machine' };
  if (!ns) return { ok: false, delivered: false, heard: false, reason: 'the machine relay is not bound to this Worker (MACHINES)' };
  try {
    const stub = ns.get(ns.idFromName(machine));
    const r = await stub.fetch(new Request(`https://relay.internal/api/gateway/deliver/${machine}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-MS-Role': 'gwdoor', 'X-MS-Machine': machine }, body: JSON.stringify(body),
    }));
    const data = await r.json().catch(() => ({}));
    if (!data || data.heard !== true) return { ok: false, delivered: false, heard: false, http: r.status, reason: clip((data && data.reason) || `${machine} did not answer`, 160) };
    const filed = data.ok === true && (data.status === 'filed' || data.status === 'already');
    return { ok: filed, delivered: filed, heard: true, filed, http: r.status, status: data.status || null, code: data.code || null, reason: clip(data.reason, 200) };
  } catch (e) {
    return { ok: false, delivered: false, heard: false, reason: `${machine} did not answer: ${clip(e && e.message, 120)}` };
  }
}

function machineReadback(rec, out) {
  const m = rec.source.machine === 'workstation' ? 'Workstation' : String(rec.source.machine);
  const what = clip(signedWords(rec.card).title, 120);
  if (rec.state === 'denied') {
    if (out.filed) return `No. ${m} filed your no${out.status === 'already' ? ' (it already had it)' : ''}: ${what}.`;
    if (out.heard) return `No is recorded here; ${m} refused it (${clip(out.code || 'refused', 40)}): ${clip(out.reason, 140)}.`;
    return `No is recorded here; ${m} has not heard yet (${clip(out.reason, 120)}). Tap No again to resend.`;
  }
  if (out.filed) return `Signed and filed on ${m}${out.status === 'already' ? ' (it already had this approval; nothing changed)' : ''}: ${what}.`;
  if (out.heard) return `Signed, but ${m} refused to file it (${clip(out.code || 'refused', 40)}): ${clip(out.reason, 140)}.`;
  return `Signed, not delivered yet; tap again (${clip(out.reason || `${m} is offline`, 120)}).`;
}

function readbackOf(rec, out) {
  if (rec.source.hub === 'workstation') return machineReadback(rec, out);
  const who = nameOf(rec.card.agent);
  if (rec.state === 'denied') return out.delivered ? `No. ${who} was told not to: ${clip(rec.card.title, 120)}.` : `No is recorded here; the hub has not heard yet (${clip(out.reason || out.error, 120)}). Tap No again to resend.`;
  if (!out.delivered) return `Signed, but not delivered yet: ${clip(out.reason || out.error || 'no answer', 160)}. Tap Yes again to resend the same approval.`;
  if (out.ran) return `Done: ${clip(out.line || rec.card.title, 220)}`;
  if (out.status === 'refused' || out.code) return `Not done: the gateway on Workstation refused it (${clip(out.code || 'refused', 40)}): ${clip(out.error || out.line, 160)}`;
  return `Not done: ${clip(out.line || out.error || 'the hand gave no answer', 200)}`;
}

/** Slice 43 (RC2): did the request carry the raise credential (GATEWAY_RAISE_TOKEN, at least RAISE_MIN long)? */
export async function raiseHeld(request, env) {
  const want = String(env.GATEWAY_RAISE_TOKEN || '');
  const got = String(request.headers.get(RAISE_HEADER) || '');
  if (want.length < RAISE_MIN || !got) return false;
  return (await sha256hex(got)) === (await sha256hex(want));
}

/**
 * The /api/gateway/* routes. Reaching here passed the Worker's HUB_TOKEN check, or (raiseOnly) carried the raise header.
 * deps: { notify(notif), push(), hub, machines, fetchFn, now(), raiseHeld, raiseOnly } for tests; index.js passes
 * notify/push, and for a request carrying X-Gateway-Raise-Token raiseOnly + raiseHeld (the header matched the secret).
 */
export async function gatewayRoute(request, env, deps = {}) {
  const url = new URL(request.url);
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  if (!env.HUB_KV) return json({ ok: false, error: 'HUB_KV missing' }, 503);
  // RC2: the raise credential opens one door, raising a Workstation card. Anything else is unauthorized.
  if (deps.raiseOnly === true && !(url.pathname === '/api/gateway/cards' && request.method === 'POST')) return json({ ok: false, error: 'unauthorized' }, 401);
  // GS1: the Google sign-in routes (start, token, signout behind the hub token; index.js sends the callback here too).
  if (url.pathname.startsWith(GOOGLE_PATH)) return signinRoute(request, env, deps);
  if (url.pathname === '/api/gateway/cards' && request.method === 'GET') {
    const list = await env.HUB_KV.list({ prefix: KEY_PREFIX });
    const recs = (await Promise.all(list.keys.map((k) => getRec(env, k.name.slice(KEY_PREFIX.length))))).filter(Boolean);
    const cards = recs.map((r) => cardView(r, now)).filter((v) => v.state === 'pending' || v.state === 'approved' || now - (v.decided_at || v.raised_at) < 86400000)
      .sort((a, b) => (a.state === 'pending' ? 0 : 1) - (b.state === 'pending' ? 0 : 1) || b.raised_at - a.raised_at);
    return json({ ok: true, cards });
  }
  if (url.pathname === '/api/gateway/cards' && request.method === 'POST') {
    let b; try { b = await request.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
    // Slice 48 (CR1): a chat line for a Hub agent's Workstation card, composed here from the stored signed card.
    if (b && b.note && typeof b.note === 'object' && b.card === undefined) {
      if (deps.raiseHeld !== true) return json({ ok: false, code: 'raise_credential_required', error: 'a chat line for a Workstation card is asked for with the raise credential only' }, 403);
      const nid = String(b.note.card_id || '');
      const stage = b.note.stage === 'asking' || b.note.stage === 'outcome' ? b.note.stage : null;
      if (!CARD_ID_RX.test(nid) || !stage) return json({ ok: false, error: 'a note names a card id and a stage (asking or outcome)' }, 400);
      const nrec = await getRec(env, nid);
      if (!nrec) return json({ ok: false, code: 'no_card', error: 'There is no such card here.' }, 404);
      if (!nrec.source || nrec.source.hub !== 'workstation' || nrec.forward) return json({ ok: true, skipped: 'the hub carries this card and writes its own lines' });
      if (!HUB_THREAD_AGENTS.includes(String(nrec.card.agent))) return json({ ok: true, skipped: 'this agent has no Hub thread' });
      nrec.noted = nrec.noted && typeof nrec.noted === 'object' ? nrec.noted : {};
      if (nrec.noted[stage]) return json({ ok: true, repeat: true, delivered: true });
      const nstate = nrec.state === 'pending' && !(now < Number(nrec.card.expires_at)) ? 'expired' : nrec.state;
      if (stage === 'outcome' && nstate === 'pending') return json({ ok: false, code: 'not_decided', error: 'Lenny has not answered this card yet' }, 409);
      if (stage === 'outcome' && !nrec.noted.asking) return json({ ok: false, code: 'asking_first', error: 'the asking line goes first' }, 409);
      const sent = await noteToHub(env, nrec, stage, noteFields(nrec.card, stage, nstate), deps);
      if (!sent.delivered) return json({ ok: false, delivered: false, error: sent.reason || `the hub answered ${sent.http}` }, 503);
      nrec.noted[stage] = now;
      await putRec(env, nrec);
      return json({ ok: true, delivered: true });
    }
    const card = b && b.card;
    if (!card || !CARD_ID_RX.test(String(card.id))) return json({ ok: false, error: 'not a gateway card' }, 400);
    if (card.hash !== (await cardHash(card))) return json({ ok: false, code: 'card_tampered', error: 'the card does not match its hash' }, 422);
    if (!(now < Number(card.expires_at))) return json({ ok: false, code: 'expired', error: 'the card has already expired' }, 410);
    const src = b.source || {};
    const source = { hub: String(src.hub || '').slice(0, 24), agent: String(src.agent || card.agent).slice(0, 48), ref: String(src.ref || '').slice(0, 80) };
    if (deps.raiseOnly === true && source.hub !== 'workstation') return json({ ok: false, code: 'raise_scope', error: 'the raise credential raises only cards from a machine (source.hub workstation)' }, 403);
    if (source.hub === 'workstation') {
      // A machine-raised card (RC2): only a caller holding the raise credential (never the hub token, never the page
      // cookie), and it names the machine whose bridge gets the answer.
      if (deps.raiseHeld !== true) return json({ ok: false, code: 'raise_credential_required', error: String(env.GATEWAY_RAISE_TOKEN || '').length >= RAISE_MIN ? 'a card from Workstation must be raised with the raise credential (X-Gateway-Raise-Token), never the hub token' : 'GATEWAY_RAISE_TOKEN is not set on the Worker, so no card from Workstation can be raised' }, 403);
      source.machine = String(src.machine || '');
      if (!MACHINE_RX.test(source.machine)) return json({ ok: false, error: 'a card from Workstation must name its machine' }, 400);
    } else if (source.hub !== 'agenthub') return json({ ok: false, error: 'unknown source hub' }, 400);
    else if (machineBound(card)) {
      // Case (nn): the signed-words rule hangs on the card. A card that changes a machine's gateway is raised only by
      // that machine (source workstation, raise credential), never through the Agent Hub's words.
      return json({ ok: false, code: 'machine_bound', error: 'this card belongs to the gateway on a machine (its agent, action or target), so only that machine may raise it' }, 422);
    }
    let previewVerified = null;
    if (source.hub === 'workstation') {
      // Case (mm): the words are the signed fields' words, or the raise is refused.
      const bad = displayDiff(card);
      if (bad.length) return json({ ok: false, code: 'display_mismatch', fields: bad, error: `the card's words do not match what it signs (${bad.join(', ')}); a Workstation card shows only the words its signed fields render` }, 422);
      if (b.content !== undefined || b.payload !== undefined) {
        if (card.route !== 'file' || typeof b.content !== 'string' || b.content.length > 262144 || !b.payload || typeof b.payload !== 'object' || Array.isArray(b.payload)) return json({ ok: false, code: 'preview_mismatch', error: 'a preview is only the content of a file write (under 256 KB) with its payload' }, 422);
        if ((await sha256hex(canon(b.payload))) !== card.payload_sha256 || b.payload.content_sha256 !== (await sha256hex(b.content))) return json({ ok: false, code: 'preview_mismatch', error: 'the content does not hash into the signed card, so it cannot be shown as its preview' }, 422);
        previewVerified = previewOfContent(b.content, card);
      }
    }
    const old = await getRec(env, card.id);
    if (old) {
      // Slice 48 (CR1): one row per card. The hub's raise of a hands-door card the bridge already raised takes the row
      // over (the hub holds the hand to re-run), keeping the words its signed fields render; nothing else moves.
      if (source.hub === 'agenthub' && old.source && old.source.hub === 'workstation') {
        // Case (iii): the hub may take over only a card it can prove it holds. Anything else keeps its route.
        if (!HUB_THREAD_AGENTS.includes(String(old.card.agent))) return json({ ok: false, code: 'not_hub_card', error: 'this card belongs to an agent the hub does not run, so the hub cannot take it over', id: card.id, state: old.state, source: 'workstation' }, 409);
        if (old.card.hash !== card.hash || old.card.agent !== card.agent || source.agent !== String(old.card.agent)) return json({ ok: false, code: 'not_same_card', error: 'the hub raised a different card under this id', id: card.id, source: 'workstation' }, 409);
        if (old.state === 'pending' && !old.forward && hubHoldsCard(old.card)) {
          old.handed_over = { from: old.source, at: now };
          old.source = source; old.words = 'signed';
          await putRec(env, old);
          return json({ ok: true, id: card.id, state: old.state, repeat: true, source: 'agenthub', handed_over: true });
        }
        // A Hub agent's card the hub cannot prove it holds: the answer still goes to the machine; the hub gets a copy.
        if (!old.forward && old.state === 'pending') { old.forward = { hub: 'agenthub', agent: source.agent, ref: source.ref, at: now }; await putRec(env, old); }
        return json({ ok: true, id: card.id, state: old.state, repeat: true, source: 'workstation', handed_over: false, forward: !!old.forward });
      }
      if (source.hub === 'workstation' && old.source && old.source.hub === 'agenthub' && old.state === 'pending' && old.card.hash === card.hash && old.card.agent === card.agent && !hubHoldsCard(old.card)) {
        // Case (iii), the other order: the hub raised first a card it cannot prove it holds. The machine takes its row
        // back (signed words, the machine's route); the hub keeps a forward so its own row still hears the answer.
        old.taken_back = { from: old.source, at: now };
        old.forward = { hub: 'agenthub', agent: old.source.agent, ref: old.source.ref, at: now };
        const tw = signedWords(card); const tkeep = {};
        for (const f of [...CARD_SIGNED_FIELDS, 'hash']) tkeep[f] = card[f];
        tkeep.title = tw.title; tkeep.where = tw.where; tkeep.why = tw.why;
        tkeep.decision = { topic: tw.topic, lastTurn: tw.lastTurn, proposedAction: tw.proposedAction, whyNeeded: tw.whyNeeded };
        old.card = tkeep;
        old.source = source; old.words = 'signed';
        await putRec(env, old);
        return json({ ok: true, id: card.id, state: old.state, repeat: true, source: 'workstation', taken_back: true });
      }
      return json({ ok: true, id: card.id, state: old.state, repeat: true, source: (old.source && old.source.hub) || null });
    }
    if (source.hub === 'agenthub' && (!HUB_THREAD_AGENTS.includes(String(card.agent)) || source.agent !== String(card.agent))) {
      // Case (iii): the hub raises only its own agents' cards, under the agent the card names.
      return json({ ok: false, code: 'not_hub_card', error: 'the hub raises only cards of the agents it runs, under the agent the card names' }, 409);
    }
    const keep = {};
    let rec;
    if (source.hub === 'workstation') {
      const w = signedWords(card);
      for (const f of [...CARD_SIGNED_FIELDS, 'hash']) keep[f] = card[f];
      keep.title = w.title; keep.where = w.where; keep.why = w.why;
      keep.decision = { topic: w.topic, lastTurn: w.lastTurn, proposedAction: w.proposedAction, whyNeeded: w.whyNeeded };
      rec = { card: keep, source, state: 'pending', raised_at: now, words: 'signed', ...(previewVerified ? { preview_verified: previewVerified } : {}) };
    } else {
      for (const f of [...CARD_SIGNED_FIELDS, 'hash', 'title', 'preview', 'where', 'why']) keep[f] = card[f];
      const d = card.decision || {};
      keep.decision = { topic: clip(d.topic, 80), lastTurn: clip(d.lastTurn, 200), proposedAction: clip(d.proposedAction, 140), whyNeeded: clip(d.whyNeeded, 200) };
      rec = { card: keep, source, state: 'pending', raised_at: now };
    }
    await putRec(env, rec);
    const v = cardView(rec, now);
    try {
      if (deps.notify) await deps.notify({ machine: 'hub', title: `${v.who} asks: ${v.proposedAction}`, body: clip(v.title, 300), tag: `gw-${card.id}`, gateway: { id: card.id, path: '/#/sessions' } });
      if (deps.push) await deps.push();
    } catch { /* the card is stored; the strip shows it on the next look */ }
    return json({ ok: true, id: card.id, state: 'pending' }, 201);
  }
  const m = /^\/api\/gateway\/cards\/(card_[0-9a-f]{24})\/(yes|no)$/.exec(url.pathname);
  if (!m || request.method !== 'POST') return json({ ok: false, error: 'not found' }, 404);
  const origin = request.headers.get('Origin');
  if (origin !== url.origin) return json({ ok: false, error: 'a tap must come from the Mothership page itself' }, 403);
  const who = await tapIdentity(request, env, { fetchFn: deps.fetchFn, now });
  if (!who.ok) return json({ ok: false, code: who.code, signin: !!who.signin, error: who.reason }, who.status);
  const rec = await getRec(env, m[1]);
  if (!rec) return json({ ok: false, error: 'There is no such card here.' }, 404);
  let b = {}; try { b = await request.json(); } catch { b = {}; }

  if (m[2] === 'no') {
    if (rec.state === 'approved') return json({ ok: false, error: 'You already said yes to this one.', readback: rec.readback }, 409);
    rec.state = 'denied'; rec.decided_at = rec.decided_at || now; rec.by = who.who;
    const out = await deliver(env, rec, deps);
    rec.delivery = { at: now, delivered: !!out.delivered, http: out.http || null, ...(rec.source.hub === 'workstation' ? { heard: !!out.heard, status: out.status || null, code: out.code || null } : {}), ...(out.forwarded ? { forwarded: out.forwarded } : {}) };
    rec.readback = readbackOf(rec, out);
    await putRec(env, rec);
    return json({ ok: true, state: rec.state, readback: rec.readback, delivered: !!out.delivered });
  }

  if (rec.state === 'denied') return json({ ok: false, error: 'You already said no to this one.', readback: rec.readback }, 409);
  if (rec.state === 'approved' && rec.delivery && rec.delivery.delivered) return json({ ok: true, repeat: true, state: rec.state, readback: rec.readback, approval: rec.approval, delivered: true });
  if (rec.state === 'pending') {
    if (typeof b.hash !== 'string' || b.hash !== rec.card.hash) return json({ ok: false, error: 'This button is for a different version of the card; reload.' }, 409);
    if (!(now < rec.card.expires_at)) return json({ ok: false, code: 'expired', error: 'This ask expired before you tapped. The agent has to ask again.' }, 410);
    if (!env.GATEWAY_APPROVER_PRIVATE_KEY) return json({ ok: false, error: 'The approver key (GATEWAY_APPROVER_PRIVATE_KEY) is not set on this Worker.' }, 503);
    // case (nn): the words he saw, signed; case (iii): a row whose words were signed stays signed after a handover
    const signWords = rec.source.hub === 'workstation' || rec.words === 'signed' || machineBound(rec.card);
    try { rec.approval = await signApproval({ privateKeyPem: env.GATEWAY_APPROVER_PRIVATE_KEY, card: rec.card, now, by: `lenny (Mothership tap, ${who.who})`, signWords }); }
    catch (e) { return json({ ok: false, code: e.code || 'sign_failed', error: e.code === 'expired' ? 'This ask expired before you tapped.' : 'The Worker could not sign this card: ' + clip(e.message, 120) }, e.code === 'expired' ? 410 : 422); }
    rec.state = 'approved'; rec.decided_at = now; rec.by = who.who;
    await putRec(env, rec); // signed once: a second tap re-sends this approval, never a new one
  }
  const out = await deliver(env, rec, deps);
  rec.delivery = { at: now, delivered: !!out.delivered, http: out.http || null, ran: !!out.ran, code: out.code || null, ...(rec.source.hub === 'workstation' ? { heard: !!out.heard, status: out.status || null } : {}), ...(out.forwarded ? { forwarded: out.forwarded } : {}) };
  rec.result = { ran: !!out.ran, status: out.status || null, code: out.code || null, line: clip(out.line || out.error || out.reason, 300) };
  rec.readback = readbackOf(rec, out);
  await putRec(env, rec);
  return json({ ok: true, state: rec.state, ran: !!out.ran, readback: rec.readback, approval: rec.approval, delivered: !!out.delivered });
}
