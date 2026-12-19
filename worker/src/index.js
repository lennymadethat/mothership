import { agenthubProxy } from './agenthub.js';
import { reconcileTransactions, monthBuckets, reconcileReceipts } from './costs-ledger.js';
import { agentOverview } from './agent-overview.js';
import { agentPanels } from './agent-panels.js';
import { policyStorage, policyRoute } from './llm-policy.js';
import { gatewayRoute, raiseHeld, RAISE_HEADER, signinRoute, GOOGLE_CALLBACK_PATH } from './gateway-approvals.js';
// Mothership Hub — Cloudflare Worker
// Serves the PWA + relays WebSockets between browser clients and machine bridges
// via one MachineRelay Durable Object per machine. Everything under /api/* is
// gated by HUB_TOKEN (Authorization: Bearer or ?token=).

import { healthSnapshot, healthLog } from './health.js';
import { archiveChatMedia } from './chat-media.js';
import { BRIEF_HOST, briefFrontDoor, briefPair } from './brief-app.js';

const enc = new TextEncoder();

/* ---------------- auth ---------------- */

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function extractToken(request, url) {
  const h = request.headers.get('Authorization') || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return url.searchParams.get('token') || '';
}

// length-independent-ish constant-time string compare (both are fixed-width b64url sigs)
function timingSafeEq(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// HMAC-SHA256(key=HUB_TOKEN) → b64url. Used to mint/verify the session cookie
// WITHOUT ever putting the token itself in a URL, cookie, or client.
async function hmacB64url(keyStr, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(keyStr), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return b64url(sig);
}

// ms_sess cookie = "<exp>.<HMAC(ms_sess.<exp>)>" — a short-lived, HttpOnly bearer
// that <img>/<video>/WebSocket carry automatically (they can't send an Auth header).
// It contains NO reusable secret; it only proves the holder once knew HUB_TOKEN,
// and it self-expires. Rotating HUB_TOKEN invalidates every outstanding cookie.
async function mintSessionCookie(env) {
  const exp = Math.floor(Date.now() / 1000) + 30 * 86400; // 30 days
  const sig = await hmacB64url(env.HUB_TOKEN, `ms_sess.${exp}`);
  return `ms_sess=${exp}.${sig}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`;
}

async function cookieAuthed(request, env) {
  const m = /(?:^|;\s*)ms_sess=([^;]+)/.exec(request.headers.get('Cookie') || '');
  if (!m) return false;
  const val = decodeURIComponent(m[1]);
  const dot = val.lastIndexOf('.');
  if (dot <= 0) return false;
  const exp = parseInt(val.slice(0, dot), 10);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const expected = await hmacB64url(env.HUB_TOKEN, `ms_sess.${exp}`);
  return timingSafeEq(val.slice(dot + 1), expected);
}

// The image-resizing pipeline re-fetches our own URL from the edge and does NOT
// carry our Authorization header, so the inner hop proves itself with a
// path-scoped HMAC instead. Minting one still requires HUB_TOKEN; it grants
// nothing beyond the exact path it was signed for.
async function internalSigOk(url, env) {
  const sig = url.searchParams.get('_i');
  if (!sig || !env.HUB_TOKEN) return false;
  return timingSafeEq(sig, await hmacB64url(env.HUB_TOKEN, `resize.${url.pathname}`));
}

async function authed(request, url, env) {
  if (!env.HUB_TOKEN) return true; // open mode — no token configured; the unguessable URL is the only gate
  const t = extractToken(request, url);
  if (t && (await sha256hex(t)) === (await sha256hex(env.HUB_TOKEN))) return true;
  if (await internalSigOk(url, env)) return true;
  // <img>/<video>/WS can't send a Bearer header → they ride the HttpOnly cookie instead
  return cookieAuthed(request, env);
}

/* ---------------- helpers ---------------- */

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });

const MACHINE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Default machine for the token-free /api/status door (rir-sentinel /
// rir-telegram-bot read this without a HUB_TOKEN). Overridable per-env via
// the DEFAULT_MACHINE var; "workstation" matches bridge/config.example.json.
const DEFAULT_MACHINE = 'workstation';

// Same 150s staleness rule /api/machines uses (see the comment there for the
// budget this clears: 30s bridge ping + 60s KV edge cache + margin).
function machineStatusFields(name, row) {
  const now = Date.now();
  const lastSeen = row && row.lastSeen;
  const online = !!(row && row.online) && !!lastSeen && now - lastSeen < 150_000;
  return {
    machine: name,
    online,
    lastSeenAgeSec: lastSeen ? Math.max(0, Math.round((now - lastSeen) / 1000)) : null,
    bridgeVersion: (row && row.info && row.info.bridgeVersion) || null,
  };
}

// Persistent-session lane (slice 0b). Must stay identical to AGENT_KEY_RE in
// bridge/bridge.js — the bridge turns the slug straight into a working
// directory, so this is a security boundary, not a tidiness check.
const AGENT_KEY_RE = /^agents:[a-z][a-z0-9-]{0,31}$/;
const SESS_GROUPS_PREFIX = 'prefs:sess-groups:';
const SESS_GROUPS_MACHINE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

function sessGroupsKvKey(machine) {
  const m = String(machine || '').trim();
  if (!SESS_GROUPS_MACHINE_RE.test(m)) return '';
  return `${SESS_GROUPS_PREFIX}${m.toLowerCase()}`;
}

function exclusiveSessGroups(list) {
  if (!Array.isArray(list) || list.length < 2) return list || [];
  const ranked = list
    .map((g, i) => ({ g, i, t: Number(g.updatedAt || g.createdAt || 0) }))
    .sort((a, b) => b.t - a.t || b.i - a.i);
  const claimed = new Set();
  const kept = new Map();
  for (const { g, i } of ranked) {
    const orig = g.keys;
    const keys = orig.filter((k) => !claimed.has(k));
    if (!keys.length || (keys.length < orig.length && keys.length < 2)) continue;
    keys.forEach((k) => claimed.add(k));
    kept.set(i, keys.length === orig.length ? g : { ...g, keys });
  }
  return list.map((_, i) => kept.get(i)).filter(Boolean);
}

function sanitizeSessGroups(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const g of list.slice(0, 48)) {
    const id = String(g?.id || '').slice(0, 48);
    if (!id || seen.has(id)) continue;
    const keys = [...new Set((g?.keys || []).map((k) => String(k || '').slice(0, 96)).filter(Boolean))].slice(0, 48);
    if (!keys.length) continue;
    seen.add(id);
    out.push({
      id,
      name: String(g?.name || 'Group').trim().slice(0, 48) || 'Group',
      keys,
      createdAt: Number(g?.createdAt) || Date.now(),
      updatedAt: Number(g?.updatedAt) || Number(g?.createdAt) || Date.now(),
    });
  }
  return exclusiveSessGroups(out);
}

async function loadSessGroups(env, machine) {
  const key = sessGroupsKvKey(machine);
  if (!key) return [];
  const raw = await env.HUB_KV.get(key, 'json');
  return sanitizeSessGroups(raw);
}

async function saveSessGroups(env, machine, groups) {
  const key = sessGroupsKvKey(machine);
  if (!key) return null;
  const next = sanitizeSessGroups(groups);
  await env.HUB_KV.put(key, JSON.stringify(next));
  return next;
}

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* ---------------- web push (VAPID, payload-free) ---------------- */

async function vapidJwt(env, audience) {
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64url(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'mailto:operator@example.com',
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(sig)}`;
}

// Returns real counts instead of swallowing every outcome — a caller (the
// /api/alert watchdog lane) needs to know whether the alert actually reached
// anyone, not just that the loop finished.
export async function sendPushToAll(env) {
  const list = await env.HUB_KV.list({ prefix: 'push:sub:' });
  const subscribers = list.keys.length;
  let sent = 0;
  let failed = 0;
  await Promise.all(list.keys.map(async ({ name }) => {
    try {
      const sub = JSON.parse(await env.HUB_KV.get(name));
      const aud = new URL(sub.endpoint).origin;
      const jwt = await vapidJwt(env, aud);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
          TTL: '300',
          Urgency: 'high',
        },
      });
      if (res.status === 404 || res.status === 410) {
        await env.HUB_KV.delete(name);
        failed++;
        console.error('sendPushToAll: stale subscription pruned', name, res.status);
      } else if (!res.ok) {
        failed++;
        console.error('sendPushToAll: push failed', name, res.status);
      } else {
        sent++;
      }
    } catch (e) {
      failed++;
      console.error('sendPushToAll: push threw', name, String((e && e.message) || e));
    }
  }));
  return { sent, failed, subscribers };
}

/** The SuperCARL fields a notification may carry, validated (the SW trusts these for its buttons). */
export function superCarlFields(x) {
  if (!x || typeof x !== 'object') return null;
  const id = typeof x.id === 'string' && /^n-[0-9a-f]{8,40}$/.test(x.id) ? x.id : null;
  if (!id) return null;
  const path = typeof x.path === 'string' && /^\/(#\/[A-Za-z0-9_\-/?=&%.:]*)?$/.test(x.path) ? x.path.slice(0, 300) : '/';
  const kind = ['decision', 'waiting', 'needs-you', 'finished', 'failed', 'carl-report'].includes(x.kind) ? x.kind : 'finished';
  const src = x.source && typeof x.source === 'object' ? x.source : {};
  return {
    id, kind, path,
    at: Number.isFinite(Number(x.at)) ? Number(x.at) : Date.now(),
    silent: x.silent === true,
    canProceed: x.canProceed === true && kind === 'decision',
    action: x.action && typeof x.action.proposedAction === 'string' ? { proposedAction: x.action.proposedAction.slice(0, 200) } : null,
    source: { type: String(src.type || '').slice(0, 12), name: String(src.name || '').slice(0, 80) },
  };
}

export async function recordNotification(env, notif) {
  const key = 'notifications';
  const cur = JSON.parse((await env.HUB_KV.get(key)) || '[]');
  cur.unshift({ ...notif, ts: Date.now() });
  await env.HUB_KV.put(key, JSON.stringify(cur.slice(0, 100)));
}

/* ---------------- fleet (Cloudflare API) ---------------- */

async function getFleet(env) {
  const cached = await env.HUB_KV.get('fleet:cache');
  if (cached) return JSON.parse(cached);
  if (!env.CF_API_TOKEN) return { error: 'CF_API_TOKEN not configured', workers: [] };
  const api = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/workers`;
  const hdrs = { Authorization: `Bearer ${env.CF_API_TOKEN}` };
  const res = await fetch(`${api}/scripts`, { headers: hdrs });
  const body = await res.json();
  if (!body.success) return { error: 'CF API error', detail: body.errors, workers: [] };
  const scripts = body.result || [];
  const workers = [];
  // schedules in batches of 10 to stay polite on subrequests
  for (let i = 0; i < scripts.length; i += 10) {
    const batch = scripts.slice(i, i + 10);
    const rows = await Promise.all(batch.map(async (s) => {
      let crons = [];
      try {
        const r = await fetch(`${api}/scripts/${s.id}/schedules`, { headers: hdrs });
        const j = await r.json();
        crons = (j.result?.schedules || []).map((c) => c.cron);
      } catch { /* schedules are optional decoration */ }
      return { name: s.id, modified: s.modified_on, created: s.created_on, crons };
    }));
    workers.push(...rows);
  }
  workers.sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
  const fleet = { fetched: Date.now(), workers };
  await env.HUB_KV.put('fleet:cache', JSON.stringify(fleet), { expirationTtl: 600 });
  return fleet;
}

/* ---------------- fleet metrics (CF GraphQL analytics, 7 days) ---------------- */

async function getFleetMetrics(env) {
  const cached = await env.HUB_KV.get('fleet:metrics');
  if (cached) return JSON.parse(cached);
  const token = env.CF_ANALYTICS_TOKEN || env.CF_API_TOKEN;
  if (!token) return { error: 'analytics token not configured', metrics: {} };
  const day = 86_400_000;
  const d = (ts) => new Date(ts).toISOString().slice(0, 10);
  const query = `query { viewer { accounts(filter: {accountTag: "${env.ACCOUNT_ID}"}) {
    workersInvocationsAdaptive(limit: 1000, filter: {date_geq: "${d(Date.now() - 7 * day)}", date_leq: "${d(Date.now())}"}) {
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 }
      dimensions { scriptName }
    } } } }`;
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const body = await res.json();
  const rows = body?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (!rows) return { error: 'CF GraphQL error', detail: body?.errors || null, metrics: {} };
  const metrics = {};
  for (const r of rows) {
    const name = r.dimensions?.scriptName;
    if (!name || name === '__unknown__') continue;
    const m = metrics[name] || (metrics[name] = { requests: 0, errors: 0, subrequests: 0, cpuMs: 0 });
    m.requests += r.sum?.requests || 0;
    m.errors += r.sum?.errors || 0;
    m.subrequests += r.sum?.subrequests || 0;
    m.cpuMs += ((r.sum?.requests || 0) * (r.quantiles?.cpuTimeP50 || 0)) / 1000; // p50 µs × requests ≈ total ms
  }
  // Workers Standard marginal pricing: $0.30/M requests + $0.02/M CPU-ms (ignores plan-included allowances)
  for (const m of Object.values(metrics)) {
    m.cpuMs = Math.round(m.cpuMs);
    m.costUsd = (m.requests * 0.30 + m.cpuMs * 0.02) / 1e6;
  }
  const out = { fetched: Date.now(), days: 7, metrics };
  await env.HUB_KV.put('fleet:metrics', JSON.stringify(out), { expirationTtl: 600 });
  return out;
}

/* ---------------- R2: ingest thumbnails + generated-image library ----------------
   Every bucket here is READ-ONLY and reachable only through these HUB_TOKEN-gated
   routes (<img> rides the HttpOnly ms_sess cookie). Nothing is made public. */

// id → { binding, label, source } — the buckets the Library album is built from
const GALLERY_BUCKETS = [
  { id: 'nb', binding: 'GAL_NB', label: 'Nano Banana', source: 'generated' },
  { id: 'rico', binding: 'GAL_RICO', label: 'Writer', source: 'generated' },
  { id: 'flip', binding: 'GAL_FLIP', label: 'Inventory Desk', source: 'captured' },
];

const MEDIA_EXT = /\.(png|jpe?g|webp|gif|avif|bmp|mp4|m4v|webm|mov)$/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;

function mimeFor(key) {
  const e = (key.split('.').pop() || '').toLowerCase();
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
    gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp',
    mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  }[e] || 'application/octet-stream';
}

// R2 caps a list page at 1000 keys; these buckets are small, but page anyway.
async function listBucket(bucket, cap = 1000) {
  const out = [];
  let cursor;
  do {
    const page = await bucket.list({ limit: 500, cursor });
    for (const o of page.objects) out.push(o);
    cursor = page.truncated ? page.cursor : null;
  } while (cursor && out.length < cap);
  return out;
}

async function getGallery(env) {
  const cached = await env.HUB_KV.get('gallery:cache');
  if (cached) return JSON.parse(cached);
  const items = [];
  for (const b of GALLERY_BUCKETS) {
    const bucket = env[b.binding];
    if (!bucket) continue;
    try {
      for (const o of await listBucket(bucket)) {
        if (!MEDIA_EXT.test(o.key)) continue;
        items.push({
          id: `${b.id}/${o.key}`,
          bucket: b.id,
          label: b.label,
          source: b.source,
          key: o.key,
          name: o.key.split('/').pop(),
          size: o.size,
          when: new Date(o.uploaded).getTime(),
          kind: VIDEO_EXT.test(o.key) ? 'vid' : 'img',
        });
      }
    } catch { /* one unreachable bucket must not blank the whole album */ }
  }
  items.sort((a, b) => b.when - a.when);
  const out = { fetched: Date.now(), items };
  await env.HUB_KV.put('gallery:cache', JSON.stringify(out), { expirationTtl: 300 });
  return out;
}

/* A generated PNG runs ~2 MB — 200 of those in a grid is a phone-killer. When a
   tile asks for ?w=<px> we re-fetch our OWN (already-authenticated) object route
   through Cloudflare's image pipeline, which hands back a ~15 KB webp/jpeg.
   The `w` param is stripped from the inner request, so it can't recurse. */
async function resized(url, env, width) {
  const inner = new URL(url);
  inner.searchParams.delete('w');
  if (env.HUB_TOKEN) inner.searchParams.set('_i', await hmacB64url(env.HUB_TOKEN, `resize.${inner.pathname}`));
  const res = await fetch(inner.toString(), {
    cf: { image: { width, quality: 72, fit: 'scale-down', format: 'auto' } },
  });
  if (!res.ok || !(res.headers.get('cf-resized') || '').includes('ok')) return null;
  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', 'private, max-age=604800');
  out.headers.delete('Content-Disposition');
  return out;
}

