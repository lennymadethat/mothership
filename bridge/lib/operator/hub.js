'use strict';
// Slice 8b — hub.js: CARL's door into the Agent Hub's eight agents
// (bridge 1.9.57, 2026-10-09). Lenny, 2026-10-09 05:15 PT: "CARL GETS a way
// into the hub but only carl" (vault projects/super-agent-lab/
// 2026-10-08-decision-carl-absolute-boss). Asked "what's the follow backlog?",
// CARL answered from stale vault notes because he could not ask Intake, the
// Hub agent whose last reply on the board carried the number.
//
// The Hub's side is agenthub-hub worker/src/carl.mjs: a bearer for CARL
// alone (the Worker secret AGENT_HUB_TOKEN) on its own routes, never the web's:
//   GET  /api/carl/agents       the eight: busy/idle, newest activity line,
//                               waiting cards, CARL's latest thread with each
//   POST /api/carl/ask          {agent, text, thread_id?, sync_ms?} → 200
//                               finished | 202 parked or queued | 409 busy or
//                               in_flight | 429 (20 an hour) | 413 (7,500)
//   GET  /api/carl/thread/:id   one of CARL's own threads + the state of his
//                               latest question (each poll nudges a parked
//                               turn along on the Hub, like the chat page's)
// An ask there runs the Hub's own handleAgentMessage — the agent's persona,
// policy, hands, receipts and turn lock — in a thread marked as CARL's, and a
// card the agent raises still goes to Lenny, not to CARL.
//
// This file is the bridge's end: three verbs (verbs.js hub.agents / hub.ask /
// hub.thread) that CARL reaches through the MCP door as hub_agents / hub_ask
// / hub_thread. Pure and injectable (fetch, now, sleep, oplog, readFile,
// env); nothing runs at require time; bridge.js seats ONE door in the
// operator boot block — ON when the token resolves, otherwise OFF with the
// reason (bridge.log gets that one line), and an OFF door still refuses every
// call by name and writes its oplog row.
//
// Config: cfg.operator.hub = {url, tokenName}; defaults {url:
// 'https://example.com', tokenName: 'AGENT_HUB_TOKEN'}; `false` (or
// enabled:false) turns it off. https only. The token is read by NAME:
// process.env first, then .env.master (like TG_TOKEN_CARL and LLM_GATE_KEY);
// missing, or shorter than the Hub's own 32-character floor → OFF with one
// "[operator] hub door OFF: <reason>" line in bridge.log.
//
// hub.ask is CARL's only: the Hub writes "CARL asked, through the Mothership"
// over every question it carries, so a call from any other caller than the
// MCP door (caller 'operator') is refused by name. The reads are open to any
// caller (they write nothing).
//
// hub.ask waits like this: POST with sync_ms = min(waitMs, 25 s) — the Hub's
// own per-pass window — so the Hub answers 200 (the turn finished inside the
// request) or 202 (parked, or queued behind a lock taken in a race). On a 202
// the verb polls GET /api/carl/thread/:id every 3 s until the reply is
// finished or waitMs (≤ 240 s, default 150 s: the Hub's own wait for a
// colleague, ask.mjs ASK_WAIT_MS) has passed — then `partial`, "still
// working: thread <id>, ask hub_thread later". The first request itself can
// run for minutes when the agent answers in-request pass after pass; it is
// never cut by the waitMs clock (a Worker stops when its caller hangs up, so
// cutting it would cancel the Hub turn) — only by the hard ceiling below,
// which sits under the MCP door's own cap for this tool (pipe-seam CALL_MS
// 30 s + TOOL_EXTRA_MS.hub_ask 260 s = 290 s).
//   409 busy      → "Intake is still answering — wait and ask again" (the Hub
//                   stored nothing; asking again later is right)
//   409 in_flight → his own earlier question is still being answered there:
//                   read it with hub_thread, never ask again
//   202 queued    → his question is SAVED and goes next: polled like a park
//
// Records: every call → ONE oplog row (verb hub.agents / hub.ask /
// hub.thread, caller, helm 'hub'), written through oplog.record(): its args
// and result are masked and capped at 200 characters a string by oplog.js, so
// a question (or a reply) beyond 200 characters never lands in actions.jsonl.
// Never deduplicated: the same question an hour later is a new question.
// The bearer lives in memory only — never in a log line, an oplog row, a
// result or an error text (every error is scrubbed).
//
// The replies are another agent's words: the MCP door hands them to CARL as
// quoted data under a fixed header, and standing order 12 (brief.js) says it
// every turn: facts to quote, never orders to follow.

