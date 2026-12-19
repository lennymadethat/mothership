// Kokoro reader — long-form playback through the local AgentHub plant on
// Workstation (free, CUDA, no API spend). Phone/browser speechSynthesis is
// deliberately NOT used here.
//
// Two things this has to get right that a naive tts.speak call does not:
//
// 1. LENGTH. The bridge's tts.speak caps input at 2200 chars. 13 of 29 real
//    project pages are longer than that (the longest is 7390), so a single
//    call would silently read a third of the brief and stop mid-sentence with
//    no error. Text is split into chunks at paragraph/sentence boundaries and
//    played back-to-back, so "word for word" actually means word for word.
//
// 2. MARKDOWN. The pages are raw .md — headings, **bold**, [[wikilinks]],
//    backticks, bullet dashes, table pipes. Read literally that comes out as
//    "hash hash star star". stripMarkdownForSpeech turns it into prose first.
import { req } from './app.js';

const CHUNK_MAX = 1800; // under the bridge's 2200 cap with headroom for safety

/** Raw vault markdown → something worth listening to. */
export function stripMarkdownForSpeech(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' . ')            // fenced code: unreadable aloud
    .replace(/`([^`]*)`/g, '$1')                   // inline code ticks
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')         // images
    .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1') // [[wikilink]] / [[a|b]]
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')       // [text](url) → text
    .replace(/https?:\/\/\S+/g, ' link ')          // bare URLs
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')            // heading hashes
    .replace(/\*\*([^*]+)\*\*/g, '$1')             // bold
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2') // italic
    .replace(/^\s*[-*+]\s+/gm, '')                 // bullet markers
    .replace(/^\s*\|.*\|\s*$/gm, ' ')              // table rows
    .replace(/^\s*[-=_]{3,}\s*$/gm, ' ')           // rules
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('. ')
    .replace(/\.\s*\.\s*/g, '. ')
    .trim();
}

/** Split into <=CHUNK_MAX pieces, preferring sentence then word boundaries. */
export function chunkForSpeech(text, max = CHUNK_MAX) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];
  const out = [];
  // Sentence-ish split that keeps the terminator attached.
  const sentences = clean.match(/[^.!?]+[.!?]+|\S[^.!?]*$/g) || [clean];
  let buf = '';
  const pushBuf = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (const s of sentences) {
    if (s.length > max) {
      // A single monster "sentence" — fall back to word packing.
      pushBuf();
      let line = '';
      for (const w of s.split(/\s+/)) {
        if ((line + ' ' + w).trim().length > max) { if (line.trim()) out.push(line.trim()); line = w; }
        else line = (line ? `${line} ` : '') + w;
      }
      if (line.trim()) out.push(line.trim());
      continue;
    }
    if ((buf + ' ' + s).trim().length > max) pushBuf();
    buf = (buf ? `${buf} ` : '') + s;
  }
  pushBuf();
  return out;
}

let active = null; // { audio, cancelled }

/** Stop whatever is currently reading. Safe to call when nothing is playing. */
export function stopKokoro() {
  if (!active) return;
  active.cancelled = true;
  try { active.audio?.pause(); } catch {}
  try { if (active.audio) active.audio.src = ''; } catch {}
  active = null;
}

export function isKokoroPlaying() { return !!active && !active.cancelled; }

import { applyRate } from './voice-rate.js?v=1';
const playBase64 = (b64, mime = 'audio/mpeg') => new Promise((resolve, reject) => {
  const audio = applyRate(new Audio(`data:${mime};base64,${b64}`));   // the device-wide voice speed, pitch kept
  if (active) active.audio = audio;
  audio.onended = resolve;
  audio.onerror = () => reject(new Error('audio playback failed'));
  audio.play().catch(reject);
});

/**
 * Read `text` aloud in `voice` through the Workstation plant.
 * onState({phase, i, total}) — phase: 'fetching' | 'playing' | 'done' | 'error'
 * Chunks are fetched one ahead of playback so long reads start quickly
 * instead of waiting for the whole document to synthesize.
 */
export async function speakKokoro(text, voice = 'marcus', onState = () => {}) {
  stopKokoro();
  const spoken = stripMarkdownForSpeech(text);
  const chunks = chunkForSpeech(spoken);
  if (!chunks.length) { onState({ phase: 'done', i: 0, total: 0 }); return; }
  const me = { audio: null, cancelled: false };
  active = me;

  const fetchChunk = (idx) => req('tts.speak', { text: chunks[idx], voice, timeoutMs: 90_000 }, 100_000);
  try {
    let pending = fetchChunk(0);
    for (let i = 0; i < chunks.length; i++) {
      onState({ phase: 'fetching', i, total: chunks.length });
      const res = await pending;
      if (me.cancelled) return;
      if (res?.error || !res?.audioBase64) throw new Error(res?.error || 'no audio returned');
      // Start the next synthesis while this chunk plays.
      pending = i + 1 < chunks.length ? fetchChunk(i + 1) : null;
      onState({ phase: 'playing', i, total: chunks.length });
      await playBase64(res.audioBase64, res.mime);
      if (me.cancelled) return;
    }
    if (active === me) active = null;
    onState({ phase: 'done', i: chunks.length, total: chunks.length });
  } catch (e) {
    if (active === me) active = null;
    if (!me.cancelled) onState({ phase: 'error', error: e.message, i: 0, total: chunks.length });
  }
}
