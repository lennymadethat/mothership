'use strict';
// One output contract for every runner. Only explicitly linked files are attached.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { homeDir } = require('./paths');
const { sfRealpath, sfStat } = require('./safe-fs');
const TYPES = {
  png: ['image', 'image/png'], jpg: ['image', 'image/jpeg'], jpeg: ['image', 'image/jpeg'],
  webp: ['image', 'image/webp'], gif: ['image', 'image/gif'], avif: ['image', 'image/avif'],
  mp4: ['video', 'video/mp4'], m4v: ['video', 'video/mp4'], webm: ['video', 'video/webm'], mov: ['video', 'video/quicktime'],
  mp3: ['audio', 'audio/mpeg'], wav: ['audio', 'audio/wav'], m4a: ['audio', 'audio/mp4'], ogg: ['audio', 'audio/ogg'], flac: ['audio', 'audio/flac'],
  pdf: ['file', 'application/pdf'], glb: ['file', 'model/gltf-binary'], zip: ['file', 'application/zip'],
};
const MAX_BYTES = 80 * 1024 * 1024;
function inside(file, root) { const rel = path.relative(root, file); return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel); }
function references(text) {
  const out = [];
  // Code samples are never treated as output. Angle destinations support spaces/parentheses.
  const plain = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const re = /!?\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\n]|\([^()\n]*\))+))\s*\)/g;
  for (const m of plain.matchAll(re)) {
    let target = (m[2] || m[3] || '').trim().replace(/\s+"[^"]*"$/, '');
    try { target = decodeURI(target); } catch {}
    if (target.length <= 4096) out.push({ target, label: m[1].slice(0, 160) });
    if (out.length === 24) break;
  }
  return out;
}
function remoteRef(target) {
  try {
    const u = new URL(target);
    if (u.protocol !== 'https:' || u.username || u.password || /^(localhost|127\.|10\.|192\.168\.|\[)/i.test(u.hostname)) return null;
    if ([...u.searchParams.keys()].some(k => /token|secret|auth|key|signature|credential/i.test(k))) return null;
    const ext = path.posix.extname(u.pathname).slice(1).toLowerCase();
    const type = TYPES[ext];
    if (!type) return null;
    return { kind: type[0], mime: type[1], url: u.href, name: decodeURIComponent(u.pathname.split('/').pop()), storage: 'remote' };
  } catch { return null; }
}
async function snapshot(source, dir, ext, signal) {
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, crypto.randomUUID() + '.pending');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const { Transform } = require('stream');
  const { pipeline } = require('stream/promises');
  try {
    await pipeline(fs.createReadStream(source), new Transform({ transform(chunk, enc, cb) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) return cb(new Error('File exceeds attachment limit'));
      hash.update(chunk); cb(null, chunk);
    } }), fs.createWriteStream(tmp, { flags: 'wx' }), { signal });
    const sha = hash.digest('hex');
    const dest = path.join(dir, sha + '.' + ext);
    // An existing hash is immutable; never replace it while a player has it open.
    await fs.promises.link(tmp, dest).catch(e => { if (e.code !== 'EEXIST') throw e; });
    return { path: dest, sha, size: bytes };
  } finally { await fs.promises.unlink(tmp).catch(() => {}); }
}
async function collect(text, { cwd, machine, dataDir, runId, hubUrl, token, archive = true, roots } = {}) {
  const attachments = [], seen = new Set();
  const refs = references(text);
  if (!refs.length) return attachments;
  const defaults = [path.join(homeDir, 'Documents'), path.join(homeDir, 'Downloads'), path.join(homeDir, 'Pictures'), path.join(homeDir, 'Videos'), path.join(homeDir, 'Music')];
  if (cwd && path.resolve(cwd) !== path.parse(path.resolve(cwd)).root && path.resolve(cwd) !== path.resolve(homeDir)) defaults.push(cwd);
  let allowed;
  const deadline = Date.now() + 45000;
  for (const ref of refs) {
    if (Date.now() > deadline) break;
    if (attachments.length >= 12) break;
    const cloud = ref.target.match(/^shelf:([a-f0-9]{64})\.(png|jpe?g|webp|gif|avif|mp4|webm)$/i);
    if (cloud) {
      const type = TYPES[cloud[2].toLowerCase()];
      const id = 'shelf-' + cloud[1];
      if (!seen.has(id)) attachments.push({ id, runId, kind: type[0], mime: type[1], name: ref.label || cloud[1], shelf: cloud[1], storage: 'shelf' });
      seen.add(id); continue;
    }
    if (/^https?:/i.test(ref.target)) {
      const remote = remoteRef(ref.target);
      if (remote && !seen.has(remote.url)) {
        seen.add(remote.url);
        attachments.push({ ...remote, id: crypto.createHash('sha256').update(remote.url).digest('hex'), runId, label: ref.label });
      }
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref.target) && !/^[a-z]:[\\/]/i.test(ref.target)) continue;
    const ext = path.extname(ref.target).slice(1).toLowerCase();
    const type = TYPES[ext];
    if (!type || !cwd || /(?:^|[\\/])(?:\.git|vault-secrets|\.ssh|\.codex)(?:[\\/]|$)/i.test(ref.target)) continue;
    try {
      // Delay disk probes until a local attachment is actually present. Guard sync mounts.
      if (!allowed) allowed = await Promise.all((roots || defaults).map(r => sfRealpath(r, 1000)));
      const source = await sfRealpath(path.resolve(cwd, ref.target), 1000);
      if (!source) continue;
      if (!allowed.some(root => root && inside(source, root))) continue;
      const stat = await sfStat(source, 1000);
      if (!stat?.isFile() || !stat.size || stat.size > MAX_BYTES || seen.has(source)) continue;
      seen.add(source);
      const saved = await snapshot(source, path.join(dataDir, 'chat-media'), ext, AbortSignal.timeout(15000));
      const item = { id: saved.sha, runId, machine, path: saved.path, source, kind: type[0], mime: type[1], name: path.basename(source), label: ref.label, size: saved.size, storage: 'local' };
      // Shelf currently accepts images/videos only. Audio/documents keep an immutable local copy.
      if (archive && hubUrl && token && ['image', 'video'].includes(item.kind) && saved.size <= 32 * 1024 * 1024) {
        const upload = fs.createReadStream(saved.path);
        try {
          const res = await fetch(new URL('/api/chat-media/archive', hubUrl), {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': item.mime, 'content-length': String(saved.size), 'x-filename': encodeURIComponent(item.name), 'x-use-ref': String(runId || '').slice(0, 120) },
            body: upload, duplex: 'half', signal: AbortSignal.timeout(12000),
          });
          const body = await res.json();
          if (res.ok && /^[a-f0-9]{64}$/.test(body.sha256) && body.sha256 === saved.sha) { item.shelf = body.sha256; item.storage = 'shelf'; }
        } catch { /* Local copy remains playable; do not fail an otherwise successful turn. */ }
        finally { upload.destroy(); }
      }
      if (!attachments.some(a => a.id === item.id)) attachments.push(item);
    } catch { /* Missing/not-ready/unreadable output must never break a chat. */ }
  }
  return attachments;
}
function promptHint() {
  const imageTool = path.resolve(__dirname, '../../tools/agy-image.mjs');
  const generation = fs.existsSync(imageTool) ? ` For requested image generation, the installed subscription helper is ${imageTool}; read its usage then run with --prompt and --out (no --publish needed).` : '';
  return '\n\n[Mothership media: When you create or return a picture, video, audio, PDF, GLB or ZIP, include a Markdown link to the finished file in your reply: [Descriptive title](<absolute file path>). Use ![Title](<path>) for pictures. Save finished output under the project, Documents, Downloads, Pictures, Videos or Music. The bridge attaches and preserves explicitly linked outputs inside this conversation. Do not put links inside code fences or invent file paths. Use existing installed and authorized generation tools; this does not authorize paid API calls or subscriptions. If a requested generator is unavailable, say so. Do not report generation complete before the file exists. To show a chart, write a ```chart fence holding JSON: {"type":"bar|line|area|pie|donut|scatter","title":"…","labels":[…],"series":[{"name":"…","data":[…]}],"unit":"$"} (or {"echarts":{…}} for a raw Apache ECharts option); the chat draws it. A Markdown table or a ```csv fence renders as a real table.' + generation + ']';
}
module.exports = { collect, references, remoteRef, inside, promptHint, TYPES };