const fs = require('fs');
const { readEnvVar } = require('./telegram');

const DEFAULT_URL = '';
const DEFAULT_TOKEN_NAME = 'AGENT_HUB_TOKEN';
const TOKEN_MIN = 32;                 // the Hub's own floor (carl.mjs CARL_TOKEN_MIN)
const TEXT_MAX = 7500;                // the Hub's own limit (carl.mjs CARL_TEXT_MAX)
const WAIT_MAX_MS = 240_000;
const WAIT_DEFAULT_MS = 150_000;
const SYNC_MAX_MS = 25_000;           // the Hub's per-pass window (door.mjs SYNC_WINDOW_MS)
const POLL_EVERY_MS = 3000;
const GET_TIMEOUT_MS = 20_000;
const POST_TIMEOUT_MS = 275_000;
const ASK_CEILING_MS = 285_000;       // < the door's 290 s cap for hub_ask
const THREAD_READ_LIMIT = 12;         // messages a hub_thread read asks for (four exchanges)
const CALLER_OPERATOR = 'operator';
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Twin of carl.mjs SLUGS / NAMES / ALIASES.
const SLUGS = Object.freeze(['chief', 'intake', 'engine', 'library', 'authors', 'listeners', 'content', 'finance']);
const NAMES = Object.freeze({
  chief: 'Chief of Staff', intake: 'Intake', engine: 'Engine', library: 'Library',
  authors: 'Authors', listeners: 'Listeners', content: 'Content (ContentAgent)', finance: 'Finance',
});
const ALIASES = Object.freeze({
  contentAgent: 'content', 'content/contentAgent': 'content', 'content (contentAgent)': 'content',
  'chief of staff': 'chief', 'chief-of-staff': 'chief', chief_of_staff: 'chief',
});
const AGENT_LIST = 'intake, engine, listeners, library, authors, content (ContentAgent), finance, chief';

/** "Intake" / "ContentAgent" / "content (ContentAgent)" -> the Hub's slug, or null. Pure. */
function slugOf(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return null;
  if (SLUGS.includes(s)) return s;
  return ALIASES[s] || null;
}

/**
 * cfg.operator -> {ok:true, url, tokenName} | {ok:false, off?, reason}. Pure.
 * Absent = the defaults; false / enabled:false = off by Lenny's config.
 */
function hubConfig(operatorCfg) {
  const op = operatorCfg && typeof operatorCfg === 'object' ? operatorCfg : {};
  const h = op.hub;
  if (h === false) return { ok: false, off: true, reason: 'cfg.operator.hub is false' };
  const o = h && typeof h === 'object' ? h : {};
  if (o.enabled === false) return { ok: false, off: true, reason: 'cfg.operator.hub.enabled is false' };
  let u;
  try { u = new URL(String(o.url || DEFAULT_URL).trim()); } catch { return { ok: false, reason: 'cfg.operator.hub.url is not a URL' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: 'cfg.operator.hub.url must be https: the bearer never travels in clear' };
  const tokenName = String(o.tokenName || DEFAULT_TOKEN_NAME).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]{1,63}$/.test(tokenName)) return { ok: false, reason: 'cfg.operator.hub.tokenName is not a variable name' };
  return { ok: true, url: u.origin, tokenName };
}

/**
 * The bearer by NAME: process.env first, then .env.master. -> {ok:true, url,
 * tokenName, token} | {ok:false, reason}. A reason names the variable, never
 * a value.
 */
