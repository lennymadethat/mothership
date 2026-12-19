'use strict';
// Slice 8a — telegram.js: the Telegram lane (bridge 1.9.56, 2026-10-09). A
// TWO-WAY line between Lenny's own Telegram chat and CARL, the held operator
// (lib/operator/brain.js), on CARL's bot. Pure and injectable — fetch, now,
// brain, statePath, log, setTimeout/clearTimeout, oplog, writeFile/readFile —
// and nothing runs at require time. bridge.js builds ONE lane and starts it,
// only behind cfg.operator.enabled && cfg.operator.telegram !== false and with
// both env names present (TG_TOKEN_CARL, TG_CHAT_ID_LENNY: process.env first,
// then .env.master by NAME, like lib/llm-gate.js).
//
// INBOUND — one long poller: getUpdates (timeout 50 s, allowed_updates
// ["message"]). The offset (highest update_id + 1) and the local queue are
// written to data/operator/telegram-state.json in ONE atomic write before a
// message is acted on, so no update is processed twice across restarts. It is
// at-most-once on purpose: a message a restart catches in CARL's hands or
// mid-handover is reported back once ("the bridge restarted…") and never
// re-sent; one still waiting untouched in the queue goes to him when he is
// free (over 30 min old, it is reported instead). The first run ever skips the
// backlog (offset -1: earlier updates are forgotten, never acted on). Errors back off 1 s → 60 s (Telegram's own retry_after wins on a 429);
// a refused token (401/404) stops the lane by name. Only messages whose
// chat.id is TG_CHAT_ID_LENNY are read; any other chat is ignored and logged
// once per id — never answered.
//   /start     → one line "CARL here." (no turn)
//   plain text → a desk message: brain.say({text, clientMsgId: 'tg-<update_id>',
//                caller: 'telegram'}), exactly what the phone's op.say does —
//                the saidId is minted by said.js's client door as client
//                'telegram'; the desk row never carries the chat id. CARL off /
//                dead / stopped by a failed check → brain.start({resume}) first
//                (the phone's start-on-first-message); the gate asks for the
//                self-check → it runs (selfCheck:true, a fresh check-tg-<uuid>
//                nonce each time) and the lane waits for its verdict; a failed
//                verdict is answered in plain sentences and nothing is sent. Any
//                other refusal (usage cap, not elevated, not enabled, …) is
//                replied VERBATIM, once — the lane never retries a message.
//                CARL busy → the message waits in the local FIFO (persisted), the
//                chat is told once "queued behind the current reply", and it goes
//                in when CARL is idle: one message per turn, never written
//                mid-turn. Identical text to the previous Telegram message within
//                60 s is dropped. A message older than 30 min (it waited while the
//                bridge was down) is answered, never sent.
// OUTBOUND — replies for exchanges this lane started (saidIds it minted). Since
// 1.9.90 an exchange typed on the web desk is MIRRORED here when it ends, with
// disable_notification (no buzz: he typed it himself) — his line, then CARL's
// reply — so this chat and the desk read as one conversation (mirrorDesk).
//   typing    → sendChatAction when the turn starts, then every 5 s while he
//               works on it (and through his self-check), capped at 30 min a turn
//   done      → the "In plain English:" block FIRST as its own message (label
//               and fence stripped), then the rest in ≤ 3800-char chunks on
//               paragraph boundaries, one sendMessage each, in order, then the
//               stamp ("answered in 17 s · $0.21 API-equivalent · subscription,
//               not billed"). Plain text: parse_mode is never set (his replies
//               carry **, backticks and fences).
//   noack     → past 10 s, one line "CARL didn't acknowledge; the desk shows the same"
//   died / stopped / stopped-by-selfcheck → one line with the plain reason
//   pending-hold, a weak echo, delivery-notice, ratelimit → nothing
//   helm-switch (slice 9.0) → CONTINUING, never a stop: an op.state or a
//               failed/hold frame with reason 'helm-switch' keeps the exchange
//               open (typing goes on: the next helm has it), drops nothing,
//               and the queue waits while op.status says `switching`; a say
//               answered busy (helm-switch) is re-queued, never refused. The
//               stamp names any helm but CARL's home ("gpt-6-astra via Codex").
// RECORDS — every inbound message from Lenny → one oplog row (verb op.say,
// caller + helm telegram, the text masked and capped at 200 like every arg);
// every sendMessage → one row (message id + byte count, never the text).
// "[telegram]" lines in bridge.log for start / stop / backoff / ignored chats.
//
// The token lives in memory only: never in a log line, an oplog row or the
// state file (every log line and error text is scrubbed; the state holds no
// token and no chat id). One poller per bot per process (POLLERS): a stray
// second lane refuses to start, so nothing is ever answered twice.
// The proactive rule (one message per run, quiet 21–06) is for CARL speaking
// FIRST. This lane never does: everything it sends answers a message Lenny
// sent from this chat, so replies are not limited.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const uploadRules = require('../uploads');
const tgSettings = require('./telegram-settings');

const API_BASE = 'https://api.telegram.org';
const ENV_TOKEN = 'TG_TOKEN_CARL';
const ENV_CHAT = 'TG_CHAT_ID_LENNY';
const CLIENT = 'telegram';
// SuperCARL (2026-10-15): a notice's Proceed button arrives as a callback_query.
const ALLOWED_UPDATES = ['message', 'callback_query'];
const CALLBACK_RE = /^sc:(p|d):(n-[0-9a-f]{8,40})$/;
const POLL_TIMEOUT_S = 50;
const POLL_ABORT_MS = (POLL_TIMEOUT_S + 15) * 1000;   // the client gives up 15 s after Telegram's own hold
const SEND_TIMEOUT_MS = 20_000;
const SEND_TRIES = 3;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
const QUIET_LOG_MS = 10 * 60_000;                      // at the 60 s ceiling, one "still failing" line per 10 min
const EMPTY_POLL_MS = 500;                             // an empty answer faster than this is not a long poll
const CHUNK_MAX = 3800;
const MAX_CHUNKS = 12;                                 // ≈ 45k chars; the rest is on the desk
const TYPING_EVERY_MS = 5000;
const TYPING_CAP_MS = 30 * 60_000;
const NOACK_LINE_MS = 10_000;
const REPEAT_WINDOW_MS = 60_000;
const VERDICT_WAIT_MS = 180_000;                       // the web desk's CK_WAIT.verdict
const HOLD_BLOCK_MS = 60_000;                          // a held send keeps the queue back this long, then lets go
const REQUEUE_RETRY_MS = 5000;
const STALE_MS = 30 * 60_000;
// Telegram: "If there are no new updates for at least a week, then identifier
// of the next update will be chosen randomly instead of sequentially" — it can
// be LOWER than a kept offset, and a poll with that offset would confirm (drop)
// it unseen. After 6 quiet days the lane polls without the old offset; every
// update it ever received was confirmed by its next poll, and Telegram keeps
// updates 24 h, so nothing old can come back twice.
const OFFSET_QUIET_MS = 6 * 24 * 3600_000;
const QUEUE_MAX = 20;
const OPEN_MAX = 20;
const FOREIGN_LOG_MAX = 100;

// Telegram settings (2026-10-23): telegram-settings.js, read live on every decision.
const PAUSED_LINE = 'Telegram is paused for CARL. Turn it back on in his sidebar on the Mothership (Telegram).';
const ATTACH_OFF_LINE = 'Photos, files and voice notes are switched off for Telegram in CARL\'s settings on the Mothership.';
const HUB_URL = 'https://mothership-hub.example.com';
const DIVIDER = '──────────';
const START_LINE = 'CARL here.';
const QUEUED_LINE = 'queued behind the current reply';
const NOACK_LINE = "CARL didn't acknowledge; the desk shows the same";
// Kept for what truly cannot be passed on (stickers, locations, polls, contacts…).
const TEXT_ONLY_LINE = 'Only text, photos, files, voice notes, audio and video reach CARL from here.';
// Attachments (2026-10-22): photos, documents, voice, audio, video, video notes
// and animations are downloaded (getFile) into the app's own uploads folder,
// with the app's naming and size rules (lib/uploads.js), and reach CARL in the
// app upload's exact shape: the "[Attached files — …]" block, then the caption.
// An album (media_group_id) is ONE message: its parts arrive as separate
// updates, so the first part waits ALBUM_WAIT_MS after the last one seen.
const ALBUM_WAIT_MS = 2000;
const TG_DOWNLOAD_MAX = 20 * 1024 * 1024;              // the cloud Bot API's getFile limit
const DOWNLOAD_TIMEOUT_MS = 120_000;
const FILES_MAX = 10;                                  // Telegram's own album cap
const KIND_EXT = Object.freeze({ photo: '.jpg', voice: '.oga', video: '.mp4', video_note: '.mp4', animation: '.mp4', audio: '.mp3', document: '' });
const KIND_WORDS = Object.freeze({ photo: 'photo', voice: 'voice note', video: 'video', video_note: 'video note', animation: 'animation', audio: 'audio file', document: 'file' });
const SC_REFUSAL = /has not passed the self-check/;
const SC_RUNNING = /self-check turn is already running/;
// Slice 9.0: a helm change (brain.js) — the frames' reason, and the busy a say gets meanwhile.
const HELM_SWITCH = 'helm-switch';
const SWITCH_BUSY = /\(helm-switch\)/;
const HOME_HELM = 'claude';
const HELM_WORDS = Object.freeze({ codex: 'Codex', grok: 'Grok', antigravity: 'Antigravity', opencode: 'opencode' });
const NEEDS_START = new Set(['off', 'dead', 'stopped-by-selfcheck']);
const START_RE = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/;
const NEW_RE = /^\/new(?:@[A-Za-z0-9_]+)?\s*$/i;
// The reply's own read-aloud block: the web desk's two patterns (carl-desk.js
// splitReply) — "In plain English:" then a fence; the legacy in-block form too.
const PE_LABEL = /(?:^|\n)[ \t]*(?:\*\*)?in plain english:?(?:\*\*)?[ \t]*\n+```[^\n]*\n([\s\S]*?)(?:```|$)/i;
const PE_LEGACY = /```[^\n]*\n?\s*PLAIN ENGLISH:\s*([\s\S]*?)(?:```|$)/;