/* Parse a single-range `Range: bytes=…` header against a known total size.
   Returns null for "no/unusable range" (caller sends the whole thing) and
   `{ unsatisfiable: true }` when the range sits past the end of the object.
   Only one range is honoured — multipart/byteranges is not worth it here and
   no browser needs it for media playback. */
function parseRange(header, total) {
  if (!header || !Number.isFinite(total) || total <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  let start, end;
  if (rawStart === '') {
    if (rawEnd === '') return null;
    const len = parseInt(rawEnd, 10); // suffix form: last N bytes
    if (!len) return { unsatisfiable: true };
    start = Math.max(0, total - len);
    end = total - 1;
  } else {
    start = parseInt(rawStart, 10);
    end = rawEnd === '' ? total - 1 : Math.min(parseInt(rawEnd, 10), total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return { unsatisfiable: true };
  if (start >= total) return { unsatisfiable: true };
  return { start, end, length: end - start + 1 };
}

/* Stream one R2 object back as real media (so <img>/<video> just work).
   `range` is a parseRange() result; R2's own `.get(key, {range})` did the seek,
   so all we do here is dress it as a 206. Byte ranges are NOT optional for
   video: without them a <video> can't seek at all, and iOS Safari refuses to
   play a media response that answers its probe request with a 200. */
function r2Response(obj, key, download, range) {
  const mime = mimeFor(key);
  const name = (key.split('/').pop() || 'file').replace(/[^\w.\- ()[\]]/g, '_');
  const headers = {
    'Content-Type': mime,
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${name}"`,
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Accept-Ranges': 'bytes',
  };
  const total = obj.size != null ? obj.size : null;
  if (range && total != null) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${total}`;
    headers['Content-Length'] = String(range.length);
    return new Response(obj.body, { status: 206, headers });
  }
  if (total != null) headers['Content-Length'] = String(total);
  return new Response(obj.body, { headers });
}

/* ---------------- Durable Object: one per machine ---------------- */

export class MachineRelay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.lastKvWrite = 0;
    // What this instance last WROTE as machines:<m>.online (true/false), or
    // null when it hasn't written yet (fresh instance, incl. after
    // hibernation). Lets a ping tell whether the registry needs healing
    // without a KV read of its own — see the `ping` case.
    this.lastOnlineKnown = null;
  }

  machineName() {
    return this.ctx.storage.get('machine'); // promise
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = request.headers.get('X-MS-Role');
    if (role === 'llm-policy') return this.ctx.blockConcurrencyWhile(() => policyStorage(request, this.ctx.storage));
    const machine = request.headers.get('X-MS-Machine');
    if (role === 'file') return this.fileFetch(url, request);
    if (role === 'ask') return this.askFetch(request);
    // Persistent-session lane (slice 0b) — parallel to `ask`, never through it.
    if (role === 'agent') return this.agentFetch(url, request);
    // CARL's desk over plain HTTP (2026-10-09): the Ops app's admin window.
    if (role === 'opdoor') return this.opDoorFetch(url, request);
    // Ladder Control (2026-11-15): the desk page's /api/ladders* doors,
    // relayed to the bridge's ladder door (the token lives on Workstation).
    // The Gate Dashboard + Registry pages' /api/gate/* doors ride the
    // same role (2026-11-15, later the same day).
    if (role === 'laddoor') return this.ladderDoorFetch(url, request);
    if (role === 'scdoor') return this.superCarlFetch(request);
    // Agent Core slice 40 (AD1): a Workstation-raised gateway card's answer, from gateway-approvals.js only.
    if (role === 'gwdoor') return this.gatewayDoorFetch(request);
    if (role === 'kick') {
      const closed = this.kickBridge('admin kick');
      // Mark offline immediately so the phone doesn't sit on a ghost "online"
      // while the agent is mid-reconnect.
      if (machine) {
        await this.updateRegistry(machine, { online: false });
        this.lastKvWrite = 0;
        this.broadcastClients(JSON.stringify({ type: 'machine.offline', machine }));
      }
      return json({ ok: true, closed, machine });
    }
    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 400);
    await this.ctx.storage.put('machine', machine);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (role === 'bridge') {
      // replace any previous bridge socket
      for (const ws of this.ctx.getWebSockets('bridge')) { try { ws.close(1012, 'replaced'); } catch {} }
      this.ctx.acceptWebSocket(server, ['bridge']);
      server.serializeAttachment({ role: 'bridge', machine });
    } else {
      const clientId = crypto.randomUUID();
      this.ctx.acceptWebSocket(server, ['client', `c:${clientId}`]);
      server.serializeAttachment({ role: 'client', machine, clientId });
      const online = !!this.bridgeSocket();
      server.send(JSON.stringify({ type: 'hub.hello', machine, online, clientId }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---- file streaming: GET /api/machine/<m>/file?path=… → bridge streams
     base64 chunks over its WS, we pipe decoded bytes into a real HTTP response
     so <img>/<video> on the phone work natively. Ack-per-chunk = flow control:
     the bridge never runs ahead of what the phone has actually consumed. ---- */

  async fileFetch(url, request) {
    const bridge = this.bridgeSocket();
    if (!bridge) return json({ error: 'machine offline' }, 503);
    const p = url.searchParams.get('path') || '';
    if (!p) return json({ error: 'path required' }, 400);
    // The bridge does the seek — it's the only side that knows the file size
    // when the request arrives. A bridge too old to understand `range` just
    // ignores it and streams the whole file, which is a legal 200.
    const rangeHdr = request ? (request.headers.get('Range') || '') : '';
    const fileId = crypto.randomUUID();
    this.files ||= new Map();
    const { readable, writable } = new TransformStream();
    const st = { writer: writable.getWriter(), chain: Promise.resolve(), timer: null, onMeta: null };
    this.files.set(fileId, st);
    st.bump = () => {
      clearTimeout(st.timer);
      st.timer = setTimeout(() => this.fileAbort(fileId, 'stalled'), 30_000);
    };
    st.bump();
    const metaP = new Promise((res) => { st.onMeta = res; setTimeout(() => res(null), 15_000); });
    try { bridge.send(JSON.stringify({ type: 'file.fetch', fileId, path: p, range: rangeHdr })); }
    catch { clearTimeout(st.timer); this.files.delete(fileId); return json({ error: 'bridge unreachable' }, 502); }
    const meta = await metaP;
    if (!meta) { this.fileAbort(fileId, 'no meta'); return json({ error: 'machine did not answer' }, 504); }
    if (meta.error) {
      clearTimeout(st.timer);
      this.files.delete(fileId);
      if (meta.unsatisfiable) {
        return new Response('range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${meta.size || 0}`, 'Accept-Ranges': 'bytes' },
        });
      }
      return json({ error: meta.error }, 404);
    }
    const name = String(meta.name || 'file').replace(/[^\w.\- ()[\]]/g, '_');
    // never render active content (HTML/SVG/XML) inline on the app origin —
    // force download instead; the sandbox CSP defangs anything that slips through
    const mime = String(meta.mime || 'application/octet-stream');
    const dangerous = /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|application\/xml|text\/xml)/i.test(mime);
    const headers = {
      'Content-Type': dangerous ? 'application/octet-stream' : mime,
      'Content-Disposition': `${(url.searchParams.get('dl') || dangerous) ? 'attachment' : 'inline'}; filename="${name}"`,
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:;",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, max-age=300',
      'Accept-Ranges': 'bytes',
    };
    // meta.size is always the FULL file; rangeStart/rangeEnd (when the bridge
    // honoured a Range) describe the slice actually coming down the socket.
    const ranged = Number.isFinite(meta.rangeStart) && Number.isFinite(meta.rangeEnd) && Number.isFinite(meta.size);
    if (ranged) {
      headers['Content-Range'] = `bytes ${meta.rangeStart}-${meta.rangeEnd}/${meta.size}`;
      headers['Content-Length'] = String(meta.rangeEnd - meta.rangeStart + 1);
      return new Response(readable, { status: 206, headers });
    }
    if (Number.isFinite(meta.size)) headers['Content-Length'] = String(meta.size);
    return new Response(readable, { headers });
  }

  fileAbort(fileId, reason) {
    const st = this.files?.get(fileId);
    if (!st) return;
    clearTimeout(st.timer);
    this.files.delete(fileId);
    if (st.onMeta) { const f = st.onMeta; st.onMeta = null; f(null); }
    try { st.writer.abort(reason || 'aborted'); } catch {}
    const b = this.bridgeSocket();
    if (b) { try { b.send(JSON.stringify({ type: 'file.cancel', fileId })); } catch {} }
  }

  /* ---- ask: HTTP in, one answer out ------------------------------------
     The relay is WebSocket-only, but CARL's worker is an HTTP caller, so this
     turns one request into a `carl.ask` over the bridge socket and resolves
     when the bridge replies with the matching `res` id. Same shape as
     fileFetch above (send over WS, complete an HTTP promise), just single-shot.
     The DEADLINE IS THE POINT: the bridge has frozen before with its socket
     still ESTABLISHED, and a caller that waits forever on that is exactly the
     failure this must not reintroduce — a timeout here lets CARL fall back to
     the API and answer anyway. */
  async askFetch(request) {
    if (request.method !== 'POST') return json({ error: 'POST required' }, 405);
    const bridge = this.bridgeSocket();
    if (!bridge) return json({ error: 'machine offline' }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const prompt = String(body?.prompt || '');
    if (!prompt) return json({ error: 'prompt required' }, 400);

    // Cap below the caller's own budget so we answer before they give up.
    const budget = Math.min(Math.max(Number(body?.timeoutMs) || 90_000, 10_000), 200_000);
    const id = `ask${crypto.randomUUID()}`;
    this.asks ||= new Map();

    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.asks.delete(id);
        resolve({ error: 'bridge timeout' });
      }, budget);
      this.asks.set(id, (res) => { clearTimeout(timer); this.asks.delete(id); resolve(res); });
      try {
        bridge.send(JSON.stringify({
          type: 'carl.ask', id, prompt,
          provider: body?.provider || undefined,
          model: body?.model || undefined,
          cwd: body?.cwd || undefined,
          // v1.9.21: per-run effort + persona system prompt (Agent Hub agents)
          effort: body?.effort || undefined,
          system: body?.system || undefined,
          // Give the bridge a slightly shorter fuse so its own timeout fires
          // first and we get a `partial` back instead of a bare gateway error.
          timeoutMs: Math.max(budget - 5_000, 10_000),
        }));
      } catch (e) {
        clearTimeout(timer);
        this.asks.delete(id);
        resolve({ error: `relay failed: ${e.message}` });
      }
    });

    if (answer.error) return json(answer, answer.error === 'machine offline' ? 503 : 504);
    return json(answer);
  }

  /* ---- persistent agent sessions (slice 0b) -----------------------------
     START-THEN-POLL. `ask` above holds an HTTP request open for the whole run;
     that is fine for CARL's ~60s turn and wrong for a AgentHub agent turn
     that can take many minutes (Cloudflare would cut it, and a retry would
     double-run the agent). So: POST .../ask returns 202 with a runId as soon
     as the bridge has ACCEPTED the work, the bridge pushes
     `agent.session.done` whenever it finishes, and the caller polls
     GET .../run/<runId>.

     The run record lives in a Map AND in DO storage, because the poll can
     easily outlive the DO instance that took the ask (eviction is normal, not
     an error) — an answer that only existed in memory would read as 'unknown'
     and the caller would re-run a turn that already happened. */

  agentAckId() { return `ags${crypto.randomUUID()}`; }

  /** One request to the bridge, resolved by its matching `res`. Raw reply. */
  async agentCall(payload, budget = 20_000) {
    const bridge = this.bridgeSocket();
    if (!bridge) return { error: 'machine offline' };
    const id = this.agentAckId();
    this.agentAcks ||= new Map();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.agentAcks.delete(id); resolve({ error: 'bridge timeout' }); }, budget);
      this.agentAcks.set(id, (res) => { clearTimeout(timer); this.agentAcks.delete(id); resolve(res); });
      try { bridge.send(JSON.stringify({ ...payload, id })); }
      catch (e) {
        clearTimeout(timer);
        this.agentAcks.delete(id);
        resolve({ error: `relay failed: ${e.message}` });
      }
    });
  }

  /** Park a run record. Prunes anything older than 6h on every write. */
  async agentRunPut(runId, rec) {
    this.agentRuns ||= new Map();
    this.agentRuns.set(runId, rec);
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [id, r] of this.agentRuns) {
      if (((r && (r.finished_at || r.started_at)) || 0) < cutoff) this.agentRuns.delete(id);
    }
    // Storage keeps a capped copy: a huge reply must never fail the write that
    // is the ONLY durable record of the turn. Memory still holds the full text.
    const MAX = 90_000;
    const clipped = (rec.text || '').length > MAX
      ? { ...rec, text: rec.text.slice(0, MAX), truncated: true }
      : rec;
    try {
      await this.ctx.storage.put(`agentrun:${runId}`, clipped);
    } catch {
      try { await this.ctx.storage.put(`agentrun:${runId}`, { ...clipped, text: (clipped.text || '').slice(0, 20_000), truncated: true }); } catch {}
    }
    try {
      const all = await this.ctx.storage.list({ prefix: 'agentrun:' });
      const dead = [];
      for (const [k, v] of all) {
        if (((v && (v.finished_at || v.started_at)) || 0) < cutoff) dead.push(k);
        if (dead.length >= 128) break;
      }
      if (dead.length) await this.ctx.storage.delete(dead);
    } catch {}
  }

  async agentRunGet(runId) {
    this.agentRuns ||= new Map();
    const mem = this.agentRuns.get(runId);
    if (mem) return mem;
    try {
      const st = await this.ctx.storage.get(`agentrun:${runId}`);
      if (st) { this.agentRuns.set(runId, st); return st; }
    } catch {}
    return null;
  }

  /* ---- CARL's desk over HTTP (2026-10-09) --------------------------------
     The Ops app's chat panel is "just another window" to the held super CARL
     when Lenny is signed in as admin (carl-worker checks that, then calls here
     with HUB_TOKEN). It speaks the SAME bridge verbs the #/talk page does —
     op.say with caller 'desktop' through the one client door, op.desk to read
     the reply — so no bridge change: the desk records it as his own message
     and CARL answers it like any other.
       POST .../carl/say  {text, clientMsgId} -> {ok, saidId} | {ok:false, pending:'starting'|'checking', reason}
       GET  .../carl/desk?sinceTs=<ms>        -> {ok, turns, states, state}
     `say` is safe to repeat with the same clientMsgId (the door answers
     repeat:true), which is how a caller rides out a start or a self-check:
     it is told `pending` and simply sends again a few seconds later. */
  /* SuperCARL's notification buttons over plain HTTP (the service worker has no socket). */
  async superCarlFetch(request) {
    if (!this.bridgeSocket()) return json({ ok: false, status: 'offline', reason: 'Workstation is offline' }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, reason: 'bad json' }, 400); }
    const r = await this.agentCall({ type: 'supercarl.act', noticeId: body.noticeId, action: body.action, caller: 'phone', device: 'phone notification' }, 45_000);
    if (r.error) return json({ ok: false, reason: r.error }, r.error === 'machine offline' ? 503 : 504);
    return json({ ok: r.ok !== false, status: r.status || null, reason: r.reason || null, repeat: !!r.repeat, receipt: r.receipt || null }, r.ok === false ? 409 : 200);
  }

  /* Agent Core slice 40 (AD1): Lenny's signed answer to a gateway card raised ON this machine goes to its bridge
     as one `gateway.approval` frame; the bridge files it (lib/gateway-inbox.js) and its reply is the read-back.
     heard:false = the bridge is offline or did not answer, so the row says "Signed, not delivered yet; tap again".
     Reached only through gateway-approvals.js deliver() (the top-level router has no path to role 'gwdoor'). */
  async gatewayDoorFetch(request) {
    if (request.method !== 'POST') return json({ heard: false, reason: 'POST required' }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ heard: false, reason: 'bad json' }, 400); }
    if (!body || !/^card_[0-9a-f]{24}$/.test(String(body.card_id || '')) || !['yes', 'no'].includes(body.decision)) return json({ heard: false, reason: 'not a gateway answer' }, 400);
    if (!this.bridgeSocket()) return json({ heard: false, reason: 'Workstation is offline' }, 503);
    const frame = { type: 'gateway.approval', card_id: body.card_id, decision: body.decision };
    if (body.decision === 'yes') frame.approval = body.approval;
    // Case (mm): the words Lenny tapped (rendered from the signed fields by gateway-approvals.js) ride with the approval.
    if (body.decision === 'yes' && body.shown && typeof body.shown === 'object' && !Array.isArray(body.shown)) frame.shown = body.shown;
    const r = await this.agentCall(frame, 20_000);
    if (r.error) return json({ heard: false, reason: r.error === 'machine offline' ? 'Workstation is offline' : r.error }, r.error === 'machine offline' ? 503 : 504);
    return json({ heard: true, ok: r.ok === true, status: r.status || null, code: r.code || null, reason: r.reason || null, file: r.file || null });
  }

  async opDoorFetch(url, request) {
    const m = url.pathname.match(/^\/api\/machine\/[a-z0-9-]+\/carl\/(say|desk)$/);
    if (!m) return json({ error: 'not found' }, 404);
    if (!this.bridgeSocket()) return json({ ok: false, status: 'offline', reason: 'Workstation is offline' }, 503);
    if (m[1] === 'desk') {
      if (request.method !== 'GET') return json({ error: 'GET required' }, 405);
      const since = Number(url.searchParams.get('sinceTs'));
      const r = await this.agentCall({ type: 'op.desk', ...(Number.isFinite(since) && since > 0 ? { sinceTs: since } : { tail: 20 }) }, 20_000);
      if (r.error) return json({ ok: false, reason: r.error }, r.error === 'machine offline' ? 503 : 504);
      const st = r.state || {};
      return json({ ok: r.ok !== false, reason: r.reason || null, turns: r.turns || [], states: r.states || {},
        state: { state: st.state || null, model: st.model || null } });
    }
    if (request.method !== 'POST') return json({ error: 'POST required' }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ ok: false, reason: 'bad json' }, 400); }
    const text = String(body?.text || '').slice(0, 7500);
    const clientMsgId = String(body?.clientMsgId || '').slice(0, 80);
    if (!text.trim() || !/^[A-Za-z0-9_-]{8,80}$/.test(clientMsgId)) return json({ ok: false, reason: 'text and clientMsgId required' }, 400);
    const r = await this.agentCall({ type: 'op.say', text, clientMsgId, caller: 'desktop' }, 45_000);
    if (r.error) return json({ ok: false, reason: r.error }, r.error === 'machine offline' ? 503 : 504);
    if (r.ok && r.saidId) return json({ ok: true, saidId: r.saidId, repeat: !!r.repeat });
    const why = String(r.reason || '');
    // Not running (off / dead / stopped): bring him back on the same session.
    if (/is not running/i.test(why)) {
      const s = await this.agentCall({ type: 'op.start', resume: true, caller: 'desktop' }, 60_000);
      return json({ ok: false, pending: 'starting', reason: s.reason || s.error || 'starting CARL' });
    }
    // Fresh start whose launch changed: the turn-1 self-check must pass first.
    if (/self-check/i.test(why) && !/failed self-check/i.test(why)) {
      if (!/already running/i.test(why)) {
        await this.agentCall({ type: 'op.say', selfCheck: true, clientMsgId: `check-rir-${crypto.randomUUID()}`, caller: 'desktop' }, 45_000);
      }
      return json({ ok: false, pending: 'checking', reason: 'CARL is checking himself before his first message' });
    }
    return json({ ok: false, reason: why || 'CARL refused the message' }, 409);
  }

  /* Ladder Control doors (2026-11-15). The hub Worker's /api/ladders,
     /api/registry and /api/ladders/<name>/<action> routes (all behind
     authed() in the fetch handler) forward here; this handler validates
     the shape and relays ONE message to the bridge's ladder door
     (dispatch case 'ladders.api'), which alone holds the counting
     gate's admin token — read by name from .env.master on Workstation,
     injected there, never sent to the browser and never held by this
     Worker. The bridge answers {status, text} = the gate's own reply,
     passed through untouched.
     Gate Dashboard + Registry (2026-11-15, later the same day): the
     desk's /api/gate/dashboard and /api/gate/registry routes forward
     here too, as doors 'dashboard' and 'gate-registry' — both read the
     gate's /registry readout through the same relay (the gate's human
     pages moved onto this desk; its JSON data door stays the source). */
  async ladderDoorFetch(url, request) {
    const path = url.pathname;
    let door = null, name = null, action = null;
    if (path === '/api/ladders' && request.method === 'GET') door = 'data';
    else if (path === '/api/registry' && request.method === 'GET') door = 'registry';
    else if (path === '/api/gate/dashboard' && request.method === 'GET') door = 'dashboard';
    else if (path === '/api/gate/registry' && request.method === 'GET') door = 'gate-registry';
    else if (path === '/api/gate/credits' && request.method === 'GET') door = 'credits';
    else if (path === '/api/gate/models' && request.method === 'GET') door = 'models';
    else if (path === '/api/gate/chain/verify' && request.method === 'GET') door = 'chain-verify';
    else {
      const m = path.match(/^\/api\/ladders\/([a-z0-9][a-z0-9-]{0,39})\/(save|activate|discard|reset)$/);
      if (m && request.method === 'POST') { door = 'admin'; name = m[1]; action = m[2]; }
      const cm = path.match(/^\/api\/gate\/credits\/([a-z0-9][a-z0-9-]{0,39})\/save$/);
      if (cm && request.method === 'POST') { door = 'credits-save'; name = cm[1]; }
      // Owner session controls (checklist D9, Nov 15, 2026): the manual
      // switch + owner pin for a held session, executed by the gate.
      const sm = path.match(/^\/api\/gate\/session\/(switch|pin|unpin)$/);
      if (sm && request.method === 'POST') { door = 'session-' + sm[1]; }
      // Option B owner unlatch (Nov 17, 2026): the Dashboard's unlatch
      // control on a latched pool. The bridge's ladder door takes a
      // fresh vendor-meter reading and the gate judges it; the gate's
      // verdict passes back untouched.
      const pm = path.match(/^\/api\/gate\/pools\/([a-z0-9][a-z0-9-]{0,63})\/unlatch$/);
      if (pm && request.method === 'POST') { door = 'pool-unlatch'; name = pm[1]; }
    }
    if (!door) return json({ error: 'not found' }, 404);
    if (!this.bridgeSocket()) return json({ error: 'machine offline - Workstation bridge is not connected' }, 503);
    let bodyText = '';
    if (door === 'admin' || door === 'credits-save' || door.startsWith('session-')) {
      bodyText = await request.text();
      if (bodyText.length > 16384) return json({ error: 'body too large' }, 413);
      try { JSON.parse(bodyText || '{}'); } catch { return json({ error: 'bad json' }, 400); }
    }
    const r = await this.agentCall({ type: 'ladders.api', door, name, action, body: bodyText || undefined }, 25_000);
    if (r.error) return json({ error: r.error }, r.error === 'machine offline' ? 503 : 504);
    if (typeof r.status !== 'number' || typeof r.text !== 'string') return json({ error: 'bridge returned a malformed ladder reply' }, 502);
    return new Response(r.text, { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  async agentFetch(url, request) {
    const path = url.pathname;
    let m;
    // GET /run/<runId> first — it must answer even while the machine is offline.
    if ((m = path.match(/^\/api\/machine\/[a-z0-9-]+\/session\/[^/]+\/run\/([A-Za-z0-9_-]{1,64})$/))) {
      if (request.method !== 'GET') return json({ error: 'GET required' }, 405);
      const rec = await this.agentRunGet(m[1]);
      if (!rec) return json({ status: 'unknown' }, 404);
      // A run whose bridge restarted mid-turn never sends its done, and its
      // `running` marker would otherwise read as "still working" forever. Past
      // the longest run this lane will ever allow (60min clamp + slack), a
      // missing answer is a lost run and must say so.
      let status = rec.status || 'unknown';
      let lost = null;
      if (status === 'running' && Number.isFinite(rec.started_at) && Date.now() - rec.started_at > 65 * 60 * 1000) {
        status = 'error';
        lost = 'no result from the machine — the bridge restarted or the run was lost';
      }
      return json({
        status,
        text: rec.text || '',
        session_id: rec.session_id || null,
        provider: rec.provider || null,
        model: rec.model || null,
        took_ms: rec.took_ms ?? null,
        started_at: rec.started_at ?? null,
        finished_at: rec.finished_at ?? null,
        ...(rec.error || lost ? { error: rec.error || lost } : {}),
        ...(rec.truncated ? { truncated: true } : {}),
      });
    }

    const keyM = path.match(/^\/api\/machine\/[a-z0-9-]+\/session\/([^/]+)(\/ask|\/reset)?$/);
    if (!keyM) return json({ error: 'not found' }, 404);
    let key;
    try { key = decodeURIComponent(keyM[1]); } catch { return json({ ok: false, error: 'key not allowed' }, 400); }
    if (!AGENT_KEY_RE.test(key)) return json({ ok: false, error: 'key not allowed' }, 400);
    const tail = keyM[2] || '';

    if (tail === '/ask') {
      if (request.method !== 'POST') return json({ error: 'POST required' }, 405);
      if (!this.bridgeSocket()) return json({ ok: false, status: 'offline' }, 503);
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
      const prompt = String(body?.prompt || '');
      if (!prompt) return json({ ok: false, error: 'prompt required' }, 400);
      const ack = await this.agentCall({
        type: 'agent.session.ask',
        key,
        prompt,
        system: body?.system || undefined,
        effort: body?.effort || undefined,
        model: body?.model || undefined,
        provider: body?.provider || undefined,
        lane: body?.lane || undefined,
        mode: body?.mode || undefined,
        aspect: body?.aspect || undefined,
        timeoutMs: Number.isFinite(Number(body?.timeoutMs)) ? Number(body.timeoutMs) : undefined,
      });
      if (ack.status === 'busy') return json({ ok: false, status: 'busy' }, 409);
      if (ack.error === 'machine offline') return json({ ok: false, status: 'offline' }, 503);
      if (ack.ok !== true) {
        const e = ack.error || 'bridge refused the run';
        const code = e === 'bridge timeout' ? 504
          : (e === 'key not allowed' || e === 'prompt required') ? 400 : 502;
        return json({ ok: false, error: e }, code);
      }
      const runId = String(ack.runId || '');
      // Park a `running` marker at once, so a poll that beats the done push
      // reports 'running' rather than 'unknown' (which means "never happened").
      await this.agentRunPut(runId, {
        status: 'running', key, text: '', session_id: ack.sessionId || null,
        provider: body?.provider || (body?.lane === 'grok' ? 'grok' : body?.lane === 'agy' ? 'antigravity' : 'anthropic'),
        model: body?.model || null,
        took_ms: null, started_at: Date.now(), finished_at: null,
      });
      return json({ ok: true, runId, session_id: ack.sessionId || null }, 202);
    }

    if (tail === '/reset') {
      if (request.method !== 'POST') return json({ error: 'POST required' }, 405);
      if (!this.bridgeSocket()) return json({ ok: false, status: 'offline' }, 503);
      const res = await this.agentCall({ type: 'agent.session.reset', key });
      if (res.error === 'machine offline') return json({ ok: false, status: 'offline' }, 503);
      if (res.ok !== true) return json({ ok: false, error: res.error || 'reset failed' }, res.error === 'bridge timeout' ? 504 : 502);
      return json({ ok: true, previous_session_id: res.previous_session_id ?? null });
    }

    // GET /session/<key> — what the bridge is holding for this agent.
    if (request.method !== 'GET') return json({ error: 'GET required' }, 405);
    if (!this.bridgeSocket()) return json({ ok: false, status: 'offline' }, 503);
    const info = await this.agentCall({ type: 'agent.session.info', key });
    if (info.error === 'machine offline') return json({ ok: false, status: 'offline' }, 503);
    if (info.ok !== true) return json({ ok: false, error: info.error || 'info failed' }, info.error === 'bridge timeout' ? 504 : 502);
    return json({
      key,
      session_id: info.session_id ?? null,
      cwd: info.cwd ?? null,
      busy: !!info.busy,
      last_used: info.last_used ?? null,
      runs: info.runs ?? 0,
    });
  }

  broadcastClients(msgStr) {
    for (const ws of this.ctx.getWebSockets('client')) { try { ws.send(msgStr); } catch {} }
  }

  sendToClient(clientId, msgStr) {
    // Prefer the tagged socket. If the tag lookup returns nothing (hibernation
    // edge cases, attachment/tag drift after a long-lived DO), fall back to
    // broadcast — clients ignore `res` ids they didn't mint, and snapshot is
    // identical for every watcher on the machine. Empty target = silent
    // "no sessions" forever, which is how Workstation looked dead while still
    // broadcasting stats (2026-08-10).
    const tagged = clientId ? this.ctx.getWebSockets(`c:${clientId}`) : [];
    if (tagged.length) {
      for (const ws of tagged) { try { ws.send(msgStr); } catch {} }
      return tagged.length;
    }
    this.broadcastClients(msgStr);
    return 0;
  }

  bridgeSocket() {
    // Newest OPEN socket wins. A half-open zombie never leaves getWebSockets()
    // (its close handshake can't complete), and taking [0] handed every relay
    // to the oldest corpse while the live reconnected bridge sat unused behind
    // it — green dot, every RPC "bridge unreachable" (2026-08-14, 3 sockets
    // tagged). No OPEN socket = no usable bridge, so report null.
    const list = this.ctx.getWebSockets('bridge');
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].readyState === 1) return list[i];
    }
    return null;
  }

  /** SuperCARL: true when an app window said, within 75 s, that it is on screen and focused. */
  anyClientFocused() {
    const now = Date.now();
    for (const c of this.ctx.getWebSockets('client')) {
      try { const a = c.deserializeAttachment() || {}; if (a.visibleAt && now - a.visibleAt < 75_000) return true; } catch {}
    }
    return false;
  }

  /** SuperCARL (2026-10-16): true when an app window on any device has this chat on screen (75 s). */
  anyClientViewing(path) {
    if (typeof path !== 'string' || !path.startsWith('/#/')) return false;
    const now = Date.now();
    for (const c of this.ctx.getWebSockets('client')) {
      try { const a = c.deserializeAttachment() || {}; if (a.viewAt && now - a.viewAt < 75_000 && a.view === path) return true; } catch {}
    }
    return false;
  }

  /** Force-close the bridge WS so the machine agent reconnects. Used when the
   *  TCP session is half-alive (stats still flow, RPCs time out). */
  kickBridge(reason = 'kicked') {
    const bridges = this.ctx.getWebSockets('bridge');
    let n = 0;
    for (const ws of bridges) {
      try { ws.close(1012, reason); n++; } catch {}
    }
    return n;
  }

  async updateRegistry(machine, patch) {
    const now = Date.now();
    if (patch.online === undefined && now - this.lastKvWrite < 25_000) return null;
    this.lastKvWrite = now;
    const key = `machines:${machine}`;
    const cur = JSON.parse((await this.env.HUB_KV.get(key)) || '{}');
    // `lastSeen` means LAST TIME THE MACHINE WAS ACTUALLY ALIVE — never "when
    // the hub noticed it wasn't". Stamping `now` on the offline write made a
    // dead bridge look like a machine that had just dozed off: the 5-minute
    // watchdog /kick re-entered this path every tick, so the phone showed
    // "offline - last seen 3 minutes ago" for 12.5 STRAIGHT HOURS while the
    // bridge process had been gone since 02:19Z (2026-08-22). The age of the
    // outage is the single most useful number on that screen; it has to be
    // real, or every dead service reads as a nap.
    const alive = patch.online !== false;
    const lastSeen = alive ? now : (cur.lastSeen || now);
    const next = { ...cur, name: machine, lastSeen, ...patch };
    await this.env.HUB_KV.put(key, JSON.stringify(next));
    this.lastOnlineKnown = next.online === true;
    return cur; // the record this write replaced (null above = throttled, nothing written)
  }

  async webSocketMessage(ws, message) {
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    const machine = att.machine;

    if (att.role === 'bridge') {
      // An `ask` reply belongs to an HTTP caller, not to the client sockets —
      // claim it before the default branch broadcasts it to every open phone.
      // Scoped by id, so ordinary client RPC replies still relay untouched.
      // Persistent-session lane (slice 0b) claims its own ack ids FIRST. It
      // needs the whole `res` (ok/runId/sessionId/status), which the carl.ask
      // settle below deliberately narrows to {text,provider} — so it gets a
      // separate map rather than a change to that contract.
      if (msg.type === 'res' && this.agentAcks?.has(msg.id)) {
        const settle = this.agentAcks.get(msg.id);
        settle(msg);
        return;
      }
      if (msg.type === 'res' && this.asks?.has(msg.id)) {
        const settle = this.asks.get(msg.id);
        settle(msg.error ? { error: msg.error, partial: msg.partial } : { text: msg.text || '', provider: msg.provider || null });
        return;
      }
      switch (msg.type) {
        case 'hello':
          await this.updateRegistry(machine, { online: true, info: msg.info || {} });
          this.broadcastClients(JSON.stringify({ type: 'machine.online', machine, info: msg.info || {} }));
          return;
        case 'ping':
          // A ping is proof of life, so it also HEALS a registry that reads
          // offline while this socket is talking (2026-10-08: an Update restart
          // left machines:workstation at online:false with a 3-12 s lastSeen while
          // the bridge answered RPCs). While `lastOnlineKnown` is true the ping
          // stays the plain throttled write it always was. When it isn't (false
          // after an offline write; null in a fresh instance, where lastKvWrite
          // is 0 too so the plain ping would read + write KV anyway) the ping
          // writes online:true instead — the same one read + one put, so no
          // ping ever costs an extra KV read. updateRegistry hands back the
          // record it replaced, so phones get machine.online only when it
          // really flipped. Only an OPEN socket heals: a ping still in flight
          // on a socket the hub already closed (replaced, kicked) proves nothing.
          if (this.lastOnlineKnown !== true && ws.readyState === 1) {
            const prev = await this.updateRegistry(machine, { online: true });
            if (prev && prev.online !== true) {
              this.broadcastClients(JSON.stringify({ type: 'machine.online', machine, info: prev.info || {} }));
            }
          } else {
            await this.updateRegistry(machine, {});
          }
          if (msg.stats) this.broadcastClients(JSON.stringify({ type: 'stats', machine, stats: msg.stats }));
          try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
          return;
        case 'notify': {
          const notif = { machine, title: String(msg.title || 'Mothership').slice(0, 160), body: String(msg.body || '').slice(0, 600), tag: String(msg.tag || '').slice(0, 80) };
          // SuperCARL notices carry their own deep link, kind and action, so
          // the service worker can show Proceed / Open chat for THIS notice.
          const sc = superCarlFields(msg.supercarl);
          if (sc) notif.sc = sc;
          if (msg.noPush) notif.push = false;
          await recordNotification(this.env, notif);
          this.broadcastClients(JSON.stringify({ type: 'notification', ...notif, ts: Date.now() }));
          // Push only matters when nobody is watching live. A SuperCARL notice
          // forces it unless an app window reported itself on screen and
          // focused in the last 75 s (then the in-app card is the notice).
          let result = { sent: 0, failed: 0, subscribers: 0, skipped: null };
          if (msg.noPush) result.skipped = 'noPush';
          else if (msg.forcePush && this.anyClientFocused()) result.skipped = 'app focused';
          else if (msg.forcePush && sc && this.anyClientViewing(sc.path)) result.skipped = 'viewing';
          else if (this.ctx.getWebSockets('client').length === 0 || msg.forcePush) result = { ...(await sendPushToAll(this.env)), skipped: null };
          else result.skipped = 'app open';
          if (msg.id && /^[A-Za-z0-9_-]{1,80}$/.test(String(msg.id))) {
            // "In the app" counts as delivered: the bridge's Telegram fallback is only for nobody-saw-it.
            const delivered = result.skipped === 'app focused' || result.skipped === 'app open' || result.skipped === 'viewing' ? 1 : result.sent;
            try { ws.send(JSON.stringify({ type: 'notify.result', id: msg.id, sent: delivered, failed: result.failed, subscribers: result.subscribers, skipped: result.skipped })); } catch {}
          }
          return;
        }
        case 'file.meta': {
          const st = this.files?.get(msg.fileId);
          if (st?.onMeta) { const f = st.onMeta; st.onMeta = null; f(msg); }
          return;
        }
        // Persistent-session lane (slice 0b): the turn finished long after the
        // HTTP request that started it went away, so the answer is PARKED here
        // for the poller. Never broadcast to phones — it isn't chat.
        case 'agent.session.done': {
          if (msg.runId) {
            await this.agentRunPut(String(msg.runId), {
              status: ['done', 'partial', 'error'].includes(msg.status) ? msg.status : 'done',
              key: msg.key || null,
              text: typeof msg.text === 'string' ? msg.text : '',
              session_id: msg.sessionId || null,
              provider: msg.provider || null,
              model: msg.model || null,
              took_ms: Number.isFinite(msg.took_ms) ? msg.took_ms : null,
              started_at: Number.isFinite(msg.started_at) ? msg.started_at : null,
              finished_at: Number.isFinite(msg.finished_at) ? msg.finished_at : Date.now(),
              ...(msg.error ? { error: String(msg.error) } : {}),
            });
          }
          return;
        }
        case 'file.chunk': {
          const st = this.files?.get(msg.fileId);
          if (!st) return;
          st.bump();
          if (msg.error) return this.fileAbort(msg.fileId, msg.error);
          if (msg.data) {
            // chain (not await): a slow phone must not block other WS traffic;
            // the ack only goes out once the bytes are truly consumed
            st.chain = st.chain
              .then(() => st.writer.write(Uint8Array.from(atob(msg.data), (c) => c.charCodeAt(0))))
              .then(() => { try { ws.send(JSON.stringify({ type: 'file.ack', fileId: msg.fileId })); } catch {} })
              .catch(() => this.fileAbort(msg.fileId, 'client gone'));
          }
          if (msg.done) {
            st.chain = st.chain.then(() => {
              clearTimeout(st.timer);
              this.files.delete(msg.fileId);
              return st.writer.close();
            }).catch(() => {});
          }
          return;
        }
        default:
          if (msg.clientId) this.sendToClient(msg.clientId, JSON.stringify(msg));
          else this.broadcastClients(JSON.stringify(msg));
          return;
      }
    }

    // Client liveness (ms-v166): the phone pings the HUB, not the bridge, so a
    // zombie socket after sleep is detected even while the machine is offline.
    if (msg.type === 'client.ping' || msg.type === 'client.presence') {
      // SuperCARL (2026-10-15): the app says whether it is on screen and
      // focused, so a push is skipped while Lenny is looking at the app on
      // any device (the in-app card has it already). Stored on the socket.
      if (typeof msg.visible === 'boolean') {
        // 2026-10-16: and which chat is on screen (`shown` = visible, focused or not).
        const view = typeof msg.view === 'string' ? msg.view.slice(0, 300) : null;
        const shown = msg.shown === true || msg.visible;
        try { ws.serializeAttachment({ ...att, visibleAt: msg.visible ? Date.now() : 0, view, viewAt: shown && view ? Date.now() : 0 }); } catch {}
      }
      if (msg.type === 'client.ping') { try { ws.send(JSON.stringify({ type: 'pong', t: msg.t || null })); } catch {} }
      return;
    }

    // client → bridge
    // A gateway approval is filed only when the Worker sends it after the signed tap (gatewayDoorFetch);
    // a phone socket never carries one (the bridge refuses a frame with a clientId too).
    if (msg.type === 'gateway.approval') {
      try { ws.send(JSON.stringify({ type: 'res', id: msg.id, error: 'gateway.approval comes only from the Worker' })); } catch {}
      return;
    }
    const bridge = this.bridgeSocket();
    msg.clientId = att.clientId;
    if (!bridge) {
      const err = { type: 'res', id: msg.id, error: 'machine offline' };
      try { ws.send(JSON.stringify(err)); } catch {}
      try { ws.send(JSON.stringify({ type: 'machine.offline', machine })); } catch {}
      return;
    }
    try {
      bridge.send(JSON.stringify(msg));
    } catch (e) {
      // Never leave the phone hanging on timeout when the DO still thinks a
      // bridge socket exists but can't write to it (zombie half-open).
      if (msg.id) {
        try { ws.send(JSON.stringify({ type: 'res', id: msg.id, error: 'bridge unreachable — try kick/reconnect' })); } catch {}
      }
      try { ws.send(JSON.stringify({ type: 'machine.offline', machine })); } catch {}
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (att.role === 'bridge') {
      // Only the LAST bridge socket going away means the machine is gone. A
      // new bridge socket closes the one it replaces (fetch, above), and that
      // close lands AFTER the new socket's hello: on 2026-10-08 an Update
      // restart left the hub reading offline — every reconnecting phone
      // painted "PC offline" — while the bridge answered over its new socket.
      // Another OPEN bridge socket = still connected: no offline write, no
      // machine.offline broadcast.
      const stillConnected = this.ctx.getWebSockets('bridge').some((s) => s !== ws && s.readyState === 1);
      if (!stillConnected) {
        await this.updateRegistry(att.machine, { online: false });
        this.lastKvWrite = 0;
        this.broadcastClients(JSON.stringify({ type: 'machine.offline', machine: att.machine }));
      }
    } else if (att.role === 'client') {
      const bridge = this.bridgeSocket();
      if (bridge) { try { bridge.send(JSON.stringify({ type: 'client.gone', clientId: att.clientId })); } catch {} }
    }
  }

  async webSocketError(ws) { return this.webSocketClose(ws); }
}