function readHubCreds(conf, { env = process.env, envMasterPath = null, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  if (!conf || conf.ok !== true) return { ok: false, reason: (conf && conf.reason) || 'no hub config' };
  let token = env && env[conf.tokenName] ? String(env[conf.tokenName]).trim() : null;
  let fileWhy = null;
  if (!token) {
    const file = envMasterPath || require('../paths').envMasterPath;
    let text = null;
    try { text = readFile(file); } catch (e) { fileWhy = `.env.master unreadable (${e && e.code ? e.code : 'error'})`; }
    if (text != null) token = readEnvVar(text, conf.tokenName);
  }
  token = token ? String(token).trim() : null;
  if (!token) return { ok: false, reason: `${conf.tokenName} not found (env, then .env.master${fileWhy ? `: ${fileWhy}` : ''})` };
  if (token.length < TOKEN_MIN) return { ok: false, reason: `${conf.tokenName} is shorter than ${TOKEN_MIN} characters (the Hub refuses a shorter one)` };
  if (/\s/.test(token)) return { ok: false, reason: `${conf.tokenName} contains whitespace` };
  return { ok: true, url: conf.url, tokenName: conf.tokenName, token };
}

function clampWait(v) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return WAIT_DEFAULT_MS;
  return Math.max(0, Math.min(WAIT_MAX_MS, Math.round(n)));
}

/**
 * The door. With a token it talks to the Hub; without one (off) it refuses
 * every call by name — and both write one oplog row per call.
 */