// One poller per bot in this process: sha256(token) -> the lane that holds it.
const POLLERS = new Map();

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const quote = (s, max = 60) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** One NAME's value from env-file text (KEY=value; `export`, quotes and CRLF tolerated). Pure. */
function readEnvVar(text, name) {
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || m[1] !== name) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
    return v || null;
  }
  return null;
}

/**
 * The lane's two secrets by NAME: process.env first, then .env.master.
 * -> {ok:true, token, chatId} | {ok:false, reason}. A reason names variables,
 * never a value.
 */
function readCreds({ env = process.env, envMasterPath = null, readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  let token = env && env[ENV_TOKEN] ? String(env[ENV_TOKEN]).trim() : null;
  let chatId = env && env[ENV_CHAT] ? String(env[ENV_CHAT]).trim() : null;
  let fileWhy = null;
  if (!token || !chatId) {
    const file = envMasterPath || require('../paths').envMasterPath;
    let text = null;
    try { text = readFile(file); } catch (e) { fileWhy = `.env.master unreadable (${e && e.code ? e.code : 'error'})`; }
    if (text != null) {
      token = token || readEnvVar(text, ENV_TOKEN);
      chatId = chatId || readEnvVar(text, ENV_CHAT);
    }
  }
  const missing = [!token && ENV_TOKEN, !chatId && ENV_CHAT].filter(Boolean);
  if (missing.length) return { ok: false, reason: `${missing.join(' and ')} not found (env, then .env.master${fileWhy ? `: ${fileWhy}` : ''})` };
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) return { ok: false, reason: `${ENV_TOKEN} is not shaped like a bot token` };
  if (!/^-?\d+$/.test(chatId)) return { ok: false, reason: `${ENV_CHAT} is not a numeric chat id` };
  return { ok: true, token, chatId };
}

/** A scrubber that takes the token (and anything shaped like a bot token) out of a string. Pure. */
function makeScrub(token) {
  const t = String(token || '');
  const secret = t.includes(':') ? t.slice(t.indexOf(':') + 1) : '';
  return (s) => {
    let out = String(s == null ? '' : s);
    if (t) out = out.split(t).join('<token>');
    if (secret.length >= 16) out = out.split(secret).join('<token>');
    return out.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>').replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '<token>');
  };
}

/**
 * The passable attachment of one Telegram message -> {files:[{fileId, uniqueId,
 * kind, name, size}], caption, group} | null (nothing passable: a sticker, a
 * location, a poll…). A photo is its LARGEST size. Pure.
 */
function mediaOf(m) {
  if (!m || typeof m !== 'object') return null;
  let f = null;
  if (Array.isArray(m.photo) && m.photo.length) {
    const area = (p) => (p.width || 0) * (p.height || 0);
    const best = m.photo.filter((p) => p && p.file_id)
      .sort((a, b) => area(b) - area(a) || (b.file_size || 0) - (a.file_size || 0))[0];
    if (best) f = { kind: 'photo', src: best };
  }
  if (!f) {
    for (const kind of ['document', 'voice', 'audio', 'video', 'video_note', 'animation']) {
      if (m[kind] && typeof m[kind] === 'object' && m[kind].file_id) { f = { kind, src: m[kind] }; break; }
    }
  }
  if (!f) return null;
  const name = typeof f.src.file_name === 'string' && f.src.file_name.trim() && f.kind !== 'voice' ? f.src.file_name.trim() : null;
  return {
    files: [{ fileId: String(f.src.file_id), uniqueId: String(f.src.file_unique_id || f.src.file_id), kind: f.kind, name, size: Number(f.src.file_size) || null }],
    caption: typeof m.caption === 'string' ? m.caption : '',
    group: m.media_group_id != null ? String(m.media_group_id) : null,
  };
}

/** How a file is named to Lenny in a failure line. Pure. */
function fileLabel(file, i, n) {
  if (file.name) return `“${quote(file.name, 60)}”`;
  const w = KIND_WORDS[file.kind] || 'file';
  return n > 1 ? `${w} ${i + 1} of ${n}` : `the ${w}`;
}

/** A reply -> {plain, body}: the read-aloud block (label + fence stripped) and the rest. Pure. */
function splitReply(text) {
  const t = String(text == null ? '' : text);
  const m = PE_LABEL.exec(t) || PE_LEGACY.exec(t);
  if (!m) return { plain: '', body: t.trim() };
  return { plain: m[1].trim(), body: (t.slice(0, m.index) + t.slice(m.index + m[0].length)).trim() };
}

// Where to cut s to keep at most `max` UTF-16 units, never between a surrogate pair.
function safeCut(s, max) {
  if (s.length <= max) return s.length;
  const c = s.charCodeAt(max);
  return c >= 0xDC00 && c <= 0xDFFF ? max - 1 : max;
}

// A line longer than a chunk: hard cuts, at a space when one sits in the last 40 %.
function splitHard(line, max) {
  const out = [];
  let rest = line;
  while (rest.length > max) {
    let cut = safeCut(rest, max);
    const sp = rest.lastIndexOf(' ', cut);
    if (sp > max * 0.6) cut = sp;
    out.push(rest.slice(0, cut).replace(/\s+$/, ''));
    rest = rest.slice(cut).replace(/^ +/, '');
  }
  if (rest) out.push(rest);
  return out.filter((p) => p.trim());
}

/**
 * Text -> chunks of at most `max` chars, cut on paragraph (blank-line)
 * boundaries; a paragraph longer than a chunk is cut by lines, a line longer
 * than a chunk at a word. Never an empty chunk. Pure.
 */
function chunkText(text, max = CHUNK_MAX) {
  const out = [];
  let cur = '';
  const flush = () => { if (cur.trim()) out.push(cur.replace(/\s+$/, '')); cur = ''; };
  const add = (piece, sep) => {
    if (!cur) { cur = piece; return; }
    if (cur.length + sep.length + piece.length <= max) { cur += sep + piece; return; }
    flush();
    cur = piece;
  };
  for (const para of String(text == null ? '' : text).replace(/\r\n/g, '\n').split(/\n[ \t]*\n+/)) {
    if (!para.trim()) continue;
    if (para.length <= max) { add(para.replace(/^\n+|\s+$/g, ''), '\n\n'); continue; }
    flush();
    for (const line of para.split('\n')) for (const p of (line.length <= max ? [line] : splitHard(line, max))) add(p, '\n');
    flush();
  }
  flush();
  return out.filter((c) => c.trim());
}

/** The stamp from the done frame's footer fields, or '' when it carries neither. Pure. */
function stampOf(f) {
  const ms = f && f.turnMs != null ? Number(f.turnMs) : NaN;
  const cost = f && f.costUsdTurn != null ? Number(f.costUsdTurn) : NaN;
  if (!Number.isFinite(ms) && !Number.isFinite(cost)) return '';
  const bits = [];
  if (Number.isFinite(ms)) bits.push(`answered in ${ms < 10_000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`);
  // 9.0: a reply from any helm but CARL's home (Claude) names its brain — never hidden.
  const h = f && typeof f.helm === 'string' ? f.helm : null;
  if (h && h !== HOME_HELM) bits.push(`${f.model ? `${String(f.model).slice(0, 60)} via ` : ''}${HELM_WORDS[h] || h.slice(0, 40)}`);
  bits.push(Number.isFinite(cost) ? `$${cost.toFixed(2)} API-equivalent · subscription, not billed` : 'subscription, not billed');
  return bits.join(' · ');
}

/**
 * The done frame -> the Telegram messages, in order: the plain-English block
 * first (alone), then the rest in ≤ max-char chunks, then the stamp (riding on
 * the last chunk when it still fits under max, else alone). Pure.
 */
function replyMessages(f, { max = CHUNK_MAX, maxChunks = MAX_CHUNKS, style = 'both', stamp: withStamp = true, fullLine = null } = {}) {
  const { plain, body } = splitReply(f && typeof f.text === 'string' ? f.text : '');
  const out = [];
  const stampText = withStamp ? stampOf(f) : '';
  // 'summary': the plain-English block alone + where the rest is (no block → the whole reply, as 'both').
  if (style === 'summary' && plain) {
    const tail = [body ? (fullLine || 'The full answer is on the Mothership.') : '', stampText].filter(Boolean).join('\n\n');
    const parts = chunkText(plain, max);
    parts.forEach((text, i) => out.push({ kind: 'plain-english', text }));
    const last = out[out.length - 1];
    if (tail) {
      if (last.text.length + 2 + tail.length <= max) last.text = `${last.text}\n\n${tail}`;
      else out.push({ kind: 'stamp', text: tail });
    }
    return out;
  }
  // 'one': the block, a divider, the rest — one text, still cut at ~max.
  const joined = style === 'one' && plain && body;
  if (!joined) for (const text of chunkText(plain, max)) out.push({ kind: 'plain-english', text });
  let chunks = chunkText(joined ? `${plain}\n\n${DIVIDER}\n\n${body}` : body, max);
  const tail = [];
  if (chunks.length > maxChunks) {
    const more = chunks.slice(maxChunks).reduce((n, c) => n + c.length, 0);
    chunks = chunks.slice(0, maxChunks);
    tail.push(`[… ${more} more characters: the desk has the whole reply]`);
  }
  if (!plain && !chunks.length) chunks = ['(CARL answered with no text; the desk shows the turn.)'];
  for (const text of chunks) out.push({ kind: 'chunk', text });
  const stamp = stampText;
  if (stamp) tail.push(stamp);
  for (const t of tail) {
    const last = out[out.length - 1];
    if (last && last.kind !== 'plain-english' && last.text.length + 2 + t.length <= max) last.text = `${last.text}\n\n${t}`;
    else out.push({ kind: t === stamp ? 'stamp' : 'chunk', text: t });
  }
  return out;
}

