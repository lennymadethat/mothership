// media-shrink.js — make the Morning Brief's files phone-sized (bridge 1.9.97, 2026-10-21).
//
// The Kokoro plant writes 128 kbps mp3 (a long card was 4.0 MB) and Grok's
// boards are ~550 KB PNGs, so a full morning of 23 voices + ~31 boards was
// ~45 MB down his phone. Speech at 48 kbps mono and a WebP at quality 82 look
// and sound the same at phone size (measured 10-21: 4.0 MB → 1.5 MB,
// 692 KB → 53 KB). ffmpeg (WinGet full build on Workstation) does both; when it is
// missing or fails, the original bytes go out unchanged — never a broken file.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SPEECH_KBPS = 48;
const WEBP_QUALITY = 82;

let ffmpegPath;
function findFfmpeg() {
  if (ffmpegPath !== undefined) return ffmpegPath;
  ffmpegPath = null;
  const dirs = String(process.env.PATH || '').split(path.delimiter);
  const pkgs = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const d of fs.readdirSync(pkgs)) {
      if (!/^Gyan\.FFmpeg/i.test(d)) continue;
      for (const b of fs.readdirSync(path.join(pkgs, d))) dirs.push(path.join(pkgs, d, b, 'bin'));
    }
  } catch {}
  for (const d of dirs) {
    for (const n of ['ffmpeg.exe', 'ffmpeg']) {
      const f = path.join(d, n);
      try { if (d && fs.statSync(f).isFile()) { ffmpegPath = f; return f; } } catch {}
    }
  }
  return null;
}

function run(args, timeout = 60_000) {
  return new Promise((resolve) => {
    const bin = findFfmpeg();
    if (!bin) return resolve(false);
    let done = false;
    const child = spawn(bin, ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const t = setTimeout(() => { try { child.kill(); } catch {} finish(false); }, timeout);
    function finish(ok) { if (done) return; done = true; clearTimeout(t); resolve(ok); }
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

async function viaTemp(buf, inExt, outExt, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-shrink-'));
  const inp = path.join(dir, `in.${inExt}`), out = path.join(dir, `out.${outExt}`);
  try {
    fs.writeFileSync(inp, buf);
    if (!(await run(['-i', inp, ...args, out]))) return null;
    const res = fs.readFileSync(out);
    return res.length > 1000 && res.length < buf.length ? res : null;
  } catch { return null; } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

/** mp3 bytes → smaller speech mp3, or the input unchanged. */
async function speech(buf) {
  return (await viaTemp(buf, 'mp3', 'mp3', ['-ac', '1', '-b:a', `${SPEECH_KBPS}k`])) || buf;
}

/** image bytes → WebP, or the input unchanged. */
async function webp(buf) {
  return (await viaTemp(buf, 'png', 'webp', ['-c:v', 'libwebp', '-quality', String(WEBP_QUALITY)])) || buf;
}

module.exports = { speech, webp, findFfmpeg, SPEECH_KBPS, WEBP_QUALITY };