/* ---------------- worker fetch ---------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    const briefApp = url.hostname === BRIEF_HOST;
    if (briefApp) {
      const response = await briefFrontDoor(request, env);
      if (response) return response;
    }
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

    // Plaid webhooks cannot send HUB_TOKEN — allow before auth gate.
    if (path === '/api/plaid/webhook' && request.method === 'POST') {
      return handlePlaidWebhook(request, env, ctx);
    }

    // Token-free status door for external watchdogs (rir-sentinel /
    // rir-telegram-bot) that hold no HUB_TOKEN. Read-only, one machine, four
    // fields — nothing here is sensitive enough to gate.
    if (path === '/api/status' && request.method === 'GET') {
      const name = DEFAULT_MACHINE;
      let row = null;
      try { row = JSON.parse((await env.HUB_KV.get(`machines:${name}`)) || 'null'); } catch { row = null; }
      return json(machineStatusFields(name, row));
    }

    if (path === '/api/llm-policy' || path === '/api/llm-policy/resolve') {
      if (briefApp) return json({ error: 'not found' }, 404);
      const owner = !!env.HUB_TOKEN && await authed(request, url, env);
      const reader = !!env.LLM_POLICY_READ_TOKEN && timingSafeEq(request.headers.get('authorization') || '', `Bearer ${env.LLM_POLICY_READ_TOKEN}`);
      if (!owner && !reader) return json({ error: 'unauthorized' }, 401);
      return policyRoute(request, env, owner);
    }
    // Agent Core slice 43 (RC2): a gateway card raised FROM a machine carries its own raise credential
    // (X-Gateway-Raise-Token = GATEWAY_RAISE_TOKEN), never the hub token. It opens POST /api/gateway/cards only.
    if (!briefApp && path === '/api/gateway/cards' && request.method === 'POST' && request.headers.has(RAISE_HEADER)) {
      return gatewayRoute(request, env, {
        raiseOnly: true, raiseHeld: await raiseHeld(request, env),
        notify: async (n) => { await recordNotification(env, n); },
        push: async () => { if (env.VAPID_PRIVATE_JWK) await sendPushToAll(env); },
      });
    }
    // Agent Core slice 45 (GS1): Google sends the browser back here after Lenny signs in for the Yes button. It cannot
    // carry the hub token; it is bound to the sealed state cookie that only POST /api/gateway/google/start (behind the
    // hub token) sets, and it verifies Google's answer before it keeps anything.
    if (!briefApp && path === GOOGLE_CALLBACK_PATH && request.method === 'GET') return signinRoute(request, env);
    if (!briefApp && !(await authed(request, url, env))) return json({ error: 'unauthorized' }, 401);
    /* Ladder Control (2026-11-15): the desk's Ladder Control page.
       These routes exist ONLY past the authed() gate above — the
       desk's owner auth — and relay to the Workstation bridge (role
       'laddoor'), which holds the counting gate's admin token.
       Gate Dashboard + Registry (2026-11-15, later the same day):
       /api/gate/dashboard and /api/gate/registry ride the same relay,
       behind the same authed() gate. Credits + Super Table (2026-11-15,
       Lenny's scope extension): /api/gate/credits, /api/gate/models and
       the credits save ride it too. */
    if (path === '/api/ladders' || path === '/api/registry' ||
        path === '/api/gate/dashboard' || path === '/api/gate/registry' ||
        path === '/api/gate/credits' || path === '/api/gate/models' ||
        path === '/api/gate/chain/verify' ||
        /^\/api\/ladders\/[a-z0-9][a-z0-9-]{0,39}\/(save|activate|discard|reset)$/.test(path) ||
        /^\/api\/gate\/session\/(switch|pin|unpin)$/.test(path) ||
        /^\/api\/gate\/pools\/[a-z0-9][a-z0-9-]{0,63}\/unlatch$/.test(path) ||
        /^\/api\/gate\/credits\/[a-z0-9][a-z0-9-]{0,39}\/save$/.test(path)) {
      const stub = env.MACHINES.get(env.MACHINES.idFromName(DEFAULT_MACHINE));
      const fwd = new Request(request);
      fwd.headers.set('X-MS-Role', 'laddoor');
      fwd.headers.set('X-MS-Machine', DEFAULT_MACHINE);
      return stub.fetch(fwd);
    }
    if (path === '/api/agent-overview') return agentOverview(request, env);
    // Agent Core slice 27: the Connections and Library tabs on every agent desk (worker/src/agent-panels.js).
    if (!briefApp) { const panel = await agentPanels(request, path, (p, o) => proxyAgentChat(env, p, o), env); if (panel) return panel; }

    if (/^\/api\/agents\/(contentAgent|chief)(?:\/|$)/.test(path)) {
      if (briefApp) return json({ error: 'not found' }, 404);
      return agenthubProxy(request, env);
    }

    // Agent Core gateway cards (slice 34, HA1): a Hub agent's ask-first card from Workstation, Lenny's Yes signed
    // here with GATEWAY_APPROVER_PRIVATE_KEY and handed back to the hub (worker/src/gateway-approvals.js).
    if (path.startsWith('/api/gateway/')) {
      if (briefApp) return json({ error: 'not found' }, 404);
      // slice 43 (RC2): the hub token (or its cookie) never raises a Workstation card; that takes the raise credential above
      return gatewayRoute(request, env, {
        notify: async (n) => { await recordNotification(env, n); },
        push: async () => { if (env.VAPID_PRIVATE_JWK) await sendPushToAll(env); },
      });
    }

    if (path === '/api/brief/pair') return briefPair(request, env);

    if (path === '/api/chat-media/archive' && request.method === 'POST') return archiveChatMedia(request, env);

    /* Coach tab (2026-09-25): the gym app's coach thread + fuel picture, read
       and written through the gym worker. The ledger key lives ONLY here as a
       secret; the phone never sees it. Allowlist, not a blind proxy. */
    if (path.startsWith('/api/gym/')) {
      const rest = path.slice('/api/gym'.length);
      /* 2026-11-05, Lenny: "make coach app on mothership sync to my phone - no keys for me to do".
         The framed gym pages keep their own storage, so they asked him to paste the ledger key.
         A frame opens this once (riding the ms_sess cookie) and is sent on to the gym app's own
         one-tap link; the key goes from this secret straight into the gym app, which already
         holds it on the phone. The hub PWA's code never reads it. */
      if (request.method === 'GET' && rest === '/link') {
        if (!env.GYM_LEDGER_KEY) return json({ error: 'hub secret missing: GYM_LEDGER_KEY' }, 503);
        const tab = /^[a-z]{1,20}$/.test(url.searchParams.get('tab') || '') ? url.searchParams.get('tab') : 'home';
        const base = env.GYM_APP_URL || 'https://example.com';
        return new Response(null, { status: 302, headers: { location: `${base}/?nav=0&ledger=${env.GYM_LEDGER_KEY}#/${tab}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      }
      const allow = {
        'POST /coach/files': 'ledger', 'GET /coach/files': 'ledger',
        'GET /coach/chat': 'ledger', 'POST /coach': 'ledger', 'GET /fuel/today': 'ledger',
        'GET /coach/decision': 'ledger', 'GET /verdict/today': 'verdict', 'GET /rulebook': null,
        'GET /ledger/protocol': 'ledger', // the Goals page reads lenny_goals (the gym worker allows only its own few keys)
      };
      const gate = request.method === 'GET' && /^\/coach\/file\/[a-f0-9-]{36}$/i.test(rest) ? 'ledger' : allow[`${request.method} ${rest}`];
      if (gate === undefined) return json({ error: 'not allowed', path: rest }, 404);
      const key = gate === 'ledger' ? env.GYM_LEDGER_KEY : gate === 'verdict' ? env.GYM_VERDICT_KEY : null;
      if (gate && !key) return json({ error: `hub secret missing: ${gate === 'ledger' ? 'GYM_LEDGER_KEY' : 'GYM_VERDICT_KEY'}` }, 503);
      const base = env.GYM_APP_URL || 'https://example.com';
      const headers = { 'content-type': 'application/json', 'x-coach-source': 'mothership' };
      if (gate === 'ledger') headers['x-ledger-key'] = key;
      if (gate === 'verdict') headers['x-verdict-key'] = key;
      const init = { method: request.method, headers };
      if (request.method === 'POST') init.body = await request.text();
      try {
        const up = await fetch(`${base}/api${rest}${url.search}`, init);
        return new Response(up.body, { status: up.status, headers: { 'content-type': up.headers.get('content-type') || 'application/json', 'content-disposition': up.headers.get('content-disposition') || 'inline', 'x-content-type-options':'nosniff', 'cache-control': 'no-store' } });
      } catch (e) {
        return json({ error: 'gym worker unreachable', detail: String(e).slice(0, 200) }, 502);
      }
    }

    // WebSocket + file endpoints → route to the machine's DO
    let m;
    if ((m = path.match(/^\/api\/bridge\/([a-z0-9-]+)$/)) || (m = path.match(/^\/api\/machine\/([a-z0-9-]+)\/(ws|file|ask)$/))) {
      const machine = m[1];
      if (!MACHINE_RE.test(machine)) return json({ error: 'bad machine name' }, 400);
      const role = path.startsWith('/api/bridge/') ? 'bridge'
        : (m[2] === 'file' ? 'file' : (m[2] === 'ask' ? 'ask' : 'client'));
      const id = env.MACHINES.idFromName(machine);
      const stub = env.MACHINES.get(id);
      const fwd = new Request(request);
      fwd.headers.set('X-MS-Role', role);
      fwd.headers.set('X-MS-Machine', machine);
      return stub.fetch(fwd);
    }

    /* SuperCARL (2026-10-15): a notification's Proceed / Dismiss button. The
       service worker posts {machine, noticeId, action}; the bridge looks the
       notice up in ITS OWN record and sends only the action that notice
       carried, once — the request carries no text of its own. */
    if (path === '/api/supercarl/act' && request.method === 'POST') {
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return json({ ok: false, reason: 'cross-origin' }, 403);
      let b;
      try { b = await request.json(); } catch { return json({ ok: false, reason: 'bad json' }, 400); }
      const machine = String(b?.machine || DEFAULT_MACHINE);
      if (!MACHINE_RE.test(machine)) return json({ ok: false, reason: 'bad machine name' }, 400);
      if (!/^n-[0-9a-f]{8,40}$/.test(String(b?.noticeId || ''))) return json({ ok: false, reason: 'noticeId required' }, 400);
      if (!['proceed', 'dismiss'].includes(b?.action)) return json({ ok: false, reason: 'action must be proceed or dismiss' }, 400);
      const stub = env.MACHINES.get(env.MACHINES.idFromName(machine));
      const fwd = new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json', 'X-MS-Role': 'scdoor', 'X-MS-Machine': machine }, body: JSON.stringify({ noticeId: b.noticeId, action: b.action }) });
      return stub.fetch(fwd);
    }

    /* CARL's desk over HTTP — the Ops app's admin window (see opDoorFetch). */
    if ((m = path.match(/^\/api\/machine\/([a-z0-9-]+)\/carl\/(?:say|desk)$/))) {
      const machine = m[1];
      if (!MACHINE_RE.test(machine)) return json({ error: 'bad machine name' }, 400);
      const stub = env.MACHINES.get(env.MACHINES.idFromName(machine));
      const fwd = new Request(request);
      fwd.headers.set('X-MS-Role', 'opdoor');
      fwd.headers.set('X-MS-Machine', machine);
      return stub.fetch(fwd);
    }

    /* Persistent agent sessions (slice 0b) — one HELD Claude Code session per
       AgentHub agent, start-then-poll so a long turn never holds a request
       open. Same HUB_TOKEN gate as everything else above (we are past authed()).
         POST /api/machine/<m>/session/<key>/ask        -> 202 {ok,runId,session_id}
         GET  /api/machine/<m>/session/<key>/run/<id>   -> {status,text,...}
         GET  /api/machine/<m>/session/<key>            -> {key,session_id,cwd,busy,...}
         POST /api/machine/<m>/session/<key>/reset      -> {ok,previous_session_id}
       The key is one path segment and may arrive percent-encoded (`agenthub%3Aengine`);
       the DO decodes it and validates against AGENT_KEY_RE before anything else. */
    if ((m = path.match(/^\/api\/machine\/([a-z0-9-]+)\/session\/[^/]+(?:\/(?:ask|reset|run\/[A-Za-z0-9_-]{1,64}))?$/))) {
      const machine = m[1];
      if (!MACHINE_RE.test(machine)) return json({ error: 'bad machine name' }, 400);
      const id = env.MACHINES.idFromName(machine);
      const stub = env.MACHINES.get(id);
      const fwd = new Request(request);
      fwd.headers.set('X-MS-Role', 'agent');
      fwd.headers.set('X-MS-Machine', machine);
      return stub.fetch(fwd);
    }

    // Establish the HttpOnly session cookie. Reaching here already passed authed()
    // (Bearer HUB_TOKEN in open mode is a no-op), so the caller proved it knows the
    // token; we hand back a cookie so <img>/<video>/WS work without a token in any URL.
    if (path === '/api/auth/session' && request.method === 'POST') {
      if (!env.HUB_TOKEN) return json({ ok: true, open: true });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Set-Cookie': await mintSessionCookie(env) },
      });
    }

    if (path === '/api/config') {
      return json({ vapidPublicKey: env.VAPID_PUBLIC_KEY || null });
    }

    if (path === '/api/machines') {
      const list = await env.HUB_KV.list({ prefix: 'machines:' });
      const machines = await Promise.all(list.keys.map(async ({ name }) => JSON.parse((await env.HUB_KV.get(name)) || '{}')));
      const now = Date.now();
      // 75s was BELOW the floor this number can actually observe, so a live,
      // healthy bridge intermittently rendered as offline. The budget: the
      // bridge pings every 30s (bridge.js), updateRegistry throttles KV writes
      // to one per 25s, and KV reads are served from a 60s edge cache (60s is
      // also the minimum cacheTtl KV allows, so this cannot be tuned away).
      // Worst-case observable age of a perfectly healthy machine is therefore
      // ~30 + 60 = 90s. 150s clears that with margin; the cost is that a
      // genuinely-dead machine can read "online" for up to 150s, which is the
      // right trade against crying wolf on a machine that is sitting right here.
      for (const mc of machines) mc.online = !!mc.online && now - (mc.lastSeen || 0) < 150_000;
      machines.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      return json({ machines });
    }

    // Force the machine's bridge WebSocket closed so the agent reconnects.
    // Fixes half-alive bridges that still ping stats but never answer RPCs
    // (session.list / snapshot) — phone shows "No sessions yet" forever.
    if ((m = path.match(/^\/api\/machine\/([a-z0-9-]+)\/kick$/)) && request.method === 'POST') {
      const machine = m[1];
      if (!MACHINE_RE.test(machine)) return json({ error: 'bad machine name' }, 400);
      const id = env.MACHINES.idFromName(machine);
      const stub = env.MACHINES.get(id);
      const res = await stub.fetch(new Request('https://do/kick', {
        method: 'POST',
        headers: { 'X-MS-Role': 'kick', 'X-MS-Machine': machine },
      }));
      return res;
    }

    if (path === '/api/fleet') return json(await getFleet(env));

    if (path === '/api/fleet/metrics') return json(await getFleetMetrics(env));

    /* Ingestor thumbnails — page-1 renders and the ingested originals themselves.
       Two buckets hold them depending on when the file was filed: vault-scans
       (the scanner's own store) and vault-fleet-inbox (where the intake fleet
       parks everything it files). Try both, scans first. Prefix-locked to
       thumbs/ + processed/: no traversal, nothing the Ingestor shouldn't show. */
    if (path === '/api/thumb') {
      const key = url.searchParams.get('key') || '';
      if (!key || key.includes('..') || !/^(thumbs|processed)\//.test(key)) return json({ error: 'bad key' }, 400);
      if (!/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(key)) return json({ error: 'not a picture' }, 400);
      const tw = parseInt(url.searchParams.get('w') || '', 10);
      if (Number.isFinite(tw) && tw >= 64 && tw <= 1600) {
        const small = await resized(url, env, tw);
        if (small) return small;
      }
      if (!env.SCANS && !env.INBOX) return json({ error: 'R2 not bound' }, 500);
      let hit = null, err = null;
      try { if (env.SCANS) hit = await env.SCANS.get(key); } catch (e) { err = `scans: ${e.message}`; }
      try { if (!hit && env.INBOX) hit = await env.INBOX.get(key); } catch (e) { err = `${err || ''} inbox: ${e.message}`; }
      if (!hit) return json({ error: 'not found', detail: err }, 404);
      return r2Response(hit, key, false);
    }

    // Library — the album index (every generated image the cloud side holds)
    if (path === '/api/gallery') return json(await getGallery(env));

    /* Library — the Shelf (example.com), one library for every
       product, read through its service binding with SHELF_TOKEN. Read-only
       here: the Library shows it, the Shelf app edits it. (2026-09-25) */
    if (path === '/api/shelf') {
      if (!env.SHELF || !env.SHELF_TOKEN) return json({ error: 'the Shelf is not wired to this worker' }, 503);
      const p = new URLSearchParams();
      for (const k of ['brand', 'kind', 'shape', 'orientation', 'tag', 'q', 'cursor', 'sort', 'seed']) {
        const v = url.searchParams.get(k); if (v) p.set(k, v);
      }
      if (!p.get('sort')) p.set('sort', 'new');
      p.set('limit', String(Math.min(200, parseInt(url.searchParams.get('limit') || '120', 10) || 120)));
      const r = await env.SHELF.fetch('https://example.com' + p.toString(), { headers: { authorization: `Bearer ${env.SHELF_TOKEN}` } });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) return json({ error: body.error || `Shelf ${r.status}` }, 502);
      return json({
        total: body.total || 0, next: body.next || null,
        items: (body.items || []).map((it) => ({
          id: `shelf/${it.sha256}`, sha256: it.sha256, bucket: 'shelf', label: 'Shelf',
          brand: it.brand, source: ['nano-banana', 'rico', 'generated', 'heygen', 'render'].includes(it.maker) ? 'generated' : 'captured',
          maker: it.maker, key: it.sha256, name: it.caption || it.sha256.slice(0, 8), size: it.bytes,
          when: it.created_at, kind: it.kind === 'video' ? 'vid' : 'img', held: it.held, shape: it.shape, tags: it.tags || [],
        })),
      });
    }
    if ((m = path.match(/^\/api\/shelf\/obj\/([a-f0-9]{64})(\/poster)?$/))) {
      if (!env.SHELF || !env.SHELF_TOKEN) return json({ error: 'the Shelf is not wired to this worker' }, 503);
      const w = parseInt(url.searchParams.get('w') || '', 10);
      if (Number.isFinite(w) && w >= 64 && w <= 1600) {
        const small = await resized(url, env, w);
        if (small) return small;
      }
      const range = request.headers.get('Range');
      const r = await env.SHELF.fetch(`https://example.com || ''}`, { headers: { authorization: `Bearer ${env.SHELF_TOKEN}`, ...(range ? { range } : {}) } });
      if (!r.ok && r.status !== 206) return json({ error: r.status === 409 ? 'held on Workstation' : 'not on the shelf' }, r.status === 409 ? 409 : 404);
      const h = new Headers();
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) { const v = r.headers.get(k); if (v) h.set(k, v); }
      h.set('Cache-Control', 'private, max-age=604800');
      if (url.searchParams.get('dl') === '1') h.set('Content-Disposition', 'attachment');
      return new Response(r.body, { status: r.status, headers: h });
    }


    // Library — one object out of a named gallery bucket
    if ((m = path.match(/^\/api\/gallery\/obj\/([a-z0-9-]+)\/(.+)$/))) {
      const spec = GALLERY_BUCKETS.find((b) => b.id === m[1]);
      const key = decodeURIComponent(m[2]);
      if (!spec || !env[spec.binding]) return json({ error: 'unknown gallery' }, 404);
      if (!key || key.includes('..') || !MEDIA_EXT.test(key)) return json({ error: 'bad key' }, 400);
      const w = parseInt(url.searchParams.get('w') || '', 10);
      if (Number.isFinite(w) && w >= 64 && w <= 1600 && !VIDEO_EXT.test(key)) {
        const small = await resized(url, env, w);
        if (small) return small; // resizing unavailable → fall through to the original
      }
      // Video needs byte ranges (seeking, and iOS won't play without them), so
      // hand R2 the Range header and let it do the seek server-side.
      const rangeHdr = request.headers.get('Range');
      let obj = null;
      try {
        obj = await env[spec.binding].get(key, rangeHdr ? { range: request.headers } : undefined);
      } catch (e) {
        // R2 THROWS on a range starting past the end (it does not return null),
        // which would otherwise surface as a 500 instead of a 416.
        if (!rangeHdr) throw e;
      }
      if (!obj) {
        if (!rangeHdr) return json({ error: 'not found' }, 404);
        // tell "no such object" (404) apart from "bad range on a real one" (416)
        const head = await env[spec.binding].head(key);
        if (!head) return json({ error: 'not found' }, 404);
        return new Response('range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes' },
        });
      }
      // R2 is not consistent about a range past the end of an object: sometimes
      // it throws (caught above), sometimes it hands back an object describing a
      // zero/impossible slice. Trusting that blindly builds a bogus
      // Content-Length and the Response constructor throws → a 1101 500 on
      // roughly half of requests. So the numbers get validated, and anything
      // that doesn't describe a real slice answers 416.
      let range = null;
      if (rangeHdr && obj.range && Number.isFinite(obj.size)) {
        const start = Number.isFinite(obj.range.offset)
          ? obj.range.offset
          : Math.max(0, obj.size - (obj.range.suffix || 0));
        const length = Number.isFinite(obj.range.length)
          ? obj.range.length
          : (Number.isFinite(obj.range.suffix) ? Math.min(obj.range.suffix, obj.size) : obj.size - start);
        const ok = Number.isFinite(start) && Number.isFinite(length)
          && start >= 0 && length > 0 && start + length <= obj.size;
        if (!ok) {
          return new Response('range not satisfiable', {
            status: 416,
            headers: { 'Content-Range': `bytes */${obj.size}`, 'Accept-Ranges': 'bytes' },
          });
        }
        range = { start, end: start + length - 1, length };
      }
      return r2Response(obj, key, !!url.searchParams.get('dl'), range);
    }

    if (path === '/api/notifications') {
      return json({ notifications: JSON.parse((await env.HUB_KV.get('notifications')) || '[]') });
    }

    /* Morning Brief — Workstation builds it (flat-rate) and POSTs it here so every
       installed Brief PWA reads the same cards without the bridge being awake. */
    /* A card name used to be a state-of-play FILENAME (`agenthub`, `work-ops-platform`)
       — never a space in one. Since the 20-card manifest (2026-09-03) it is Lenny's own
       DISPLAY name: "Research App", "WORK Ops", "Agents Inventory". So the name
       may now contain spaces, and `url.pathname` does NOT decode `%20` — which is why 9
       of 20 audio uploads silently 404'd on the route regex (they never matched a route
       at all) the first morning the manifest was live. Match the ENCODED segment, then
       decode, then validate. */
    const BRIEF_NAME_RE = /^[a-zA-Z0-9 ._&'()-]{1,80}$/;
    const BRIEF_VOICE_RE = /^[a-z][a-z0-9_]{0,39}$/i;
    if (path === '/api/brief/today' && request.method === 'GET') {
      const d = await env.HUB_KV.get('brief:latest', 'json');
      if (!d?.projects?.length) return json({ error: 'no brief yet', projects: [] });
      return json(d);
    }
    if (path === '/api/brief/publish' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      if (!Array.isArray(body?.projects) || typeof body.generatedAt !== 'number') {
        return json({ error: 'need generatedAt + projects[]' }, 400);
      }
      if (body.projects.length > 80) return json({ error: 'too many projects' }, 400);
      const day = String(body.day || '').slice(0, 16) || new Date(body.generatedAt).toISOString().slice(0, 10);
      const stored = { ...body, publishedAt: Date.now(), day };
      await env.HUB_KV.put('brief:latest', JSON.stringify(stored), { expirationTtl: 4 * 86400 });
      await env.HUB_KV.put(`brief:day:${day}`, JSON.stringify(stored), { expirationTtl: 4 * 86400 });
      return json({ ok: true, day, projects: stored.projects.length, publishedAt: stored.publishedAt });
    }
    // Status boards (bridge 1.9.93): one PNG per card slot, keyed by the card's
    // news key so a quiet card keeps serving the same picture. 30-day TTL — a
    // card with no news for weeks still has its board.
    if ((m = path.match(/^\/api\/brief\/image\/([a-zA-Z0-9._%~'()-]{1,240})$/))) {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { return json({ error: 'bad name' }, 400); }
      const k = String(url.searchParams.get('k') || '');
      const n = String(url.searchParams.get('n') || '0');
      if (!BRIEF_NAME_RE.test(name) || !/^[0-9a-f]{6,16}$/.test(k) || !/^[0-5]$/.test(n)) return json({ error: 'bad request' }, 400);
      const imgKey = `brief:image:${name}:${k}:${n}`;
      if (request.method === 'PUT') {
        const buf = await request.arrayBuffer();
        if (buf.byteLength < 1000 || buf.byteLength > 10_000_000) return json({ error: 'bad image size' }, 400);
        await env.HUB_KV.put(imgKey, buf, { expirationTtl: 30 * 86400 });
        return json({ ok: true, name, k, n: Number(n), bytes: buf.byteLength });
      }
      if (request.method === 'GET') {
        const bin = await env.HUB_KV.get(imgKey, 'arrayBuffer');
        if (!bin || bin.byteLength < 1000) return json({ error: 'no image' }, 404);
        // WebP from bridge 1.9.97 on (PNG before). k names the news, so these bytes never change.
        const webp = new TextDecoder().decode(new Uint8Array(bin, 8, 4)) === 'WEBP';
        return new Response(bin, { headers: { 'Content-Type': webp ? 'image/webp' : 'image/png', 'Cache-Control': 'private, max-age=2592000, immutable', 'Content-Length': String(bin.byteLength) } });
      }
    }
    if ((m = path.match(/^\/api\/brief\/audio\/([a-zA-Z0-9._%~'()-]{1,240})$/))) {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { return json({ error: 'bad name' }, 400); }
      const voice = String(url.searchParams.get('voice') || 'marcus');
      if (!BRIEF_NAME_RE.test(name) || !BRIEF_VOICE_RE.test(voice)) return json({ error: 'bad name' }, 400);
      // h = a hash of the spoken text (bridge 1.9.91). Without it a voice
      // uploaded yesterday would play yesterday's words under today's text once
      // the stage lets each card change voice. Old callers send none and keep
      // the old key.
      const h = String(url.searchParams.get('h') || '');
      if (h && !/^[0-9a-f]{6,16}$/.test(h)) return json({ error: 'bad hash' }, 400);
      const audioKey = `brief:audio:${name}:${voice.toLowerCase()}${h ? `:${h}` : ''}`;
      if (request.method === 'PUT') {
        const buf = await request.arrayBuffer();
        // 2 MB was sized against the old "140 to 200 words" brief. The 20-card
        // manifest raised the spoken cap to ~2 minutes (~300 words) and the four
        // longest cards came in at 2.0–2.3 MB, so every one of them 400'd. 8 MB
        // is ~7 minutes of Kokoro mp3 — far past any cap we would ever set, and
        // still a hard ceiling so a runaway synth can't fill KV.
        if (buf.byteLength < 1000 || buf.byteLength > 8_000_000) return json({ error: 'bad audio size' }, 400);
        await env.HUB_KV.put(audioKey, buf, { expirationTtl: 4 * 86400 });
        return json({ ok: true, name, voice, bytes: buf.byteLength });
      }
      if (request.method === 'GET') {
        const bin = await env.HUB_KV.get(audioKey, 'arrayBuffer');
        if (!bin || bin.byteLength < 1000) return json({ error: 'no audio' }, 404);
        return new Response(bin, {
          headers: {
            'Content-Type': 'audio/mpeg',
            // with h the key names the exact words, so the phone can keep it
            // (a re-listen was a fresh 1–4 MB download every two minutes)
            'Cache-Control': h ? 'private, max-age=345600, immutable' : 'private, max-age=120',
            'Content-Length': String(bin.byteLength),
          },
        });
      }
    }

    if (path === '/api/push/subscribe' && request.method === 'POST') {
      const sub = await request.json();
      if (!sub?.endpoint) return json({ error: 'bad subscription' }, 400);
      await env.HUB_KV.put(`push:sub:${await sha256hex(sub.endpoint)}`, JSON.stringify(sub));
      return json({ ok: true });
    }

    if (path === '/api/push/unsubscribe' && request.method === 'POST') {
      const sub = await request.json();
      if (sub?.endpoint) await env.HUB_KV.delete(`push:sub:${await sha256hex(sub.endpoint)}`);
      return json({ ok: true });
    }

    /* Generic alert lane for ANY watchdog on ANY machine.
       Watchdogs on this box could only ever write to a local logfile, so when
       one gave up it said "needs manual attention" into a file nobody opens —
       the bridge watchdog logged exactly that 51 times over 12.5 hours while
       the machine sat dark (2026-08-22). A watchdog that cannot reach a human
       is not a watchdog. This is deliberately NOT routed through a machine's
       bridge socket: the thing being reported is usually that very socket. */
    if (path === '/api/alert' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!b?.title) return json({ error: 'title required' }, 400);
      const notif = {
        machine: String(b.machine || 'watchdog').slice(0, 40),
        title: String(b.title).slice(0, 120),
        body: String(b.body || '').slice(0, 500),
        tag: String(b.tag || '').slice(0, 60),
      };
      await recordNotification(env, notif);
      const { sent, failed, subscribers } = await sendPushToAll(env);
      return json({ ok: true, sent, failed, subscribers });
    }

    if (path === '/api/push/test' && request.method === 'POST') {
      await recordNotification(env, { machine: 'hub', title: 'Test notification', body: 'Push pipeline works.' });
      const { sent, failed, subscribers } = await sendPushToAll(env);
      return json({ ok: true, sent, failed, subscribers });
    }

    /* Session groups — phone localStorage was wiping them on every cold start.
       Hub copy is the durable store (per machine). */
    if (path === '/api/prefs/sess-groups' && request.method === 'GET') {
      const machine = url.searchParams.get('machine') || '';
      if (!sessGroupsKvKey(machine)) return json({ error: 'bad machine' }, 400);
      return json({ groups: await loadSessGroups(env, machine) });
    }
    if (path === '/api/prefs/sess-groups' && request.method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const machine = body.machine || url.searchParams.get('machine') || '';
      if (!sessGroupsKvKey(machine)) return json({ error: 'bad machine' }, 400);
      const groups = await saveSessGroups(env, machine, body.groups);
      return json({ ok: true, groups });
    }

    /* ── Costs of Living: stack spend proxy + Plaid + ingest + insights ──
       SPEND_TOKEN / PLAID_* / LLM keys stay on the Worker only — never client JS. */
    if (path === '/api/spend' && request.method === 'GET') {
      return proxySpend(env, request.url.includes('refresh=1'));
    }
    if (path === '/api/spend' && request.method === 'POST') {
      return proxySpendRefresh(env);
    }
    if (path === '/api/costs/bills' && request.method === 'GET') {
      return json({ bills: await loadBills(env) });
    }
    if (path === '/api/costs/bills' && request.method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const bills = sanitizeBills(body.bills);
      await env.HUB_KV.put(COSTS_BILLS_KEY, JSON.stringify(bills));
      return json({ ok: true, bills });
    }
    if (path === '/api/costs/snapshot' && request.method === 'GET') {
      return costsSnapshot(env, request.url.includes('refresh=1'));
    }
    if (path === '/api/costs/insights' && request.method === 'GET') {
      return json(await loadInsights(env));
    }
    if (path === '/api/costs/ingest' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      return costsIngest(env, { forceLlm: body.llm === true });
    }
    if (path === '/api/plaid/status' && request.method === 'GET') {
      return plaidStatus(env);
    }
    if (path === '/api/plaid/link-token' && request.method === 'POST') {
      return plaidLinkToken(env, request);
    }
    if (path === '/api/plaid/exchange' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      return plaidExchange(env, body, ctx);
    }
    if (path === '/api/plaid/sandbox-connect' && request.method === 'POST') {
      if ((env.PLAID_ENV || '').toLowerCase() === 'production') {
        return json({ error: 'Sandbox first bank is disabled on production. Use Connect bank.' }, 400);
      }
      return plaidSandboxConnect(env, ctx);
    }
    if (path === '/api/plaid/refresh' && request.method === 'POST') {
      return plaidRefresh(env, ctx);
    }
    if (path === '/api/plaid/item' && request.method === 'DELETE') {
      const body = await request.json().catch(() => ({}));
      return plaidRemoveItem(env, body.item_id);
    }

    /* ── Inventory Desk (Agent Inventory) — inventory proxy.
       FLIP_ADMIN_KEY stays on the Worker; browser only hits HUB_TOKEN routes. */
    if (path === '/api/flip/inventory' && request.method === 'GET') {
      return proxyFlip(env, '/inventory');
    }
    if (path === '/api/flip/stats' && request.method === 'GET') {
      return proxyFlip(env, '/stats');
    }
    if ((m = path.match(/^\/api\/flip\/items\/([a-z0-9-]+)\/(sold|status|edit|remove|link)$/)) && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      return proxyFlip(env, `/items/${m[1]}/${m[2]}`, { method: 'POST', body: JSON.stringify(body) });
    }

    /* ── Agent forever chats (2026-10-20) — one thread per agent in the
       agent-chat worker, shared with that agent's Telegram bot. Workstation does
       the thinking. AGENT_CHAT_KEY stays on the Worker. */
    if ((m = path.match(/^\/api\/agents\/(Inventory|harry|ingester|keeper|ops|coach|dealAgent|jc|rico)\/(thread|in)$/))) {
      if (m[2] === 'thread' && request.method === 'GET') {
        return proxyAgentChat(env, `/${m[1]}/thread${url.search}`);
      }
      if (m[2] === 'in' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        return proxyAgentChat(env, `/${m[1]}/in`, { method: 'POST', body: JSON.stringify({ text: body.text, channel: 'tab' }) });
      }
    }
    // The Fieldagent-parity desks (2026-10-23): the brain picker and Stuck? for the
    // Income Keeper and Ops Ops; only the fields each route takes are passed on.
    if ((m = path.match(/^\/api\/agents\/(Inventory|harry|ingester|keeper|ops|coach|dealAgent|jc|rico)\/(state|settings|unstick)$/))) {
      if (m[2] === 'state' && request.method === 'GET') return proxyAgentChat(env, `/${m[1]}/state`);
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const out = m[2] === 'settings' ? { model: body.model, effort: body.effort, ladder: body.ladder, pin: body.pin } : { force: body.force === true };
        return proxyAgentChat(env, `/${m[1]}/${m[2]}`, { method: 'POST', body: JSON.stringify(out) });
      }
    }

    /* ── Body (health spine) — the SAME Supabase health-events rows the OS ▸ The Body
       reads. One spine, two surfaces. Service key stays here, never in the PWA. */
    if (path === '/api/health' && request.method === 'GET') {
      try {
        return json(await healthSnapshot(env));
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, 502);
      }
    }
    if (path === '/api/health' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      try {
        const out = await healthLog(env, body);
        return json(out, out.status || 200);
      } catch (e) {
        return json({ error: String((e && e.message) || e) }, 502);
      }
    }

    return json({ error: 'not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(costsScheduled(env));
  },
};

/* ═══════════════════ Inventory Desk (Agent Inventory) ═══════════════════ */

const FLIP_WORKER = 'https://your-worker.example.com';

async function proxyFlip(env, flipPath, opts = {}) {
  if (!env.FLIP_ADMIN_KEY) {
    return json({
      ok: false,
      error: 'FLIP_ADMIN_KEY not configured on mothership hub',
      items: [],
      counts: { live: 0, pipeline: 0, sold: 0, total: 0, ask_on_floor: 0, revenue: 0 },
      fb_selling: 'https://www.facebook.com/marketplace/you/selling',
    }, 503);
  }
  try {
    const r = await fetch(FLIP_WORKER + flipPath, {
      method: opts.method || 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${env.FLIP_ADMIN_KEY}`,
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body || undefined,
    });
    const text = await r.text();
    return new Response(text, {
      status: r.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 502);
  }
}

/* ═══════════════════ Agent forever chats ═══════════════════ */

// Service binding: a Worker fetching another Worker on the same account over
// its workers.dev URL is 404'd at the edge.
async function proxyAgentChat(env, chatPath, opts = {}) {
  if (!env.AGENT_CHAT || !env.AGENT_CHAT_KEY) {
    return json({ ok: false, error: 'agent chat is not wired on the hub (AGENT_CHAT binding / AGENT_CHAT_KEY)' }, 503);
  }
  try {
    const r = await env.AGENT_CHAT.fetch(`https://agent-chat${chatPath}`, {
      method: opts.method || 'GET',
      headers: { authorization: `Bearer ${env.AGENT_CHAT_KEY}`, 'content-type': 'application/json' },
      body: opts.body || undefined,
    });
    return new Response(await r.text(), { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 502);
  }
}

/* ═══════════════════ Costs / Spend / Plaid / Ingest ═══════════════════ */

const COSTS_BILLS_KEY = 'costs:bills:v1';
const PLAID_ITEMS_KEY = 'costs:plaid:items:v1';
const PLAID_TX_KEY = 'costs:plaid:tx:v1';
const PLAID_RECUR_KEY = 'costs:plaid:recurring:v1';
const COSTS_INSIGHTS_KEY = 'costs:insights:v1';
const COSTS_MERGED_TX_KEY = 'costs:tx:enriched:v1';
const TX_KEEP = 2500;

/* Optional overrides only — product path is Plaid + ingest, not typing bills. */
const DEFAULT_BILLS = [];

async function loadBills(env) {
  const raw = await env.HUB_KV.get(COSTS_BILLS_KEY, 'json');
  return Array.isArray(raw) ? raw : DEFAULT_BILLS.slice();
}

function sanitizeBills(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((b) => b && b.name)
    .slice(0, 80)
    .map((b, i) => ({
      id: String(b.id || `bill_${i}`).slice(0, 64),
      name: String(b.name).slice(0, 80),
      monthly: Math.max(0, Number(b.monthly) || 0),
      mustPay: !!b.mustPay,
      category: String(b.category || 'Life').slice(0, 40),
      source: 'manual',
      note: b.note ? String(b.note).slice(0, 120) : undefined,
    }));
}

// Spend ledger leaves through the SPEND service binding (same-account,
// private — no public workers.dev URL, no CORS surface for anyone to find).
// Falls back to nothing: without the binding there is no way to reach it.
function spendFetch(env, path, init) {
  if (!env.SPEND || typeof env.SPEND.fetch !== 'function') return null;
  return env.SPEND.fetch(`https://spend-ledger${path}`, init);
}

async function proxySpend(env, refresh) {
  if (!env.SPEND_TOKEN) {
    return json({ ok: false, error: 'SPEND_TOKEN not configured on mothership hub' }, 503);
  }
  try {
    const r = await spendFetch(env, '/spend' + (refresh ? '?refresh=1' : ''), {
      headers: { accept: 'application/json', 'X-Spend-Token': env.SPEND_TOKEN },
    });
    if (!r) return json({ ok: false, error: 'SPEND service binding not configured on mothership hub' }, 503);
    const body = await r.text();
    return new Response(body, {
      status: r.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e) }, 502);
  }
}

async function proxySpendJson(env, refresh) {
  if (!env.SPEND_TOKEN) return { ok: false, error: 'SPEND_TOKEN not configured on mothership hub' };
  try {
    const r = await spendFetch(env, '/spend' + (refresh ? '?refresh=1' : ''), {
      headers: { accept: 'application/json', 'X-Spend-Token': env.SPEND_TOKEN },
    });
    if (!r) return { ok: false, error: 'SPEND service binding not configured on mothership hub' };
    return reconcileReceipts(await r.json());
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function proxySpendRefresh(env) {
  if (!env.SPEND_TOKEN) return json({ error: 'SPEND_TOKEN not configured' }, 503);
  try {
    const r = await spendFetch(env, '/refresh', {
      method: 'POST',
      headers: { accept: 'application/json', 'X-Spend-Token': env.SPEND_TOKEN },
    });
    if (!r) return json({ error: 'SPEND service binding not configured' }, 503);
    const body = await r.text();
    return new Response(body, {
      status: r.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}

function plaidHost(env) {
  const e = (env.PLAID_ENV || 'sandbox').toLowerCase();
  if (e === 'production') return 'https://production.plaid.com';
  if (e === 'development') return 'https://development.plaid.com';
  return 'https://sandbox.plaid.com';
}

function plaidConfigured(env) {
  return !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET);
}

function llmConfigured(env) {
  return !!env.LLM_GATE_KEY;
}

// Model calls leave through llm-gate (metered, killable, no vendor key here).
function gateFetch(env, path, init) {
  if (env.LLM_GATE && typeof env.LLM_GATE.fetch === 'function') {
    return env.LLM_GATE.fetch(`https://llm-gate${path}`, init);
  }
  return fetch(`${env.LLM_GATE_URL}${path}`, init);
}

async function plaidPost(env, path, body) {
  if (!plaidConfigured(env)) throw new Error('PLAID_CLIENT_ID / PLAID_SECRET not set on hub');
  const r = await fetch(plaidHost(env) + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.PLAID_CLIENT_ID,
      secret: env.PLAID_SECRET,
      ...body,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error_message || data?.error_code || `Plaid HTTP ${r.status}`;
    throw new Error(msg);
  }
  return data;
}

async function loadPlaidItems(env) {
  const raw = await env.HUB_KV.get(PLAID_ITEMS_KEY, 'json');
  return Array.isArray(raw) ? raw : [];
}

async function savePlaidItems(env, items) {
  await env.HUB_KV.put(PLAID_ITEMS_KEY, JSON.stringify(items));
}

function monthStartIso() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function daysAgoIso(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

function normalizeTx(t, it) {
  const amt = Number(t.amount);
  // Plaid: positive = money leaving account (spend). Negative = credit/income.
  const spend = Number.isFinite(amt) ? amt : 0;
  const pfc = t.personal_finance_category || {};
  return {
    transaction_id: t.transaction_id || t.pending_transaction_id || null,
    pending_transaction_id: t.pending_transaction_id || null,
    name: t.merchant_name || t.name || 'Transaction',
    raw_name: t.name || null,
    merchant_name: t.merchant_name || null,
    amount: spend,
    date: t.date || t.authorized_date || null,
    pending: !!t.pending,
    account_id: t.account_id || null,
    category: t.category || null,
    pfc_primary: pfc.primary || null,
    pfc_detailed: pfc.detailed || null,
    institution_name: it?.institution_name || t.institution_name || null,
    item_id: it?.item_id || t.item_id || null,
    iso_currency_code: t.iso_currency_code || 'USD',
  };
}

function txText(t) {
  return `${t?.name || ''} ${t?.raw_name || ''} ${t?.merchant_name || ''} ${t?.description || ''}`;
}

// Money leaving an account that is NOT living spend: own-account moves,
// card autopay, brokerage deposits, ATM, payroll/income.
function isMoneyMove(t) {
  const pfc = String(t?.pfc_primary || '');
  if (t?.pfc_detailed === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return true;
  if (/\bCAPITAL ONE ONLINE PYMT\b/i.test(txText(t))) return true;
  if (/ATM.*WITHDRAW|WITHDRAW.*ATM/i.test(txText(t))) return true;
  // A bank's generic TRANSFER_OUT bucket can contain an actual ACH bill.
  // Only named own-account/payment moves are certain; review the rest.
  if (pfc === 'TRANSFER_IN' || pfc === 'INCOME') return true;
  const text = txText(t);
  if (/\b(payroll|direct\s*dep|salary|deposit|irs\s*treas|refund)\b/i.test(text) && !/brokerage/i.test(text)) {
    if (pfc === 'INCOME' || /\b(payroll|direct\s*dep|salary)\b/i.test(text)) return true;
  }
  if (/brokerage\s*deposit|withdrawal to |mobile pmt|credit card payment|payment to (citi|chase|capital|amex|discover|well)/i.test(text)) return true;
  if (/\b(autopay|auto[\s-]?pay)\b/i.test(text) && !/insurance|mortgage|rent/i.test(text)) return true;
  if (pfc === 'LOAN_PAYMENTS' && /autopay|mobile pmt|payment/i.test(text) && !/mortgage|rent/i.test(text)) return true;
  return false;
}

function countsAsLifeSpend(t) {
  const a = Number(t?.amount);
  if (!Number.isFinite(a) || a === 0) return false;
  if (t?.error || t?.pending || t?.enrich_category === 'Transfer' || t?.enrich_category === 'Income') return false;
  if (isMoneyMove(t)) return false;
  return true;
}

function sumOutflowMonth(txns, monthPrefix) {
  return monthBuckets(txns, monthPrefix);
}

function recurringMonthly(recurring) {
  let out = 0;
  let must = 0;
  const rows = [];
  for (const r of recurring || []) {
    if (r.direction === 'in') continue;
    const amt = Math.abs(Number(r.average_amount?.amount ?? r.last_amount?.amount ?? r.amount ?? 0));
    if (!Number.isFinite(amt) || amt <= 0) continue;
    const freq = String(r.frequency || 'MONTHLY').toUpperCase();
    let monthly = amt;
    if (freq === 'BIWEEKLY') monthly = amt * 26 / 12;
    else if (freq === 'SEMI_MONTHLY') monthly = amt * 2;
    else if (freq === 'WEEKLY') monthly = amt * 52 / 12;
    else if (freq.includes('YEAR') || freq.includes('ANNUAL')) monthly = amt / 12;
    else if (freq.includes('QUARTER')) monthly = amt / 3;
    monthly = Math.round(monthly * 100) / 100;
    const name = r.merchant_name || r.description || r.name || 'Recurring';
    const cat = categorizeName(name, r);
    const move = isMoneyMove({ name, raw_name: r.description, merchant_name: r.merchant_name, pfc_primary: r.pfc_primary });
    const review = cat === 'Transfer' && !move;
    const mustPay = !move && !review && isMustPayCategory(cat);
    if (!move && !review) out += monthly;
    if (mustPay) must += monthly;
    rows.push({
      id: r.stream_id || r.id || null,
      name,
      monthly,
      amount: amt,
      frequency: r.frequency || 'MONTHLY',
      category: move ? 'Transfer' : cat,
      mustPay,
      money_move: move,
      review,
      institution: r.institution || null,
      item_id: r.item_id || null,
      direction: r.direction || 'out',
      source: 'plaid',
      status: r.status || null,
    });
  }
  rows.sort((a, b) => b.monthly - a.monthly);
  return {
    recurringMonth: Math.round(out * 100) / 100,
    mustPayMonth: Math.round(must * 100) / 100,
    rows,
  };
}

/* ── Rule-based merchant / Plaid PFC categorize (works with zero LLM keys) ── */

const CAT_RULES = [
  { cat: 'Housing', re: /\b(rent|mortgage|landlord|apartment|hoa|property\s*manag)/i },
  { cat: 'Utilities', re: /\b(electric|power|gas\s*co|water|sewer|trash|comcast|xfinity|spectrum|verizon|at&t|t-?mobile|internet|utility)/i },
  { cat: 'Insurance', re: /\b(insurance|geico|progressive|state\s*farm|allstate|health\s*plan)/i },
  { cat: 'Food', re: /\b(uber\s*eats|doordash|grubhub|mcdonald|starbucks|chipotle|restaurant|cafe|grocery|whole\s*foods|trader\s*joe|kroger|walmart|costco|safeway)/i },
  { cat: 'Transport', re: /\b(uber(?!\s*eats)|lyft|shell|exxon|chevron|gas\s*station|parking|toll|metro|transit|car\s*pay|toyota|honda|ford\s*credit)/i },
  { cat: 'Subscriptions', re: /\b(netflix|spotify|hulu|disney|youtube\s*premium|apple\.com\/bill|icloud|adobe|microsoft|office\s*365|dropbox|notion|slack|zoom|github|chatgpt|openai|anthropic|claude|cursor|heygen|elevenlabs|midjourney|gemini|descript|wispr|x\s*corp|stockcharts|eodhd|google\s*(one|workspace)|sqsp|squarespace)/i },
  { cat: 'Stack', re: /\b(cloudflare|supabase|vercel|aws|amazon\s*web|google\s*cloud|digitalocean|heroku|twilio|sendgrid|stripe|plaid|eodhd)/i },
  { cat: 'Health', re: /\b(pharmacy|cvs|walgreens|doctor|dental|medical|hospital|clinic|gym|planet\s*fitness|yoga\s*box)/i },
  { cat: 'Shopping', re: /\b(amazon|amzn|target|best\s*buy|ebay|etsy|walmart\.com)/i },
  { cat: 'Entertainment', re: /\b(steam|playstation|xbox|nintendo|ticketmaster|amc|cinema|concert)/i },
  { cat: 'Fees', re: /\b(fee|interest|overdraft|late\s*fee|service\s*charge|atm)/i },
  { cat: 'Income', re: /\b(payroll|direct\s*dep|salary|deposit|irs\s*treas|refund|venmo\s*cashout)/i },
  { cat: 'Transfer', re: /\b(transfer|venmo|zelle|paypal|cash\s*app|wire|ach)/i },
];

const PFC_MAP = {
  RENT_AND_UTILITIES: 'Utilities',
  FOOD_AND_DRINK: 'Food',
  TRANSPORTATION: 'Transport',
  TRAVEL: 'Transport',
  GENERAL_MERCHANDISE: 'Shopping',
  ENTERTAINMENT: 'Entertainment',
  PERSONAL_CARE: 'Health',
  MEDICAL: 'Health',
  BANK_FEES: 'Fees',
  LOAN_PAYMENTS: 'Housing',
  INCOME: 'Income',
  TRANSFER_IN: 'Transfer',
  TRANSFER_OUT: 'Transfer',
};

function isMustPayCategory(cat) {
  return ['Housing', 'Utilities', 'Insurance', 'Transport', 'Health'].includes(cat);
}

function categorizeName(name, meta = {}) {
  const text = String(name || '');
  if (/^(JPMorgan Chase|CAPITAL ONE)$/i.test(text) && meta.pfc_detailed !== 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return 'Transfer';
  if (isMoneyMove({ ...meta, name: text })) return 'Transfer';
  if (/^x(?:\s+premium\+?)?$/i.test(text.trim())) return 'Subscriptions';
  // Name rules beat vague Plaid buckets (GENERAL_SERVICES, GOVERNMENT_AND_NON_PROFIT).
  for (const r of CAT_RULES) {
    if (r.re.test(text)) return r.cat;
  }
  const detailed = meta.pfc_detailed || meta.personal_finance_category?.detailed || '';
  if (/SUBSCRIPTION|SOFTWARE|DIGITAL/i.test(detailed)) return 'Subscriptions';
  const pfc = meta.pfc_primary || meta.personal_finance_category?.primary;
  if (pfc && PFC_MAP[pfc]) return PFC_MAP[pfc];
  if (pfc === 'GENERAL_SERVICES') return 'Subscriptions';
  if (pfc === 'GOVERNMENT_AND_NON_PROFIT') return 'Fees';
  const plaidCat = Array.isArray(meta.category) ? meta.category.join(' ') : '';
  if (plaidCat) {
    for (const r of CAT_RULES) {
      if (r.re.test(plaidCat)) return r.cat;
    }
  }
  return 'Other';
}

function enrichTransactions(txns) {
  return (txns || []).map((t) => {
    const move = isMoneyMove(t);
    const cat = move ? 'Transfer' : categorizeName(t.name || t.merchant_name, t);
    const spend = countsAsLifeSpend({ ...t, enrich_category: cat });
    const cuttable = spend && ['Subscriptions', 'Entertainment', 'Shopping', 'Food', 'Stack'].includes(cat);
    return {
      ...t,
      enrich_category: cat,
      money_move: move,
      cuttable,
      must_pay: spend && isMustPayCategory(cat),
    };
  });
}

function buildRuleInsights(txns, recurringMeta, stack, bills) {
  const month = monthStartIso().slice(0, 7);
  const enriched = enrichTransactions(txns);
  const byCat = {};
  const byMerchant = {};
  let monthOut = 0;

  let monthMoved = 0;
  for (const t of enriched) {
    if (!t.date || !String(t.date).startsWith(month)) continue;
    const a = Number(t.amount);
    if (!Number.isFinite(a) || a === 0) continue;
    if (t.money_move || !countsAsLifeSpend(t)) {
      if (t.money_move && !t.pending) monthMoved += Math.max(0, a);
      continue;
    }
    monthOut += a;
    const cat = t.enrich_category || 'Other';
    byCat[cat] = (byCat[cat] || 0) + a;
    const merch = (t.merchant_name || t.name || 'Unknown').slice(0, 60);
    byMerchant[merch] = (byMerchant[merch] || 0) + a;
  }

  const categories = Object.entries(byCat)
    .map(([name, total]) => ({ name, total: Math.round(total * 100) / 100 }))
    .sort((a, b) => b.total - a.total);

  const merchants = Object.entries(byMerchant)
    .map(([name, total]) => ({ name, total: Math.round(total * 100) / 100 }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 25);

  const cuts = [];
  // Recurring outflows tagged cuttable
  for (const r of recurringMeta.rows || []) {
    if (r.money_move || r.review) continue;
    if (['Subscriptions', 'Entertainment', 'Stack', 'Shopping'].includes(r.category) && r.monthly >= 5) {
      cuts.push({
        id: `rec_${r.id || r.name}`,
        title: r.name,
        monthly: r.monthly,
        annual: Math.round(r.monthly * 12 * 100) / 100,
        reason: `Recurring ${r.frequency || 'monthly'} · ${r.category}`,
        category: r.category,
        action: r.category === 'Stack' || /heygen|elevenlabs/i.test(r.name)
          ? 'Review / cancel if unused'
          : 'Cancel or downgrade',
        source: 'plaid-recurring',
      });
    }
  }
  // High merchants this month not already in cuts
  const cutNames = new Set(cuts.map((c) => c.title.toLowerCase()));
  for (const m of merchants.slice(0, 12)) {
    if (m.total < 15) continue;
    const cat = categorizeName(m.name);
    if (!['Subscriptions', 'Entertainment', 'Shopping', 'Food', 'Stack'].includes(cat)) continue;
    if (cutNames.has(m.name.toLowerCase())) continue;
    cuts.push({
      id: `merch_${m.name.slice(0, 24)}`,
      title: m.name,
      monthly: m.total,
      annual: Math.round(m.total * 12 * 100) / 100,
      reason: `${cat} · $${m.total.toFixed(0)} this month`,
      category: cat,
      action: cat === 'Food' ? 'Cap dining / delivery' : 'Cut or reduce',
      source: 'merchant-rollup',
    });
  }
  cuts.sort((a, b) => b.monthly - a.monthly);
  const stackMonth = Number(stack?.totals?.month) || 0;
  const outflow = sumOutflowMonth(enriched, month);

  return {
    at: new Date().toISOString(),
    engine: 'rules',
    month,
    kpis: {
      bankMonthOutflow: Math.round(monthOut * 100) / 100,
      bankMonthMoved: Math.round(monthMoved * 100) / 100,
      bankMonthPending: outflow.pending,
      bankMonthReview: outflow.review,
      recurringMonth: recurringMeta.recurringMonth,
      stackMonth,
    },
    categories,
    merchants,
    cuts: cuts.slice(0, 20),
    recurring: recurringMeta.rows,
    summary: `Posted bank purchases ${month}: $${monthOut.toFixed(0)}. Pending and ambiguous transfers are separate. Stack receipts may overlap these purchases.`,
    llm: { available: false, used: false },
  };
}

async function callLlmInsights(env, ruleInsights, sampleTx) {
  const sys = `You are Lenny's money agent on Mothership Costs. Given bank + stack spend, return ONLY compact JSON:
{"summary":"2-3 blunt sentences","cuts":[{"title":"string","monthly":number,"reason":"string","action":"string","category":"string"}],"notes":["optional string"]}
Focus on cancellable subs, Creator tiers vs API, dining bloat, duplicate tools. USD. No markdown.`;
  const user = JSON.stringify({
    month: ruleInsights.month,
    kpis: ruleInsights.kpis,
    categories: ruleInsights.categories.slice(0, 12),
    topMerchants: ruleInsights.merchants.slice(0, 15),
    recurring: (ruleInsights.recurring || []).slice(0, 20).map((r) => ({
      name: r.name, monthly: r.monthly, category: r.category, frequency: r.frequency,
    })),
    ruleCuts: (ruleInsights.cuts || []).slice(0, 12),
    sampleTx: (sampleTx || []).slice(0, 40).map((t) => ({
      date: t.date, name: t.name, amount: t.amount, cat: t.enrich_category,
    })),
  });

  try {
    if (env.LLM_GATE_KEY) {
      // Subscription ladder only (Claude Max -> Grok Build -> Antigravity on
      // Workstation), never a metered vendor. Lenny 2026-09-16: this used to call the
      // paid xAI passthrough by name every 6 hours. No model is named so the gate
      // walks the ladder; no response_format because a structured request falls
      // through to a metered vendor even on the sub lane — parseLlmJson reads the
      // JSON out of plain text instead. x-gate-policy: sub pins the lane even if
      // mothership-hub's app policy is ever raised. Workstation asleep = no LLM pass,
      // and the rule-based insights still render.
      const r = await gateFetch(env, '/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gate-key': env.LLM_GATE_KEY,
          'x-gate-app': 'mothership-hub',
          'x-gate-policy': 'sub',
        },
        body: JSON.stringify({
          temperature: 0.2,
          max_tokens: 1200,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: user },
          ],
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || data?.error || `subscription lane via gate HTTP ${r.status}`);
      return parseLlmJson(data.choices?.[0]?.message?.content || '');
    }
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
  return { error: 'no LLM key' };
}

function parseLlmJson(text) {
  const raw = String(text || '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('LLM returned no JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

async function loadInsights(env) {
  const raw = await env.HUB_KV.get(COSTS_INSIGHTS_KEY, 'json');
  if (raw && typeof raw === 'object') return raw;
  return {
    at: null,
    engine: 'none',
    summary: 'No ingest yet. Connect banks or tap Refresh.',
    kpis: {},
    categories: [],
    merchants: [],
    cuts: [],
    recurring: [],
    llm: { available: llmConfigured(env), used: false },
  };
}

async function costsIngest(env, opts = {}) {
  const txRaw = (await env.HUB_KV.get(PLAID_TX_KEY, 'json')) || [];
  const recRaw = (await env.HUB_KV.get(PLAID_RECUR_KEY, 'json')) || [];
  const bills = await loadBills(env);
  const stack = await proxySpendJson(env, false);
  const recurringMeta = recurringMonthly(recRaw);
  const enriched = enrichTransactions(txRaw);
  await env.HUB_KV.put(COSTS_MERGED_TX_KEY, JSON.stringify(enriched.slice(0, TX_KEEP)));

  let insights = buildRuleInsights(enriched, recurringMeta, stack, bills);
  insights.llm = { available: llmConfigured(env), used: false };

  // Bank refreshes, webhooks, and the ordinary ideas button never invoke a model.
  const shouldLlm = opts.forceLlm === true;
  if (shouldLlm && llmConfigured(env)) {
    const llm = await callLlmInsights(env, insights, enriched.filter((t) => countsAsLifeSpend(t)));
    if (llm && !llm.error) {
      insights.engine = 'rules+llm';
      insights.llm = { available: true, used: true, at: new Date().toISOString() };
      if (llm.summary) insights.summary = String(llm.summary).slice(0, 600);
      if (Array.isArray(llm.cuts) && llm.cuts.length) {
        const llmCuts = llm.cuts.slice(0, 15).map((c, i) => ({
          id: `llm_${i}`,
          title: String(c.title || 'Cut').slice(0, 80),
          monthly: Math.max(0, Number(c.monthly) || 0),
          annual: Math.round(Math.max(0, Number(c.monthly) || 0) * 12 * 100) / 100,
          reason: String(c.reason || '').slice(0, 160),
          action: String(c.action || 'Review').slice(0, 80),
          category: String(c.category || 'Other').slice(0, 40),
          source: 'llm',
        }));
        // Prefer LLM order but keep high rule cuts not duplicated
        const seen = new Set(llmCuts.map((c) => c.title.toLowerCase()));
        const extra = insights.cuts.filter((c) => !seen.has(c.title.toLowerCase())).slice(0, 8);
        insights.cuts = [...llmCuts, ...extra].slice(0, 20);
      }
      if (Array.isArray(llm.notes)) insights.notes = llm.notes.map((n) => String(n).slice(0, 200)).slice(0, 8);
    } else if (llm?.error) {
      insights.llm = { available: true, used: false, error: llm.error };
    }
  }

  await env.HUB_KV.put(COSTS_INSIGHTS_KEY, JSON.stringify(insights));
  return json({ ok: true, insights, txCount: enriched.length, recurringCount: recurringMeta.rows.length });
}

async function costsSnapshot(env, refresh) {
  const [stack, bills, plaidBody] = await Promise.all([
    proxySpendJson(env, refresh),
    loadBills(env),
    plaidStatusData(env),
  ]);
  // Rebuild from the same current bank snapshot as the headline. Cached prose
  // must never override today's transactions or categories.
  const recurringMeta = recurringMonthly(plaidBody.recurring);
  const ins = buildRuleInsights(plaidBody.transactions, recurringMeta, stack, bills);
  ins.llm = { available: llmConfigured(env), used: false };
  return json({
    ok: true,
    stack,
    bills,
    plaid: plaidBody,
    insights: ins,
    llmAvailable: llmConfigured(env),
  });
}

async function plaidStatusData(env) {
  const base = {
    configured: plaidConfigured(env),
    env: env.PLAID_ENV || 'sandbox',
    items: [],
    transactions: [],
    recurring: [],
    recurringMonth: 0,
    mustPayMonth: 0,
    bankMonthOutflow: 0,
    bankMonthMoved: 0,
    lastRefresh: null,
  };
  if (!plaidConfigured(env)) return base;

  const items = await loadPlaidItems(env);
  const transactions = enrichTransactions(reconcileTransactions((await env.HUB_KV.get(PLAID_TX_KEY, 'json')) || []));
  const recurring = (await env.HUB_KV.get(PLAID_RECUR_KEY, 'json')) || [];
  const meta = recurringMonthly(recurring);
  const month = monthStartIso().slice(0, 7);
  const outflow = sumOutflowMonth(transactions, month);
  const safeItems = items.map(({ access_token, ...rest }) => rest);
  const lastRefresh = items.reduce((max, it) => {
    const t = it.lastRefresh || null;
    if (!t) return max;
    return !max || t > max ? t : max;
  }, null);

  return {
    ...base,
    items: safeItems,
    transactions,
    recurring: meta.rows.length ? meta.rows : recurring,
    recurringMonth: meta.recurringMonth,
    mustPayMonth: meta.mustPayMonth,
    bankMonthOutflow: outflow.spend,
    bankMonthMoved: outflow.moved,
    bankMonthPending: outflow.pending,
    bankMonthReview: outflow.review,
    lastRefresh,
  };
}

async function plaidStatus(env) {
  return json(await plaidStatusData(env));
}

async function plaidLinkToken(env, request) {
  try {
    const origin = new URL(request.url).origin;
    const body = {
      user: { client_user_id: 'owner-mothership' },
      client_name: 'Mothership Costs',
      products: ['transactions'],
      country_codes: ['US'],
      language: 'en',
      webhook: `${origin}/api/plaid/webhook`,
    };
    // transactions/recurring is product-dependent; webhook always registered
    const data = await plaidPost(env, '/link/token/create', body);
    return json({ link_token: data.link_token, expiration: data.expiration || null });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}

async function storeExchangedItem(env, exchange, meta = {}, ctx = null) {
  const items = await loadPlaidItems(env);
  const entry = {
    item_id: exchange.item_id,
    access_token: exchange.access_token,
    institution_id: meta.institution?.institution_id || meta.institution_id || null,
    institution_name: meta.institution?.name || meta.institution_name || null,
    accounts: (meta.accounts || []).map((a) => ({
      id: a.id || a.account_id || null,
      name: a.name || null,
      mask: a.mask || null,
      type: a.type || null,
      subtype: a.subtype || null,
    })),
    cursor: '',
    env: env.PLAID_ENV || 'sandbox',
    linkedAt: new Date().toISOString(),
    lastRefresh: null,
  };
  const next = items.filter((i) => i.item_id !== entry.item_id);
  next.push(entry);
  await savePlaidItems(env, next);
  const run = async () => {
    try {
      await plaidRefreshRun(env);
      await costsIngest(env);
    } catch { /* non-fatal */ }
  };
  if (ctx?.waitUntil) ctx.waitUntil(run());
  else await run();
  return entry;
}

async function plaidExchange(env, body, ctx) {
  try {
    if (!body?.public_token) return json({ error: 'public_token required' }, 400);
    const exchange = await plaidPost(env, '/item/public_token/exchange', {
      public_token: body.public_token,
    });
    const entry = await storeExchangedItem(env, exchange, body, ctx);
    const { access_token, ...safe } = entry;
    return json({ ok: true, item: safe });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}

async function plaidSandboxConnect(env, ctx) {
  try {
    const pub = await plaidPost(env, '/sandbox/public_token/create', {
      institution_id: 'ins_109508',
      initial_products: ['transactions'],
    });
    const exchange = await plaidPost(env, '/item/public_token/exchange', {
      public_token: pub.public_token,
    });
    const entry = await storeExchangedItem(env, exchange, {
      institution_id: 'ins_109508',
      institution_name: 'First Platypus Bank (sandbox)',
    }, ctx);
    const { access_token, ...safe } = entry;
    return json({ ok: true, item: safe });
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}

async function plaidRefreshRun(env) {
  const items = await loadPlaidItems(env);
  if (!items.length) {
    return { ok: true, transactions: [], recurring: [], message: 'no items' };
  }

  const existing = (await env.HUB_KV.get(PLAID_TX_KEY, 'json')) || [];
  let incoming = [];
  const allRemoved = [];
  const allRec = [];
  const start = daysAgoIso(90);
  const end = daysAgoIso(0);
  const now = new Date().toISOString();

  for (const it of items) {
    if (!it.access_token) continue;
    try {
      let added = [];
      let modified = [];
      let removed = [];
      let usedSync = false;
      try {
        let cursor = it.cursor || '';
        let hasMore = true;
        let guard = 0;
        while (hasMore && guard < 8) {
          guard++;
          const sync = await plaidPost(env, '/transactions/sync', {
            access_token: it.access_token,
            cursor,
            count: 100,
          });
          added = added.concat(sync.added || []);
          modified = modified.concat(sync.modified || []);
          removed = removed.concat(sync.removed || []);
          cursor = sync.next_cursor || cursor;
          hasMore = !!sync.has_more;
          usedSync = true;
        }
        it.cursor = cursor;
      } catch {
        // fall back to /transactions/get window
        let offset = 0;
        let total = Infinity;
        while (offset < total && offset < 400) {
          const got = await plaidPost(env, '/transactions/get', {
            access_token: it.access_token,
            start_date: start,
            end_date: end,
            options: { count: 100, offset },
          });
          const batch = got.transactions || [];
          added = added.concat(batch);
          total = got.total_transactions ?? batch.length;
          offset += batch.length;
          if (!batch.length) break;
        }
      }

      const removedIds = new Set((removed || []).map((r) => r.transaction_id).filter(Boolean));
      allRemoved.push(...removed);
      for (const t of [...added, ...modified]) {
        if (t.transaction_id && removedIds.has(t.transaction_id)) continue;
        incoming.push(normalizeTx(t, it));
      }
      it.lastRefresh = now;
      it.syncMode = usedSync ? 'sync' : 'get';
    } catch (e) {
      it.lastError = String((e && e.message) || e);
      incoming.push({
        transaction_id: null,
        name: `Plaid error (${it.institution_name || it.item_id})`,
        amount: 0,
        date: end,
        error: String((e && e.message) || e),
        institution_name: it.institution_name,
        item_id: it.item_id,
      });
    }

    try {
      const rec = await plaidPost(env, '/transactions/recurring/get', {
        access_token: it.access_token,
      });
      for (const stream of (rec.outflow_streams || [])) {
        allRec.push({ ...stream, institution: it.institution_name, item_id: it.item_id, direction: 'out' });
      }
      for (const stream of (rec.inflow_streams || [])) {
        allRec.push({ ...stream, institution: it.institution_name, item_id: it.item_id, direction: 'in' });
      }
    } catch {
      // derive pseudo-recurring from merchant repeats if product not entitled
    }
  }

  // If Plaid recurring empty, synthesize from repeated merchants (last 60d)
  if (!allRec.length) {
    const windowStart = daysAgoIso(60);
    const buckets = {};
    for (const t of reconcileTransactions(existing, incoming, allRemoved)) {
      if (!t.date || t.date < windowStart) continue;
      const a = Number(t.amount);
      if (!Number.isFinite(a) || a <= 0) continue;
      if (t.pending || isMoneyMove(t) || categorizeName(t.name || t.merchant_name, t) === 'Transfer') continue;
      const key = (t.merchant_name || t.name || '').toLowerCase().slice(0, 40);
      if (!key || key.includes('plaid error')) continue;
      if (!buckets[key]) buckets[key] = { name: t.merchant_name || t.name, amounts: [], dates: [] };
      buckets[key].amounts.push(a);
      buckets[key].dates.push(t.date);
    }
    for (const b of Object.values(buckets)) {
      if (b.amounts.length < 2) continue;
      const avg = b.amounts.reduce((s, x) => s + x, 0) / b.amounts.length;
      allRec.push({
        stream_id: `synth_${b.name}`.slice(0, 40),
        merchant_name: b.name,
        average_amount: { amount: Math.round(avg * 100) / 100 },
        frequency: 'MONTHLY',
        direction: 'out',
        status: 'SYNTHESIZED',
        institution: null,
      });
    }
  }

  // Drop removed ids from store when using sync
  let store = reconcileTransactions(existing, incoming, allRemoved).slice(0, TX_KEEP);
  store = enrichTransactions(store);

  await savePlaidItems(env, items);
  await env.HUB_KV.put(PLAID_TX_KEY, JSON.stringify(store.slice(0, TX_KEEP)));
  await env.HUB_KV.put(PLAID_RECUR_KEY, JSON.stringify(allRec.slice(0, 100)));

  return {
    ok: true,
    transactions: store.slice(0, 50),
    recurring: allRec.slice(0, 40),
    txTotal: store.length,
    itemCount: items.length,
  };
}

async function plaidRefresh(env, ctx) {
  try {
    const result = await plaidRefreshRun(env);
    const ingest = async () => {
      try { await costsIngest(env); } catch { /* non-fatal */ }
    };
    if (ctx?.waitUntil) ctx.waitUntil(ingest());
    else await ingest();
    return json(result);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 502);
  }
}

async function plaidRemoveItem(env, itemId) {
  if (!itemId) return json({ error: 'item_id required' }, 400);
  const items = await loadPlaidItems(env);
  const hit = items.find((i) => i.item_id === itemId);
  if (hit?.access_token && plaidConfigured(env)) {
    try {
      await plaidPost(env, '/item/remove', { access_token: hit.access_token });
    } catch { /* still drop locally */ }
  }
  await savePlaidItems(env, items.filter((i) => i.item_id !== itemId));
  // prune tx for that item
  const tx = ((await env.HUB_KV.get(PLAID_TX_KEY, 'json')) || []).filter((t) => t.item_id !== itemId);
  const rec = ((await env.HUB_KV.get(PLAID_RECUR_KEY, 'json')) || []).filter((t) => t.item_id !== itemId);
  await env.HUB_KV.put(PLAID_TX_KEY, JSON.stringify(tx));
  await env.HUB_KV.put(PLAID_RECUR_KEY, JSON.stringify(rec));
  try { await costsIngest(env); } catch { /* ok */ }
  return json({ ok: true });
}

async function handlePlaidWebhook(request, env, ctx) {
  const body = await request.json().catch(() => ({}));
  const type = body.webhook_type || body.webhook_code || 'unknown';
  // Lightweight accept — full JWT verification can land when PLAID_* production is live
  const code = body.webhook_code || '';
  const shouldRefresh = /SYNC|TRANSACTIONS|DEFAULT_UPDATE|HISTORICAL|INITIAL|RECURRING/i.test(`${type} ${code}`);
  if (shouldRefresh && plaidConfigured(env)) {
    const run = async () => {
      try {
        await plaidRefreshRun(env);
        await costsIngest(env);
      } catch { /* logged via lastError on items */ }
    };
    if (ctx?.waitUntil) ctx.waitUntil(run());
    else await run();
  }
  return json({ ok: true, received: type, code });
}

async function costsScheduled(env) {
  if (!plaidConfigured(env)) return;
  const items = await loadPlaidItems(env);
  if (!items.length) return;
  try {
    await plaidRefreshRun(env);
    await costsIngest(env);
  } catch {
    /* cron soft-fail */
  }
}