const escHtml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Inline: `code` and **bold** only; everything else escaped.
function inlineHtml(t) {
  return String(t).split(/(`[^`\n]+`)/).map((seg, i) => {
    if (i % 2 === 1) return `<code>${escHtml(seg.slice(1, -1))}</code>`;
    return escHtml(seg).replace(/\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*/g, '<b>$1</b>');
  }).join('');
}
/**
 * His markdown -> Telegram HTML (parse_mode 'HTML'): fences become
 * <pre><code>, `code` <code>, **bold** <b>; every other character is escaped,
 * so nothing else can be read as a tag. An unclosed fence runs to the end. Pure.
 */
function toTelegramHtml(text) {
  const src = String(text == null ? '' : text);
  const re = /```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    out += inlineHtml(src.slice(last, m.index));
    const lang = /^[A-Za-z0-9_+-]{1,30}$/.test(m[1].trim()) ? m[1].trim() : '';
    const code = m[2].replace(/\n$/, '');
    out += `<pre><code${lang ? ` class="language-${lang}"` : ''}>${escHtml(code)}</code></pre>`;
    last = m.index + m[0].length;
  }
  return out + inlineHtml(src.slice(last));
}
/** Chunks cut inside a fence: close it at the cut and reopen it in the next chunk (formatting only). Pure. */
function balanceFences(msgs) {
  let open = null;
  return msgs.map((m) => {
    let text = open != null ? `\`\`\`${open}\n${m.text}` : m.text;
    const fences = text.match(/```[^\n`]*/g) || [];
    if (fences.length % 2 === 1) { open = fences[fences.length - 1].slice(3); text = `${text}\n\`\`\``; } else open = null;
    return { ...m, text };
  });
}

/** One self-check failure in a plain sentence — the web desk's words (carl-desk.js failWords). Pure. */
function failWords(x) {
  const n = x && x.name ? String(x.name) : '';
  switch (x && x.check) {
    case 'denied': return `He still had ${n}, which his check expects to be blocked.`;
    case 'denied-attempt': return `He was able to run ${n}, which his check expects to be blocked.`;
    case 'builder': return `He was missing ${n}, which he needs to work.`;
    case 'apiKeySource': return 'He could have used a paid key instead of your subscription.';
    case 'permissionMode': return 'He wasn’t in the mode the bridge starts him in.';
    case 'mcp': return 'His door to the board wasn’t connected.';
    case 'complete': return 'His check reply didn’t finish.';
    case 'result': return 'His check turn didn’t end cleanly.';
    case 'init': return 'His check never saw his list of tools.';
    default: return `His check on ${n || String((x && x.check) || '?')} failed.`;
  }
}