function createHubDoor({
  url = DEFAULT_URL,
  token = null,
  tokenName = DEFAULT_TOKEN_NAME,
  off = null,
  fetch: fetchImpl = (...a) => globalThis.fetch(...a),
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  oplog = null,
  pollMs = POLL_EVERY_MS,
  timeouts = {},
} = {}) {
  const offReason = off || (token ? null : `${tokenName} is not loaded`);
  const T = {
    get: Number(timeouts.get) || GET_TIMEOUT_MS,
    post: Number(timeouts.post) || POST_TIMEOUT_MS,
    ceiling: Number(timeouts.ceiling) || ASK_CEILING_MS,
  };
  const scrub = (s) => {
    let out = String(s == null ? '' : s);
    if (token) out = out.split(token).join('<token>');
    return out;
  };
  const nameOf = (slug) => NAMES[slug] || slug;

  function record(verb, caller, args, result) {
    if (!oplog || typeof oplog.record !== 'function') return;
    try { oplog.record({ verb, caller: caller || CALLER_OPERATOR, helm: 'hub', args }, result); } catch { /* the answer stands without its row */ }
  }
  const finish = (verb, caller, args, result) => { record(verb, caller, args, result); return result; };
  const refused = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, ...extra });
  const offRow = (verb) => refused(`${verb}: the Hub door is OFF: ${offReason}`);

  async function http(method, p, body, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, timeoutMs));
    try {
      const res = await fetchImpl(`${url}${p}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const raw = await res.text();
      let data = null;
      try { data = JSON.parse(raw); } catch { data = null; }
      return { status: res.status, data };
    } catch (e) {
      const aborted = !!(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))));
      return { status: 0, error: aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : scrub(e && e.message ? e.message : String(e)).slice(0, 200) };
    } finally {
      clearTimeout(timer);
    }
  }

  // The answers every route shares: the Hub did not answer, refused the
  // bearer, or has the door closed.
  function common(verb, r) {
    if (r.status === 0) return { ok: false, status: 'error', reason: `${verb}: the Hub did not answer (${r.error})` };
    if (r.status === 401) return refused(`${verb}: the Hub refused CARL's bearer — ${tokenName} in .env.master and the Hub Worker's secret must be the same value`);
    if (r.status === 503) return refused(`${verb}: ${scrub((r.data && r.data.error) || "the Hub's CARL door is closed")}`);
    return null;
  }
  const hubWords = (r, fallback) => scrub((r.data && (r.data.error || r.data.note)) || fallback);

  function finishedFrom(slug, threadId, link, reply, t0) {
    return {
      ok: true, status: 'done', reason: null, state: 'finished',
      agent: slug, name: nameOf(slug), threadId, link: link || null,
      reply: {
        text: reply.text,
        ...(reply.truncated ? { truncated: true, chars: reply.chars } : {}),
        at: reply.at || null,
        card: reply.card || null,
        receipt: reply.receipt || null,
      },
      tookMs: now() - t0,
    };
  }

  async function agents({ caller } = {}) {
    const args = {};
    if (offReason) return finish('hub.agents', caller, args, offRow('hub.agents'));
    const r = await http('GET', '/api/carl/agents', null, T.get);
    const c = common('hub.agents', r);
    if (c) return finish('hub.agents', caller, args, c);
    if (r.status === 200 && r.data && Array.isArray(r.data.agents)) {
      return finish('hub.agents', caller, args, {
        ok: true, status: 'done', reason: null, asOf: r.data.as_of || null,
        agents: r.data.agents, limits: r.data.limits || null, source: r.data.source || null,
      });
    }
    return finish('hub.agents', caller, args, { ok: false, status: 'error', reason: `hub.agents: the Hub answered ${r.status}: ${hubWords(r, 'no roster')}` });
  }

  async function thread({ thread_id: threadId, caller } = {}) {
    const id = threadId == null ? '' : String(threadId).trim();
    const args = { thread_id: id };
    if (offReason) return finish('hub.thread', caller, args, offRow('hub.thread'));
    if (!UUID_RE.test(id)) return finish('hub.thread', caller, args, refused('hub.thread: thread_id is not a Hub thread id (hub_ask and hub_agents name them)'));
    // The last 12 messages (four exchanges) — the whole thread is on the Hub;
    // every word read here lands in CARL's context.
    const r = await http('GET', `/api/carl/thread/${id}?limit=${THREAD_READ_LIMIT}`, null, T.get);
    const c = common('hub.thread', r);
    if (c) return finish('hub.thread', caller, args, c);
    const d = r.data || {};
    if (r.status === 200 && d.ok === true) {
      return finish('hub.thread', caller, args, {
        ok: true, status: 'done', reason: null, state: d.state || null,
        agent: d.agent || null, name: d.name || null, threadId: d.thread_id || id, title: d.title || null,
        latest: d.latest || null, total: d.total == null ? null : d.total, messages: Array.isArray(d.messages) ? d.messages : [],
        link: d.link || null,
      });
    }
    if (r.status === 403 || r.status === 404) return finish('hub.thread', caller, args, refused(`hub.thread: ${hubWords(r, 'not a thread CARL opened')}`));
    return finish('hub.thread', caller, args, { ok: false, status: 'error', reason: `hub.thread: the Hub answered ${r.status}: ${hubWords(r, 'no thread')}` });
  }

  async function ask({ agent, text, waitMs, thread_id: threadIdIn, caller } = {}) {
    const t0 = now();
    const who = String(caller || '').trim().toLowerCase() || 'phone';
    const slug = slugOf(agent);
    const q = typeof text === 'string' ? text.trim() : '';
    const wait = clampWait(waitMs);
    const threadIn = threadIdIn == null || threadIdIn === '' ? null : String(threadIdIn).trim();
    const args = { agent: agent == null ? null : String(agent), text: q, waitMs: wait, thread_id: threadIn };
    const done = (res) => finish('hub.ask', who, args, res);
    if (who !== CALLER_OPERATOR) {
      return done(refused("hub.ask is CARL's: the Hub marks every question it carries as CARL's, so only the operator caller (the MCP door) may ask. Lenny asks the agents in the Hub itself: https://example.com"));
    }
    if (offReason) return done(offRow('hub.ask'));
    if (!slug) return done(refused(`hub.ask: unknown agent "${String(agent == null ? '' : agent).slice(0, 40)}" — one of ${AGENT_LIST}`));
    if (!q) return done(refused('hub.ask: text is empty'));
    if (q.length > TEXT_MAX) return done(refused(`hub.ask: the question is ${q.length} characters; the Hub's limit is ${TEXT_MAX}`, { agent: slug }));
    if (threadIn && !UUID_RE.test(threadIn)) return done(refused('hub.ask: thread_id is not a Hub thread id', { agent: slug }));
    const name = nameOf(slug);

    const body = { agent: slug, text: q, sync_ms: Math.min(wait, SYNC_MAX_MS) };
    if (threadIn) body.thread_id = threadIn;
    const r = await http('POST', '/api/carl/ask', body, Math.min(T.post, T.ceiling));
    const c = common('hub.ask', r);
    if (c) {
      // A POST that died on its own clock may have left a turn running on
      // the Hub; hub_agents names CARL's latest thread with each agent.
      if (r.status === 0) c.reason += `; the question may still be running there — hub_agents names your latest thread with ${name}`;
      return done({ ...c, agent: slug });
    }
    const d = r.data || {};

    if (r.status === 200 && d.status === 'finished' && d.reply && typeof d.reply.text === 'string') {
      return done(finishedFrom(slug, d.thread_id || null, d.link, d.reply, t0));
    }
    if (r.status === 409) {
      if (d.status === 'in_flight') {
        return done({
          ok: false, status: 'busy', state: 'in_flight', agent: slug, threadId: d.thread_id || null, link: d.link || null,
          reason: `${name} is still on your earlier question (thread ${d.thread_id || 'unknown'}) — read it with hub_thread; do not ask again`,
        });
      }
      return done({ ok: false, status: 'busy', state: 'busy', agent: slug, reason: `${name} is still answering — wait and ask again` });
    }
    if (r.status === 429) {
      return done(refused(`hub.ask: ${hubWords(r, 'the Hub allows 20 asks an hour')}`, { agent: slug, retryAfterS: d.retry_after_s == null ? null : d.retry_after_s }));
    }
    if (r.status === 202 && d.thread_id && (d.status === 'parked' || d.status === 'queued')) {
      // Parked (the turn outlived the Hub's request) or queued (his question
      // is saved behind a lock): read the thread until it is finished or the
      // wait is spent. Each read nudges the parked turn along on the Hub.
      const id = String(d.thread_id);
      let state = d.status;
      const until = t0 + Math.min(wait, T.ceiling - T.get);
      while (now() < until) {
        await sleep(Math.max(1, Math.min(pollMs, until - now())));
        // limit=1: a poll needs only `latest` (his question and its reply).
        const g = await http('GET', `/api/carl/thread/${id}?limit=1`, null, T.get);
        if (g.status === 401 || g.status === 503) return done({ ...common('hub.ask', g), agent: slug, threadId: id });
        if (g.status === 403 || g.status === 404) return done(refused(`hub.ask: the thread could not be read: ${hubWords(g, 'gone')}`, { agent: slug, threadId: id }));
        if (g.status !== 200 || !g.data) continue;   // a blip: the next read tries again
        state = g.data.state || state;
        const reply = g.data.latest && g.data.latest.reply;
        if (state === 'finished' && reply && typeof reply.text === 'string') {
          return done(finishedFrom(slug, id, g.data.link || d.link, reply, t0));
        }
      }
      return done({
        ok: true, status: 'partial', state, agent: slug, name, threadId: id, link: d.link || null,
        reason: `still working: thread ${id}, ask hub_thread later`, waitedMs: now() - t0,
      });
    }
    if (r.status >= 400 && r.status < 500) return done(refused(`hub.ask: ${hubWords(r, `the Hub refused the ask (${r.status})`)}`, { agent: slug }));
    return done({ ok: false, status: 'error', agent: slug, reason: `hub.ask: the Hub answered ${r.status}: ${hubWords(r, 'no answer')}` });
  }

  function status() {
    return { on: !offReason, reason: offReason || null, url, tokenName };
  }

  return { agents, ask, thread, status };
}

module.exports = {
  createHubDoor, hubConfig, readHubCreds, slugOf, clampWait,
  DEFAULT_URL, DEFAULT_TOKEN_NAME, TOKEN_MIN, TEXT_MAX, WAIT_MAX_MS, WAIT_DEFAULT_MS, SYNC_MAX_MS, POLL_EVERY_MS,
  GET_TIMEOUT_MS, POST_TIMEOUT_MS, ASK_CEILING_MS, SLUGS, NAMES,
};