/** Atomic write: tmp + rename (the brain's own pattern). */
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function createTelegramLane(opts = {}) {
  const deps = {
    fetch: (...a) => fetch(...a),
    now: () => Date.now(),
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; },
    clearTimeout: (t) => clearTimeout(t),
    log: (l) => console.log(l),
    brain: null,
    token: null,
    chatId: null,
    statePath: null,
    dataDir: null,
    oplog: null,
    machine: null,
    apiBase: API_BASE,
    newId: () => crypto.randomUUID(),
    writeFile: writeFileAtomic,
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    onCallback: null,     // SuperCARL: async ({action, noticeId}) -> {ok, reason}
    // One chat everywhere (bridge 1.9.90, Lenny 2026-10-20: "shared chat everywhere - same for
    // supercarl"): an exchange typed on the Mothership is copied into this chat SILENTLY when it
    // ends (your line, then his reply), so Telegram reads as the same conversation. false = off.
    mirrorDesk: true,
    // saidId -> {text, client} of Lenny's desk line, read from desk.jsonl (injectable for tests).
    deskLine: null,
    // Attachments: the app's uploads folder (bridge passes data/uploads), and the file writer.
    uploadsDir: null,
    // CARL's Telegram settings (telegram-settings.js store: {get, set}); default = the file beside the state.
    settings: null,
    hubUrl: HUB_URL,
    writeUpload: (p, buf) => fs.writeFileSync(p, buf, { flag: 'wx' }),
    ...opts,
  };
  const chatId = deps.chatId == null ? '' : String(deps.chatId).trim();
  const statePath = deps.statePath || path.join(deps.dataDir || path.join(__dirname, '..', '..', 'data', 'operator'), 'telegram-state.json');
  const scrub = makeScrub(deps.token);
  const settingsStore = deps.settings || tgSettings.createTelegramSettings({ file: path.join(path.dirname(statePath), 'telegram-settings.json') });
  // Read on every decision, so a flip in the sidebar takes effect on the next message.
  const cfg = () => { try { return tgSettings.normalise(settingsStore.get()); } catch { return { ...tgSettings.DEFAULTS }; } };
  const msgOpts = () => {
    const c = cfg();
    return { style: c.replyStyle, stamp: c.stamp, fullLine: `The full answer is on the Mothership: ${String(deps.hubUrl || HUB_URL).replace(/\/+$/, '')}/#/talk` };
  };
  const shaped = (msgs) => (cfg().formatting ? balanceFences(msgs) : msgs);
  let pausedDrops = 0;
  const say = (line) => { try { deps.log(scrub(line)); } catch { /* a log line never breaks the lane */ } };
  const me = Object.freeze({ lane: 'telegram' });   // this lane's identity in POLLERS

  let state = null;
  let running = false;
  let fatal = null;
  let gen = 0;
  let pollCtl = null;
  let pollerKey = null;
  let unsubscribe = null;
  let failures = 0;
  let backoffMs = 0;
  let lastQuietLog = 0;
  let relaxedSaid = false;
  let pumping = false;
  let pumpAgain = false;
  let checking = false;
  let queuedTold = false;
  let typingTimer = null;
  let typingFails = 0;
  let requeueTimer = null;
  let albumTimer = null;
  let deathTimer = null;
  let endedByExit = [];
  let outSeq = 0;
  let draining = false;
  const outq = [];
  const open = new Map();          // saidId -> the exchange this lane started {saidId, updateId, sentAt, phase, …}
  const sleepers = new Set();
  const verdictWaiters = new Set();
  const foreignSeen = new Set();

  /* ------------------------------------------------------------- state --- */

  const blank = () => ({ offset: null, offsetAt: null, primed: false, last: null, queue: [], inflight: [] });
  function normalise(j) {
    const s = blank();
    if (!j || typeof j !== 'object') return s;
    if (Number.isSafeInteger(j.offset)) s.offset = j.offset;
    // When the offset last moved; an offset with no time is taken as fresh (never relaxed early).
    if (s.offset != null) s.offsetAt = Number.isFinite(Number(j.offsetAt)) && Number(j.offsetAt) > 0 ? Number(j.offsetAt) : deps.now();
    s.primed = j.primed === true || s.offset != null;
    if (j.last && typeof j.last.hash === 'string' && Number.isFinite(Number(j.last.at))) s.last = { hash: j.last.hash, at: Number(j.last.at) };
    if (Array.isArray(j.queue)) {
      s.queue = j.queue.filter((q) => q && Number.isSafeInteger(q.updateId) && typeof q.text === 'string')
        .map((q) => withMedia({ updateId: q.updateId, clientMsgId: `tg-${q.updateId}`, text: q.text, at: Number(q.at) || null, date: Number(q.date) || null, taking: q.taking === true }, q));
    }
    if (Array.isArray(j.inflight)) {
      s.inflight = j.inflight.filter((x) => x && typeof x.saidId === 'string')
        .map((x) => ({ updateId: Number.isSafeInteger(x.updateId) ? x.updateId : null, saidId: x.saidId, sentAt: Number(x.sentAt) || null, preview: typeof x.preview === 'string' ? x.preview : '' }));
    }
    return s;
  }
  // An item's attachment fields, persisted with the queue (files to fetch, paths fetched, the album).
  function withMedia(item, q) {
    if (Array.isArray(q.files) && q.files.length) {
      item.files = q.files.filter((f) => f && typeof f.fileId === 'string').slice(0, FILES_MAX)
        .map((f) => ({ fileId: f.fileId, uniqueId: String(f.uniqueId || f.fileId), kind: String(f.kind || 'document'), name: typeof f.name === 'string' ? f.name : null, size: Number(f.size) || null }));
      item.group = typeof q.group === 'string' ? q.group : null;
      item.groupUntil = Number(q.groupUntil) || null;
      if (Array.isArray(q.paths)) item.paths = q.paths.filter((x) => typeof x === 'string');
      if (Array.isArray(q.failed)) item.failed = q.failed.filter((x) => typeof x === 'string');
    }
    return item;
  }
  const mediaFields = (q) => (q.files ? { files: q.files, group: q.group || null, groupUntil: q.groupUntil || null, paths: q.paths || undefined, failed: q.failed || undefined } : {});
  function load() {
    let raw;
    try { raw = deps.readFile(statePath); } catch (e) {
      if (!e || e.code !== 'ENOENT') say(`[telegram] state file unreadable (${(e && e.code) || 'error'}): starting clean — earlier updates are skipped, never re-processed`);
      return blank();
    }
    try { return normalise(JSON.parse(raw)); } catch {
      say('[telegram] state file unparseable: starting clean — earlier updates are skipped, never re-processed');
      return blank();
    }
  }
  // The whole state in one atomic write. Never the token, never the chat id.
  function save() {
    if (!state) return false;
    const body = {
      v: 1,
      offset: state.offset,
      offsetAt: state.offsetAt,
      primed: state.primed,
      last: state.last,
      queue: state.queue.map((q) => ({ updateId: q.updateId, clientMsgId: q.clientMsgId, text: q.text, at: q.at, date: q.date, taking: !!q.taking, ...mediaFields(q) })),
      inflight: state.inflight.map((x) => ({ updateId: x.updateId, saidId: x.saidId, sentAt: x.sentAt, preview: x.preview })),
      savedAt: new Date(deps.now()).toISOString(),
    };
    try { deps.writeFile(statePath, `${JSON.stringify(body, null, 2)}\n`); return true; } catch (e) {
      say(`[telegram] state not written: ${(e && (e.code || e.message)) || 'error'}`);
      return false;
    }
  }

  /* ------------------------------------------------------------ records --- */

  let oplog = deps.oplog;
  function log2() {
    if (oplog) return oplog;
    try { oplog = require('./oplog').createOplog({ dataDir: deps.dataDir || path.dirname(statePath), now: deps.now }); } catch (e) {
      say(`[telegram] action log OFF: ${e.message}`);
      oplog = { record: () => null };
    }
    return oplog;
  }
  // Every inbound message from Lenny: ONE row, verb op.say, the text masked and capped by oplog's own safeArgs.
  function rowIn(item, result) {
    try {
      log2().record({
        verb: 'op.say', caller: CLIENT, helm: CLIENT, machineId: deps.machine || null, nonce: item.clientMsgId || `tg-${item.updateId}`,
        args: { updateId: item.updateId, text: item.text, chars: typeof item.text === 'string' ? item.text.length : 0, ...(item.files ? { files: item.files.length } : {}) },
      }, result);
    } catch (e) { say(`[telegram] inbound row not written: ${e.message}`); }
  }
  // Every sendMessage: ONE row with the message id and the byte count — never the text.
  function rowOut(m, bytes, tries, result) {
    try {
      log2().record({
        verb: 'telegram.send', caller: CLIENT, helm: CLIENT, machineId: deps.machine || null, nonce: `tg-out-${deps.now()}-${++outSeq}`,
        args: { method: 'sendMessage', kind: m.kind, bytes, part: m.part, of: m.of, saidId: m.saidId || null, tries },
      }, result);
    } catch (e) { say(`[telegram] outbound row not written: ${e.message}`); }
  }

  /* ---------------------------------------------------------------- api --- */

  // One Bot API call. Never throws; never puts the token anywhere but the URL.
  async function api(method, body, { timeoutMs = SEND_TIMEOUT_MS, signal = null } = {}) {
    const ctl = new AbortController();
    const onAbort = () => { try { ctl.abort(); } catch { /* already aborted */ } };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const timer = deps.setTimeout(onAbort, timeoutMs);
    try {
      const res = await deps.fetch(`${deps.apiBase}/bot${deps.token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal,
      });
      let j = null;
      try { j = await res.json(); } catch { j = null; }
      const status = Number(res && res.status) || 0;
      const ok = !!(j && j.ok === true);
      return {
        ok, status, result: j ? j.result : undefined,
        description: ok ? null : scrub(j && j.description ? String(j.description) : `HTTP ${status || '?'}`).slice(0, 300),
        retryAfter: j && j.parameters && Number(j.parameters.retry_after) > 0 ? Number(j.parameters.retry_after) : null,
      };
    } catch (e) {
      const stopped = !!(signal && signal.aborted);
      const why = ctl.signal.aborted
        ? (stopped ? 'stopped' : `no answer in ${Math.round(timeoutMs / 1000)} s`)
        : `${(e && e.name) || 'Error'}: ${(e && e.message) || String(e)}${e && e.cause && e.cause.code ? ` (${e.cause.code})` : ''}`;
      return { ok: false, status: 0, stopped, description: scrub(why).slice(0, 300), retryAfter: null };
    } finally {
      deps.clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* gone */ } }
    }
  }

  // A sleep that stop() cuts short (the poller's backoff).
  function sleep(ms) {
    return new Promise((resolve) => {
      const s = { done: false, t: null };
      s.wake = () => { if (s.done) return; s.done = true; deps.clearTimeout(s.t); sleepers.delete(s); resolve(); };
      sleepers.add(s);
      s.t = deps.setTimeout(s.wake, ms);
    });
  }
  const pause = (ms) => new Promise((resolve) => { deps.setTimeout(resolve, ms); });   // the sender's: stop() lets sends finish

  /* ------------------------------------------------------------- inbound --- */

  function nextBackoff() {
    backoffMs = backoffMs ? Math.min(BACKOFF_MAX_MS, backoffMs * 2) : BACKOFF_MIN_MS;
    return backoffMs;
  }
  function recovered() {
    if (failures > 0) say(`[telegram] getUpdates back after ${plural(failures, 'failed try', 'failed tries')}`);
    failures = 0;
    backoffMs = 0;
    lastQuietLog = 0;
  }
  async function onPollError(r) {
    if (!running) return false;
    if (r.status === 401 || r.status === 404) {
      fatal = `the bot token was refused (HTTP ${r.status})`;
      say(`[telegram] ${fatal}: ${r.description} — lane stopped; fix ${ENV_TOKEN} in .env.master and restart the bridge`);
      stop({ why: 'token refused' });
      return false;
    }
    failures++;
    const wait = r.retryAfter ? Math.min(r.retryAfter * 1000, 10 * 60_000) : nextBackoff();
    const conflict = r.status === 409 ? ' — another getUpdates consumer (a second poller, or a webhook) holds this bot' : '';
    const t = deps.now();
    if (r.retryAfter || wait < BACKOFF_MAX_MS || failures === 1 || !lastQuietLog) {
      say(`[telegram] getUpdates failed (${r.status ? `HTTP ${r.status}: ` : ''}${r.description})${conflict}; retrying in ${Math.round(wait / 1000)} s`);
      if (wait >= BACKOFF_MAX_MS) lastQuietLog = t;
    } else if (t - lastQuietLog >= QUIET_LOG_MS) {
      lastQuietLog = t;
      say(`[telegram] getUpdates still failing after ${plural(failures, 'try', 'tries')} (${r.description})${conflict}; retrying every ${Math.round(BACKOFF_MAX_MS / 1000)} s`);
    }
    await sleep(wait);
    return false;
  }

  /**
   * One getUpdates round. The first run ever asks for offset -1 (Telegram
   * forgets every earlier update) and acts on none of them. Exposed for tests;
   * the loop below is its only caller in the bridge.
   */
  async function pollOnce() {
    if (!running) return false;
    const signal = pollCtl ? pollCtl.signal : null;
    if (!state.primed) {
      const r = await api('getUpdates', { offset: -1, timeout: 0, allowed_updates: ALLOWED_UPDATES }, { timeoutMs: SEND_TIMEOUT_MS, signal });
      if (!running) return false;
      if (!r.ok) return onPollError(r);
      recovered();
      const top = (Array.isArray(r.result) ? r.result : []).reduce((m, u) => (u && Number.isSafeInteger(u.update_id) && u.update_id > m ? u.update_id : m), -1);
      state.primed = true;
      if (top >= 0) { state.offset = Math.max(state.offset == null ? 0 : state.offset, top + 1); state.offsetAt = deps.now(); }
      save();
      say(`[telegram] first run: earlier updates skipped, never acted on${top >= 0 ? ` (polling from update ${top + 1})` : ' (none were waiting)'}`);
      return true;
    }
    const body = { timeout: POLL_TIMEOUT_S, allowed_updates: ALLOWED_UPDATES };
    // After 6 quiet days Telegram may restart update ids below the kept offset: poll without it.
    const relaxed = state.offset != null && state.offsetAt != null && deps.now() - state.offsetAt > OFFSET_QUIET_MS;
    if (relaxed && !relaxedSaid) {
      relaxedSaid = true;
      say(`[telegram] no update for ${Math.floor((deps.now() - state.offsetAt) / 86_400_000)} days: polling without the old offset (Telegram may restart update ids after a quiet week)`);
    }
    if (state.offset != null && !relaxed) body.offset = state.offset;
    const t0 = deps.now();
    const r = await api('getUpdates', body, { timeoutMs: POLL_ABORT_MS, signal });
    if (!running) return false;
    if (!r.ok) return onPollError(r);
    recovered();
    const list = (Array.isArray(r.result) ? r.result : []).filter((u) => u && Number.isSafeInteger(u.update_id)).sort((a, b) => a.update_id - b.update_id);
    let took = 0;
    for (const u of list) { if (ingest(u, { relaxed })) took++; }
    if (relaxed && list.length) relaxedSaid = false;
    if (took) kick();
    // A long poll that came back empty at once is not a long poll: never spin.
    if (!list.length && deps.now() - t0 < EMPTY_POLL_MS) await sleep(BACKOFF_MIN_MS);
    return true;
  }

  async function loop(myGen) {
    while (running && gen === myGen) {
      try { await pollOnce(); } catch (e) {
        say(`[telegram] poll threw: ${e && e.message}`);
        await sleep(nextBackoff());
      }
    }
  }

  function foreign(id) {
    const k = String(id);
    if (foreignSeen.has(k)) return;
    if (foreignSeen.size >= FOREIGN_LOG_MAX) return;
    foreignSeen.add(k);
    say(`[telegram] ignored a message from chat ${k.replace(/[^0-9-]/g, '').slice(0, 24)} (not Lenny's chat): never answered${foreignSeen.size === FOREIGN_LOG_MAX ? ` — ${FOREIGN_LOG_MAX} chats ignored, no more are logged` : ''}`);
  }

  /**
   * One update. The offset moves past it in the SAME write that queues it
   * (never twice). Lenny's chat only. -> true when it was his message.
   */
  function ingest(u, { relaxed = false } = {}) {
    const id = u && Number.isSafeInteger(u.update_id) ? u.update_id : null;
    if (id == null) return false;
    if (!relaxed && state.offset != null && id < state.offset) return false;   // already past it
    state.offset = id + 1;
    state.offsetAt = deps.now();
    if (u.callback_query) { save(); onCallbackQuery(u.callback_query); return false; }
    const m = u.message;
    if (!m || typeof m !== 'object' || !m.chat) { save(); return false; }   // not a message: nothing to do
    if (String(m.chat.id) !== chatId) { foreign(m.chat.id); save(); return false; }
    const at = deps.now();
    const text = typeof m.text === 'string' ? m.text : null;
    const item = { updateId: id, clientMsgId: `tg-${id}`, text: text == null ? '' : text, at, date: Number.isFinite(Number(m.date)) ? Number(m.date) : null, taking: false };
    if (!cfg().enabled) {   // paused in his sidebar: one short line, nothing goes to CARL
      save();
      reply(PAUSED_LINE, 'paused');
      rowIn(item, { ok: false, status: 'refused', reason: 'Telegram is paused in CARL\'s settings', disposition: 'paused' });
      return true;
    }
    if (text == null) {
      const media = mediaOf(m);
      if (!media) {
        save();
        reply(TEXT_ONLY_LINE, 'line');
        rowIn(item, { ok: false, status: 'refused', reason: 'not a message CARL can be given (no text, no photo, file, voice, audio or video)', disposition: 'not-text' });
        return true;
      }
      if (!cfg().attachments) {
        save();
        reply(ATTACH_OFF_LINE, 'line');
        rowIn(item, { ok: false, status: 'refused', reason: 'attachments are switched off in CARL\'s Telegram settings', disposition: 'attachments-off' });
        return true;
      }
      return ingestMedia(item, media);
    }
    const trimmed = text.trim();
    if (START_RE.test(trimmed)) {
      save();
      reply(START_LINE, 'start');
      rowIn(item, { ok: true, status: 'done', reason: null, disposition: 'start' });
      return true;
    }
    // 1.9.91: /new = a fresh conversation (the desk's /new), answered in one line, never a turn of his.
    if (NEW_RE.test(trimmed)) {
      save();
      rowIn(item, { ok: true, status: 'done', reason: null, disposition: 'new' });
      if (!deps.brain || typeof deps.brain.renew !== 'function') { reply('This bridge cannot start a fresh conversation yet (needs 1.9.91).', 'line'); return true; }
      reply('Starting a fresh conversation for Carl. Your notes and rules stay.', 'line');
      Promise.resolve(deps.brain.renew({ reason: 'new', caller: CLIENT }))
        .then((r) => reply(r && r.ok ? 'Fresh conversation. He has checked himself and is ready.' : `The fresh conversation did not finish: ${quote((r && r.reason) || 'no reason given', 200)}`, 'line'))
        .catch((e) => reply(`The fresh conversation did not finish: ${quote(e && e.message, 200)}`, 'line'));
      return true;
    }
    if (!trimmed) { save(); return false; }
    const ageMs = item.date != null ? at - item.date * 1000 : 0;
    if (ageMs > STALE_MS) {
      save();
      reply(`That message (“${quote(trimmed)}”) is ${Math.round(ageMs / 60_000)} min old: it waited while the bridge was down, so it was not sent to CARL. Send it again if you still need it.`, 'line');
      rowIn(item, { ok: false, status: 'refused', reason: `stale: ${Math.round(ageMs / 60_000)} min old`, disposition: 'stale' });
      return true;
    }
    const hash = sha256(trimmed);
    const repeat = !!(state.last && state.last.hash === hash && at - state.last.at <= REPEAT_WINDOW_MS);
    state.last = { hash, at };
    if (repeat) {
      save();
      rowIn(item, { ok: false, status: 'refused', reason: 'identical to the previous Telegram message within 60 s: not sent twice', disposition: 'repeat' });
      return true;
    }
    if (state.queue.length >= QUEUE_MAX) {
      save();
      reply(`${QUEUE_MAX} messages are already waiting for CARL; this one was not queued.`, 'line');
      rowIn(item, { ok: false, status: 'refused', reason: `the queue is full (${QUEUE_MAX})`, disposition: 'queue-full' });
      return true;
    }
    const ahead = state.queue.length > 0 || pumping || liveExchange() || carlBusy();
    state.queue.push(item);
    save();
    if (ahead && !queuedTold) { queuedTold = true; reply(QUEUED_LINE, 'queued'); }
    return true;
  }

  // A photo / file / voice / audio / video message. An album's later parts join
  // the first part's queue item (one message, several files) while it waits.
  function ingestMedia(item, media) {
    const ageMs = item.date != null ? item.at - item.date * 1000 : 0;
    const kindWord = KIND_WORDS[media.files[0].kind] || 'file';
    if (ageMs > STALE_MS) {
      save();
      reply(`That ${kindWord}${media.caption.trim() ? ` (“${quote(media.caption)}”)` : ''} is ${Math.round(ageMs / 60_000)} min old: it waited while the bridge was down, so it was not sent to CARL. Send it again if you still need it.`, 'line');
      rowIn(item, { ok: false, status: 'refused', reason: `stale: ${Math.round(ageMs / 60_000)} min old`, disposition: 'stale' });
      return true;
    }
    if (media.group) {
      const mate = state.queue.find((q) => q.group === media.group && !q.taking && q.files);
      if (mate) {
        if (mate.files.length < FILES_MAX) mate.files.push(...media.files);
        if (!mate.text.trim() && media.caption.trim()) mate.text = media.caption;
        mate.groupUntil = item.at + ALBUM_WAIT_MS;
        save();
        armAlbum(mate.groupUntil);
        return true;
      }
    }
    item.text = media.caption;
    item.files = media.files;
    item.group = media.group;
    item.groupUntil = media.group ? item.at + ALBUM_WAIT_MS : null;
    const hash = sha256(`media:${media.files.map((f) => f.uniqueId).join(',')}:${media.caption.trim()}`);
    const repeat = !!(state.last && state.last.hash === hash && item.at - state.last.at <= REPEAT_WINDOW_MS);
    state.last = { hash, at: item.at };
    if (repeat) {
      save();
      rowIn(item, { ok: false, status: 'refused', reason: 'identical to the previous Telegram message within 60 s: not sent twice', disposition: 'repeat' });
      return true;
    }
    if (state.queue.length >= QUEUE_MAX) {
      save();
      reply(`${QUEUE_MAX} messages are already waiting for CARL; this one was not queued.`, 'line');
      rowIn(item, { ok: false, status: 'refused', reason: `the queue is full (${QUEUE_MAX})`, disposition: 'queue-full' });
      return true;
    }
    const ahead = state.queue.length > 0 || pumping || liveExchange() || carlBusy();
    state.queue.push(item);
    save();
    if (item.groupUntil) armAlbum(item.groupUntil);
    if (ahead && !queuedTold) { queuedTold = true; reply(QUEUED_LINE, 'queued'); }
    return true;
  }
  // The pump looks again once the waiting album's last part is ALBUM_WAIT_MS old.
  function armAlbum(until) {
    if (albumTimer) deps.clearTimeout(albumTimer);
    albumTimer = deps.setTimeout(() => { albumTimer = null; kick(); }, Math.max(0, until - deps.now()) + 1);
  }

  /* ------------------------------------------------------- attachments --- */

  // One file: getFile → the download → data/uploads under the app's rules. -> {ok, path} | {ok:false, why}.
  async function fetchFile(file, item, i) {
    if (!deps.uploadsDir) return { ok: false, why: 'this bridge has no uploads folder wired to the Telegram lane' };
    if (file.size && file.size > uploadRules.MAX_UPLOAD) return { ok: false, why: 'over the 200 MB cap' };
    if (file.size && file.size > TG_DOWNLOAD_MAX) return { ok: false, why: "too big for a bot to download (Telegram's limit is 20 MB)" };
    const g = await api('getFile', { file_id: file.fileId });
    if (!g.ok || !g.result || typeof g.result.file_path !== 'string') {
      const d = String(g.description || 'no file path');
      return { ok: false, why: /too big/i.test(d) ? "too big for a bot to download (Telegram's limit is 20 MB)" : `Telegram would not hand it over (${quote(d, 120)})` };
    }
    const ctl = new AbortController();
    const timer = deps.setTimeout(() => { try { ctl.abort(); } catch { /* gone */ } }, DOWNLOAD_TIMEOUT_MS);
    let buf;
    try {
      const res = await deps.fetch(`${deps.apiBase}/file/bot${deps.token}/${g.result.file_path}`, { method: 'GET', signal: ctl.signal });
      if (!res || !res.ok) return { ok: false, why: `the download answered HTTP ${(res && res.status) || '?'}` };
      buf = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      return { ok: false, why: ctl.signal.aborted ? `no download in ${Math.round(DOWNLOAD_TIMEOUT_MS / 1000)} s` : scrub(`the download failed (${(e && e.message) || 'error'})`).slice(0, 200) };
    } finally { deps.clearTimeout(timer); }
    if (buf.length > uploadRules.MAX_UPLOAD) return { ok: false, why: 'over the 200 MB cap' };
    const ext = file.kind === 'voice' ? '.oga' : (path.extname(g.result.file_path) || KIND_EXT[file.kind] || '');
    const name = file.name || `telegram-${file.kind.replace('_', '-')}-${item.updateId}${item.files.length > 1 ? `-${i + 1}` : ''}${ext}`;
    try {
      const picked = uploadRules.uploadDest(deps.uploadsDir, name);
      if (!picked.ok) return { ok: false, why: picked.error };
      deps.writeUpload(picked.path, buf);
      return { ok: true, path: picked.path };
    } catch (e) { return { ok: false, why: `it could not be saved (${(e && e.code) || 'error'})` }; }
  }

  // Every file of one queued item, once (the paths are persisted: a requeue never re-downloads).
  async function prepare(item) {
    if (!item.files || item.paths) return;
    const paths = [];
    const failed = [];
    for (let i = 0; i < item.files.length; i++) {
      const r = await fetchFile(item.files[i], item, i);
      if (r.ok) paths.push(r.path);
      else failed.push(`${fileLabel(item.files[i], i, item.files.length)} (${r.why})`);
    }
    item.paths = paths;
    item.failed = failed;
    save();
    if (failed.length) {
      const rest = paths.length ? ' The rest went to him.' : item.text.trim() ? ' Your caption went to him.' : ' Nothing was sent.';
      reply(`Not passed to CARL: ${failed.join('; ')}.${rest}`, 'line');
      say(`[telegram] ${plural(failed.length, 'attachment')} not passed to CARL (update ${item.updateId})`);
    }
  }
  // What CARL is given: the app upload's exact shape (lib/uploads.js attachText).
  const sayText = (item) => (item.files ? uploadRules.attachText(item.paths || [], item.text) : item.text);

  /* ---------------------------------------------------------- to CARL --- */

  function statusSafe() {
    try { const s = deps.brain.status(); return s && typeof s === 'object' ? s : null; } catch { return null; }
  }
  function carlBusy() {
    const s = statusSafe();
    // 9.0: a helm change in progress holds the queue too (nothing is dropped; it goes in on the next idle).
    return !!s && (s.state === 'busy' || s.state === 'launching' || s.busy === true || !!s.switching);
  }
  // An exchange of ours still in flight holds the queue (a held one, for HOLD_BLOCK_MS).
  function liveExchange() {
    const t = deps.now();
    for (const x of open.values()) if (x.phase !== 'hold' || t - (x.heldAt || 0) < HOLD_BLOCK_MS) return true;
    return false;
  }
  const blocked = () => !cfg().enabled || liveExchange() || carlBusy();

  // A brain call, law-2 shaped whatever happens.
  async function callBrain(fn) {
    try {
      const r = await fn();
      return r && typeof r === 'object' && typeof r.ok === 'boolean' ? r : { ok: false, status: 'error', reason: 'CARL gave no answer' };
    } catch (e) { return { ok: false, status: 'error', reason: `brain threw: ${e && e.message ? e.message : String(e)}` }; }
  }

  function kick() {
    if (!running) return;
    Promise.resolve().then(pump).catch((e) => say(`[telegram] queue pump threw: ${e && e.message}`));
  }

  async function pump() {
    if (!running) return;
    if (pumping) { pumpAgain = true; return; }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        while (running && state.queue.length && !blocked()) {
          const item = state.queue[0];
          if (item.groupUntil && deps.now() < item.groupUntil) { armAlbum(item.groupUntil); break; }   // more of the album may come
          item.taking = true;
          save();
          let out;
          try { out = await deliver(item); } catch (e) { out = { ok: false, status: 'error', reason: `the lane threw: ${e.message}`, disposition: 'error' }; }
          if (!running) return;                              // the restart notice will speak for it
          if (out && out.requeue) {                          // CARL is being started by someone else: wait for him
            item.taking = false;
            save();
            if (!requeueTimer) requeueTimer = deps.setTimeout(() => { requeueTimer = null; kick(); }, REQUEUE_RETRY_MS);
            break;
          }
          const i = state.queue.indexOf(item);
          if (i >= 0) state.queue.splice(i, 1);
          if (!state.queue.length) queuedTold = false;
          save();
          rowIn(item, out);
        }
      } while (pumpAgain && running);
    } finally { pumping = false; }
  }

  const sayIt = (item) => callBrain(() => deps.brain.say({ text: sayText(item), clientMsgId: item.clientMsgId, caller: CLIENT }));
  // 9.0: the brain's busy while a helm change runs (brain.js switchBusy).
  const changingHelm = (r) => !!r && r.ok === false && r.status === 'busy' && SWITCH_BUSY.test(String(r.reason || ''));

  // One queued message to CARL: start-on-first-message, the self-check when the
  // gate asks, then the say. -> the inbound row's result (or {requeue}).
  async function deliver(item) {
    if (item.files) {
      await prepare(item);
      if (!running) return { ok: false, status: 'stopped', reason: 'the Telegram lane stopped', disposition: 'lane-stopped' };
      if (!item.paths.length && !item.text.trim()) return { ok: false, status: 'error', reason: `no attachment could be fetched: ${item.failed.join('; ')}`, disposition: 'download-failed' };
    }
    const st = statusSafe();
    if (!st || NEEDS_START.has(st.state)) {
      const r = await callBrain(() => deps.brain.start({ resume: !!(st && st.sessionId), caller: CLIENT }));
      if (!running) return { ok: false, status: 'stopped', reason: 'the Telegram lane stopped', disposition: 'lane-stopped' };
      if (r.status === 'busy') return { requeue: true };
      if (!r.ok) return refusedOut(item, r, 'start-refused');
    }
    let r = await sayIt(item);
    if (!running) return { ok: false, status: 'stopped', reason: 'the Telegram lane stopped', disposition: 'lane-stopped' };
    if (changingHelm(r)) return { requeue: true };   // 9.0: CARL is changing helm — the message waits, never refused
    if (!r.ok && SC_REFUSAL.test(String(r.reason || ''))) {
      const v = await selfCheck();
      if (!running) return { ok: false, status: 'stopped', reason: 'the Telegram lane stopped', disposition: 'lane-stopped' };
      if (v.refusal && changingHelm(v.refusal)) return { requeue: true };
      if (v.refusal) return refusedOut(item, v.refusal, 'selfcheck-refused');
      if (!v.ok) return selfCheckFailed(item, v);
      r = await sayIt(item);
      if (!running) return { ok: false, status: 'stopped', reason: 'the Telegram lane stopped', disposition: 'lane-stopped' };
      if (changingHelm(r)) return { requeue: true };
    }
    if (!r.ok || typeof r.saidId !== 'string') return refusedOut(item, r.ok ? { status: 'error', reason: 'CARL took it but named no saidId' } : r, 'say-refused');
    bind(item, r);
    return { ok: true, status: 'done', reason: null, saidId: r.saidId, disposition: r.repeat ? 'already-sent' : 'sent' };
  }

  // The refusal sentence, verbatim, once. The messages behind it would meet the same gate: dropped, counted.
  function refusedOut(item, r, disposition) {
    const reason = String((r && r.reason) || 'CARL gave no reason');
    const status = (r && r.status) || 'refused';
    const dropped = status === 'refused' ? dropQueue(item, `not sent: the message before it was refused (${quote(reason, 120)})`) : 0;
    reply(dropped ? `${reason}\n\n(${plural(dropped, 'more message')} waiting behind it ${dropped === 1 ? 'was' : 'were'} not sent.)` : reason, 'refusal');
    return { ok: false, status, reason, disposition };
  }

  function selfCheckFailed(item, v) {
    const lines = [];
    if (v.verdict) {
      const f = Array.isArray(v.verdict.failures) ? v.verdict.failures : [];
      lines.push("CARL didn't pass his self-check, so your message wasn't sent:");
      for (const x of f.slice(0, 8)) lines.push(`• ${failWords(x)}`);
      if (f.length > 8) lines.push(`• …and ${f.length - 8} more (the desk's details have every one).`);
      lines.push("The bridge stopped him. Nothing is retried; send it again when you're ready and he checks himself again first.");
    } else {
      lines.push(`CARL's self-check didn't finish, so your message wasn't sent: ${v.reason || 'no verdict arrived'}.`);
    }
    const dropped = dropQueue(item, 'not sent: CARL did not pass his self-check');
    if (dropped) lines.push(`(${plural(dropped, 'more message')} waiting behind it ${dropped === 1 ? 'was' : 'were'} not sent either.)`);
    reply(lines.join('\n'), 'selfcheck');
    return { ok: false, status: 'refused', reason: v.verdict ? `self-check failed (${(v.verdict.failures || []).length})` : (v.reason || 'no verdict'), disposition: 'selfcheck-failed' };
  }

  // Every queued message except `keep` is dropped (each gets its inbound row). -> how many.
  function dropQueue(keep, why) {
    const gone = state.queue.filter((q) => q !== keep);
    if (!gone.length) return 0;
    state.queue = state.queue.filter((q) => q === keep);
    if (!state.queue.length || (state.queue.length === 1 && state.queue[0] === keep)) queuedTold = false;
    save();
    for (const q of gone) rowIn(q, { ok: false, status: 'stopped', reason: why, disposition: 'dropped' });
    return gone.length;
  }

  // The self-check, when the gate asks for it: a fresh nonce every time (a
  // retried message must never get an earlier check's receipt back with no
  // turn run), then its verdict frame — or his stop, or the 3-min wait.
  async function selfCheck() {
    checking = true;
    ensureTyping();
    try {
      const w = waitVerdict(VERDICT_WAIT_MS);
      const r = await callBrain(() => deps.brain.say({ selfCheck: true, clientMsgId: `check-tg-${deps.newId()}`, caller: CLIENT }));
      if (!r.ok && !(r.status === 'busy' && SC_RUNNING.test(String(r.reason || '')))) { w.cancel(); return { ok: false, refusal: r }; }
      const v = await w.promise;
      if (v.verdict) return { ok: v.verdict.ok === true, verdict: v.verdict };
      return { ok: false, reason: v.reason };
    } finally { checking = false; }
  }
  function waitVerdict(ms) {
    let w = null;
    const promise = new Promise((resolve) => {
      w = { done: false, t: null };
      w.resolve = (x) => { if (w.done) return; w.done = true; deps.clearTimeout(w.t); verdictWaiters.delete(w); resolve(x); };
      verdictWaiters.add(w);
      w.t = deps.setTimeout(() => w.resolve({ reason: `no self-check verdict arrived within ${Math.round(ms / 60_000)} min` }), ms);
    });
    return { promise, cancel: () => w.resolve({ reason: 'cancelled' }) };
  }

  // His turn on our message has started: track it, persist it, show typing.
  function bind(item, r) {
    const x = { saidId: r.saidId, updateId: item.updateId, sentAt: deps.now(), phase: 'sent', heldAt: null, noacked: false, noackSaid: false, noackTimer: null, preview: quote(item.text || (item.files ? plural(item.files.length, 'attachment') : '')) };
    open.set(x.saidId, x);
    while (open.size > OPEN_MAX) { const old = open.values().next().value; closeX(old, false); }
    state.inflight = state.inflight.filter((f) => f.saidId !== x.saidId).concat([{ updateId: x.updateId, saidId: x.saidId, sentAt: x.sentAt, preview: x.preview }]);
    save();
    ensureTyping();
  }
  function closeX(x, persist = true) {
    if (!x) return;
    open.delete(x.saidId);
    if (x.noackTimer) { deps.clearTimeout(x.noackTimer); x.noackTimer = null; }
    const before = state.inflight.length;
    state.inflight = state.inflight.filter((f) => f.saidId !== x.saidId);
    if (persist && before !== state.inflight.length) save();
  }

  /* ---------------------------------------------------------- frames --- */

  // Every frame the hub gets (brain.subscribe). Only exchanges this lane
  // started are answered; every other saidId is someone else's.
  function onFrame(f) {
    if (!running || !f || typeof f !== 'object') return;
    try {
      const name = f.frame;
      const kind = f.kind;
      if (name === 'op.state') return onState(f);
      if (name === 'op.done') return onDone(f);
      if (name === 'op.hasit') return onHasIt(f);
      if (name === 'op.started' && ['codex','grok','antigravity','opencode'].includes(f.helm)) return onHasIt(f);
      if (name !== 'op.event') return;
      if (kind === 'selfcheck') { for (const w of [...verdictWaiters]) w.resolve({ verdict: f.verdict || null }); return; }
      if (kind === 'replying' || kind === 'followup') {
        const x = open.get(f.saidId);
        if (x) { x.phase = 'replying'; x.heldAt = null; if (x.noacked) x.noacked = false; ensureTyping(); }
        return;
      }
      if (kind === 'noack') return onNoack(f);
      if (kind === 'hold') {
        // 9.0: handed over to the next helm is still in flight (typing goes on), not "with him, quietly".
        const handOff = f.reason === HELM_SWITCH ? switchX : holdX;
        for (const id of Array.isArray(f.saidIds) ? f.saidIds : []) handOff(open.get(id));
        return;
      }
      if (kind === 'failed') return onFailed(f);
      // delivery-notice, ratelimit, text, tooluse, staff, …: they stay on the desk.
    } catch (e) { say(`[telegram] frame ${f.frame}/${f.kind} handler threw: ${e && e.message}`); }
  }

  function onHasIt(f) {
    const x = open.get(f.saidId);
    if (!x) return;
    if (x.noackTimer) { deps.clearTimeout(x.noackTimer); x.noackTimer = null; }
    if (x.phase === 'sent') x.phase = 'has-it';
    if (x.noacked) { x.noacked = false; ensureTyping(); }   // a late echo revives it (the desk does the same)
  }

  function onNoack(f) {
    const x = open.get(f.saidId);
    if (!x || x.noackSaid) return;
    x.noacked = true;
    const due = x.sentAt + NOACK_LINE_MS - deps.now();
    const fire = () => {
      x.noackTimer = null;
      if (!running || !open.has(x.saidId) || x.noackSaid || !x.noacked) return;
      x.noackSaid = true;
      reply(NOACK_LINE, 'noack', x.saidId);
    };
    if (due <= 0) fire();
    else if (!x.noackTimer) x.noackTimer = deps.setTimeout(fire, due);
  }

  function holdX(x) {
    if (!x || x.phase === 'hold') return;
    x.phase = 'hold';
    x.heldAt = deps.now();
    if (x.noackTimer) { deps.clearTimeout(x.noackTimer); x.noackTimer = null; }
    deps.setTimeout(() => kick(), HOLD_BLOCK_MS + 10);   // after the hold window the queue may move
  }

  // 9.0: the exchange went over to the next helm with a helm change: it stays
  // open and in flight — typing goes on, the queue waits behind it — until the
  // next helm's done (or a failed change, which says so by name) closes it.
  function switchX(x) {
    if (!x) return;
    x.phase = 'switch';
    x.heldAt = null;
    if (x.noackTimer) { deps.clearTimeout(x.noackTimer); x.noackTimer = null; }
    ensureTyping();
  }

  function onFailed(f) {
    const x = open.get(f.saidId);
    if (!x) return;
    if (f.reason === HELM_SWITCH) { switchX(x); return; }   // 9.0: handed over, never failed
    if (f.reason === 'died') {
      // His process ended. op.state (right behind it) says off or dead, and
      // whether a failed self-check did it: the one line is written there.
      closeX(x);
      endedByExit.push(x);
      if (!deathTimer) deathTimer = deps.setTimeout(() => { deathTimer = null; if (endedByExit.length) stoppedLine(null); }, 2000);
      return;
    }
    closeX(x);
    reply(`Your message didn't reach CARL (${f.reason === 'write-error' ? `writing to him failed${f.error ? `: ${quote(f.error, 120)}` : ''}` : quote(f.reason || 'failed', 120)}). The desk shows the same.`, 'line', x.saidId);
  }

  function onState(f) {
    if (f.state === 'idle') { kick(); return; }
    // 9.0: a helm change is CONTINUING, never a stop — whatever state it names:
    // no stop line, no queue dropped, no verdict waiter cut; the queue moves on
    // the next idle (carlBusy holds it while op.status says `switching`).
    if (f.reason === HELM_SWITCH) return;
    if (f.state !== 'off' && f.state !== 'dead') return;
    for (const w of [...verdictWaiters]) w.resolve({ reason: f.state === 'dead' ? 'CARL stopped during his self-check' : 'CARL was stopped during his self-check' });
    stoppedLine(f);
  }

  // ONE line when CARL stops: the exchanges it cut, the messages still waiting.
  function stoppedLine(f) {
    if (deathTimer) { deps.clearTimeout(deathTimer); deathTimer = null; }
    const cut = [...endedByExit];
    endedByExit = [];
    for (const x of [...open.values()]) { cut.push(x); closeX(x); }
    const head = pumping && state.queue[0] && state.queue[0].taking ? state.queue[0] : null;   // the one being delivered speaks for itself
    const waiting = state.queue.filter((q) => q !== head).length;
    if (!cut.length && !waiting) return;
    const st = statusSafe();
    const why = st && st.state === 'stopped-by-selfcheck' ? "CARL didn't pass his self-check, so the bridge stopped him"
      : f && f.state === 'off' ? 'CARL was stopped from the desk'
        : `CARL stopped unexpectedly${f && f.reason && /^exit\b/.test(String(f.reason)) ? ` (${quote(f.reason, 40)})` : ''}`;
    const parts = [];
    parts.push(cut.length ? `${why} before he answered ${cut.length === 1 ? `your message (“${cut[0].preview}”)` : `${cut.length} of your messages`}.` : `${why}.`);
    if (waiting) {
      dropQueue(head, `not sent: ${why}`);
      parts.push(`${plural(waiting, 'waiting message')} ${waiting === 1 ? 'was' : 'were'} not sent.`);
    }
    parts.push('The desk shows the same; your next message here brings him back.');
    reply(parts.join(' '), 'stopped', cut.length === 1 ? cut[0].saidId : null);
  }

  // Lenny's desk line for a saidId, from the tail of desk.jsonl.
  function deskLine(saidId) {
    if (typeof deps.deskLine === 'function') return deps.deskLine(saidId);
    if (!deps.dataDir) return null;
    const file = path.join(deps.dataDir, 'desk.jsonl');
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(saidId)) continue;
        try { const r = JSON.parse(lines[i]); if (r && r.kind === 'said' && r.saidId === saidId) return { text: String(r.text || ''), client: r.client || null }; } catch { /* a torn line */ }
      }
    } catch { /* no desk yet */ }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
    return null;
  }
  // The desk's own exchange, copied in silently once it is answered.
  function mirrorDesk(f) {
    if (deps.mirrorDesk === false || !cfg().mirror) return;
    const ids = (Array.isArray(f.saidIds) ? f.saidIds : []).filter((id) => !open.has(id));
    if (!ids.length) return;
    const lines = ids.map((id) => deskLine(id)).filter((l) => l && l.client !== CLIENT && l.text.trim());
    if (!lines.length) return;
    for (const l of lines) mirror(`💻 You, on the Mothership:\n${l.text}`, 'mirror');
    const msgs = shaped(replyMessages(f, msgOpts()));
    msgs.forEach((m, i) => mirror(i === 0 ? `💻 CARL:\n${m.text}` : m.text, 'mirror'));
  }
  function mirror(text, kind) {
    const t = String(text == null ? '' : text).slice(0, 3900);
    if (!t.trim()) return;
    if (!cfg().enabled) { pausedDrop(kind); return; }
    outq.push({ text: t, kind, saidId: null, part: null, of: null, silent: true });
    drain().catch((e) => say(`[telegram] sender threw: ${e && e.message}`));
  }

  function onDone(f) {
    const mine = (a) => (Array.isArray(a) ? a : []).map((id) => open.get(id)).filter(Boolean);
    try { mirrorDesk(f); } catch (e) { say(`[telegram] desk mirror skipped: ${e && e.message}`); }
    const answered = mine(f.saidIds);
    const stopped = mine(f.stoppedSaidIds);
    const failed = mine(f.failedSaidIds);
    for (const x of mine(f.heldSaidIds)) holdX(x);         // pending-hold: nothing yet
    if (answered.length) {
      for (const x of answered) closeX(x);
      const msgs = shaped(replyMessages(f, msgOpts()));
      const sid = answered[answered.length - 1].saidId;
      msgs.forEach((m, i) => reply(m.text, m.kind, sid, i + 1, msgs.length));
    }
    if (stopped.length) {
      for (const x of stopped) closeX(x);
      reply("CARL's reply was stopped before it finished (Stop on the desk). The desk shows what he had.", 'stopped', stopped[0].saidId);
    }
    if (failed.length) {
      for (const x of failed) closeX(x);
      reply(`CARL's turn ended with an error (${quote(f.status || 'error', 60)}). The desk shows the same.`, 'line', failed[0].saidId);
    }
    kick();
  }

  /* ---------------------------------------------------------- outbound --- */

  function activeForTyping() {
    if (checking) return true;
    const t = deps.now();
    for (const x of open.values()) if (x.phase !== 'hold' && !x.noacked && t - x.sentAt < TYPING_CAP_MS) return true;
    return false;
  }
  // One typing loop for the lane: now, then every 5 s while he works on ours.
  function ensureTyping() {
    if (typingTimer || !running) return;
    const tick = () => {
      typingTimer = null;
      if (!running || !activeForTyping() || !cfg().enabled) return;
      api('sendChatAction', { chat_id: chatId, action: 'typing' }, { timeoutMs: 10_000 }).then((r) => {
        if (r.ok) { typingFails = 0; return; }
        if (++typingFails === 1) say(`[telegram] sendChatAction failed (${r.description}); the reply still goes out`);
      }, () => {});
      typingTimer = deps.setTimeout(tick, TYPING_EVERY_MS);
    };
    tick();
  }

  // Queue one message for the chat; the sender keeps the order.
  // Paused: nothing leaves but the paused line itself (logged once per pause, never the text).
  function pausedDrop(kind) {
    if (pausedDrops++ === 0) say(`[telegram] paused in CARL's settings: not sending (${kind}); further sends are dropped quietly until it is back on`);
  }
  function reply(text, kind, saidId = null, part = null, of = null) {
    const t = String(text == null ? '' : text);
    if (!t.trim()) return;
    if (kind !== 'paused' && !cfg().enabled) { pausedDrop(kind); return; }
    if (cfg().enabled) pausedDrops = 0;
    outq.push({ text: t, kind, saidId, part, of });
    drain().catch((e) => say(`[telegram] sender threw: ${e && e.message}`));
  }
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (outq.length) {
        const m = outq.shift();
        const sent = await sendOne(m);
        if (typeof m.done === 'function') m.done({ ok: !!sent });
      }
    } finally { draining = false; }
  }
  async function sendOne(m) {
    let r = null;
    let tries = 0;
    // Real formatting (settings): Telegram HTML, everything but **, ` and fences escaped. Off = plain text.
    let html = cfg().formatting && m.kind !== 'paused';
    for (;;) {
      tries++;
      const body = { chat_id: chatId, text: html ? toTelegramHtml(m.text) : m.text, link_preview_options: { is_disabled: true } };
      if (html) body.parse_mode = 'HTML';
      if (m.markup) body.reply_markup = m.markup;
      if (m.silent) body.disable_notification = true;
      r = await api('sendMessage', body, { timeoutMs: SEND_TIMEOUT_MS });
      if (r.ok) break;
      // Telegram refused the entity parse: the same words again as plain text, at once.
      if (html && r.status === 400) { html = false; say(`[telegram] HTML refused (${r.description}); sent as plain text`); continue; }
      const retry = r.status === 0 || r.status === 429 || r.status >= 500;
      if (!retry || tries >= SEND_TRIES) break;
      await pause(r.retryAfter ? Math.min(r.retryAfter, 60) * 1000 : 1000 * (2 ** (tries - 1)));
    }
    const bytes = Buffer.byteLength(m.text, 'utf8');
    const messageId = r.ok && r.result && Number.isFinite(Number(r.result.message_id)) ? Number(r.result.message_id) : null;
    rowOut(m, bytes, tries, r.ok ? { ok: true, status: 'done', reason: null, messageId } : { ok: false, status: 'error', reason: r.description || 'no answer' });
    if (!r.ok) say(`[telegram] sendMessage (${m.kind}) failed after ${plural(tries, 'try', 'tries')}: ${r.description || 'no answer'}`);
    return r.ok;
  }

  /* ------------------------------------------------ SuperCARL notices --- */

  // The one place this lane speaks first (Lenny, 2026-10-15): a SuperCARL
  // notice when no phone took the web push. Plain text, at most two buttons
  // (Proceed = a callback answered below; Open chat = an https link).
  function notify({ text, buttons = [], silent = false } = {}) {
    if (!running) return Promise.resolve({ ok: false, reason: 'the Telegram lane is not running' });
    if (!cfg().enabled) return Promise.resolve({ ok: false, reason: 'Telegram is paused in CARL\'s settings' });
    const t = String(text == null ? '' : text).slice(0, 3800);
    if (!t.trim()) return Promise.resolve({ ok: false, reason: 'empty' });
    const row = [];
    for (const b of (Array.isArray(buttons) ? buttons : []).slice(0, 3)) {
      const label = String(b && b.text || '').slice(0, 30);
      if (!label) continue;
      if (b.url && /^https:\/\//.test(b.url)) row.push({ text: label, url: String(b.url).slice(0, 500) });
      else if (b.data && CALLBACK_RE.test(b.data)) row.push({ text: label, callback_data: b.data });
    }
    return new Promise((resolve) => {
      outq.push({ text: t, kind: 'notice', saidId: null, part: null, of: null, markup: row.length ? { inline_keyboard: [row] } : null, silent: !!silent, done: resolve });
      drain().catch((e) => { say(`[telegram] sender threw: ${e && e.message}`); resolve({ ok: false, reason: 'sender threw' }); });
    });
  }

  async function onCallbackQuery(cq) {
    const from = cq && cq.message && cq.message.chat ? String(cq.message.chat.id) : null;
    const answer = (txt) => api('answerCallbackQuery', { callback_query_id: String(cq && cq.id || ''), text: String(txt).slice(0, 190) }).catch(() => {});
    if (!cq || from !== chatId || (cq.from && String(cq.from.id) !== chatId)) { if (cq && cq.from) foreign(cq.from.id); return; }
    if (!cfg().enabled) { await answer('Telegram is paused for CARL. Turn it on in his sidebar.'); return; }
    const m = CALLBACK_RE.exec(String(cq.data || ''));
    if (!m || typeof deps.onCallback !== 'function') { await answer('That button is not active.'); return; }
    let r;
    try { r = await deps.onCallback({ action: m[1] === 'p' ? 'proceed' : 'dismiss', noticeId: m[2] }); } catch (e) { r = { ok: false, reason: e.message }; }
    await answer(r && r.ok ? (r.repeat ? 'Already sent.' : 'Sent.') : `Not sent: ${(r && r.reason) || 'no answer'}`);
    if (r && r.ok && cq.message && Number.isFinite(Number(cq.message.message_id))) {
      await api('editMessageReplyMarkup', { chat_id: chatId, message_id: Number(cq.message.message_id), reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
  }

  /* --------------------------------------------------------- lifecycle --- */

  // What a restart caught. In CARL's hands (inflight) or mid-handover (taking):
  // never re-sent (at-most-once — he died with the bridge, and a re-sent one
  // could double) and the chat is told once. Still waiting in the queue,
  // untouched: it goes to him when he is free, unless it is over 30 min old
  // (then it is reported instead, like a stale message). -> how many still go.
  function restartNotice() {
    const t = deps.now();
    const lost = state.inflight.map((x) => ({ preview: x.preview }));
    const keep = [];
    for (const q of state.queue) {
      if (q.taking) lost.push({ preview: quote(q.text), q, why: 'the bridge restarted while it was going to CARL' });
      else if (q.at && t - q.at > STALE_MS) lost.push({ preview: quote(q.text), q, why: `stale: it waited ${Math.round((t - q.at) / 60_000)} min while the bridge was down` });
      else keep.push(q);
    }
    if (!lost.length) return keep.length;
    for (const l of lost) if (l.q) rowIn(l.q, { ok: false, status: 'stopped', reason: l.why, disposition: 'restart-dropped' });
    state.inflight = [];
    state.queue = keep;
    save();
    const still = keep.length ? ` ${plural(keep.length, 'message')} still waiting ${keep.length === 1 ? 'goes' : 'go'} to him when he is free.` : '';
    reply(lost.length === 1
      ? `The bridge restarted, so your message (“${lost[0].preview}”) got no answer here. Nothing was re-sent; the desk shows where it stopped. Send it again if you still need it.${still}`
      : `The bridge restarted, so ${lost.length} of your messages got no answer here. Nothing was re-sent; the desk shows where they stopped. Send again what you still need.${still}`, 'restart');
    say(`[telegram] restart: ${plural(lost.length, 'message')} from before the restart got no answer; told the chat once, nothing re-sent${keep.length ? `; ${keep.length} still queued` : ''}`);
    return keep.length;
  }

  /**
   * Start the lane: one poller per bot per process. {poll:false} wires
   * everything but the loop (tests drive pollOnce()). -> law-2.
   */
  function start({ poll = true } = {}) {
    const no = (reason) => ({ ok: false, status: 'refused', reason });
    if (running) return no('the Telegram lane is already running (one poller)');
    if (!deps.token || !chatId) return no(`no bot token or chat id (${ENV_TOKEN} / ${ENV_CHAT})`);
    const b = deps.brain;
    if (!b || typeof b.say !== 'function' || typeof b.start !== 'function' || typeof b.status !== 'function') return no('brain.js is not loaded: there is no CARL to talk to');
    if (typeof b.subscribe !== 'function') return no('brain.js has no frame listener (subscribe): it predates the Telegram lane (bridge 1.9.56)');
    const key = sha256(`telegram:${deps.token}`);
    const holder = POLLERS.get(key);
    if (holder && holder !== me) return no('another Telegram poller is already running for this bot in this process: one poller only, so nothing is ever answered twice');
    POLLERS.set(key, me);
    pollerKey = key;
    state = load();
    running = true;
    fatal = null;
    gen++;
    // A fresh run: nothing from an earlier run is in flight here any more (restartNotice speaks for it).
    open.clear();
    endedByExit = [];
    queuedTold = false;
    failures = 0;
    backoffMs = 0;
    pollCtl = new AbortController();
    unsubscribe = b.subscribe(onFrame);
    say(`[telegram] ON: one poller on CARL's bot, Lenny's chat only (${state.offset != null ? `next update ${state.offset}` : state.primed ? 'no update yet' : 'first run: the backlog is skipped'})`);
    if (restartNotice() > 0) kick();   // queued before the restart, never handed over: they still go
    if (poll) {
      const my = gen;
      Promise.resolve().then(() => loop(my)).catch((e) => say(`[telegram] poller threw: ${e && e.message}`));
    }
    return { ok: true, status: 'done', reason: null, offset: state.offset };
  }

  /** Stop polling (the in-flight getUpdates is aborted) and stop reacting; sends already queued still go out. */
  function stop({ why = 'stopped' } = {}) {
    if (!running) return { ok: true, status: 'done', reason: null, how: 'none' };
    running = false;
    gen++;
    try { if (pollCtl) pollCtl.abort(); } catch { /* already */ }
    for (const s of [...sleepers]) s.wake();
    if (typingTimer) { deps.clearTimeout(typingTimer); typingTimer = null; }
    if (requeueTimer) { deps.clearTimeout(requeueTimer); requeueTimer = null; }
    if (albumTimer) { deps.clearTimeout(albumTimer); albumTimer = null; }
    if (deathTimer) { deps.clearTimeout(deathTimer); deathTimer = null; }
    for (const x of open.values()) if (x.noackTimer) { deps.clearTimeout(x.noackTimer); x.noackTimer = null; }
    for (const w of [...verdictWaiters]) w.resolve({ reason: 'the Telegram lane stopped' });
    if (unsubscribe) { try { unsubscribe(); } catch { /* the brain is gone */ } unsubscribe = null; }
    if (pollerKey && POLLERS.get(pollerKey) === me) POLLERS.delete(pollerKey);
    pollerKey = null;
    save();
    say(`[telegram] stopped (${why})`);
    return { ok: true, status: 'done', reason: null, how: 'stopped' };
  }

  function status() {
    return {
      running, fatal, offset: state ? state.offset : null, primed: state ? state.primed : false,
      queued: state ? state.queue.length : 0, open: open.size, failures, backoffMs, sending: outq.length + (draining ? 1 : 0),
      settings: cfg(),
    };
  }

  /** The sidebar changed a setting: let a held queue go (Telegram back on) and resume typing. */
  function refresh() {
    if (!running) return;
    if (cfg().enabled) { pausedDrops = 0; kick(); ensureTyping(); }
  }

  return { start, stop, status, refresh, onFrame, pollOnce, ingest, pump, notify, _state: () => state, _open: () => open };
}

module.exports = {
  createTelegramLane, readCreds, readEnvVar, makeScrub, mediaOf, toTelegramHtml, balanceFences, splitReply, chunkText, replyMessages, stampOf, failWords,
  ENV_TOKEN, ENV_CHAT, CLIENT, CHUNK_MAX, MAX_CHUNKS, POLL_TIMEOUT_S, TYPING_EVERY_MS, NOACK_LINE_MS, REPEAT_WINDOW_MS,
  START_LINE, QUEUED_LINE, NOACK_LINE, TEXT_ONLY_LINE, PAUSED_LINE, ATTACH_OFF_LINE, DIVIDER, ALBUM_WAIT_MS, TG_DOWNLOAD_MAX, BACKOFF_MIN_MS, BACKOFF_MAX_MS, _pollers: POLLERS,
};
