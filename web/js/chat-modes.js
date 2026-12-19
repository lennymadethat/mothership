// chat-modes.js — the Modes chips on EVERY chat (2026-11-03; slice 3 of the "same hands everywhere" pass).
// The mode prompts are the bridge's (prompts.list, edited in Settings; the four defaults when the bridge is away).
// On a build session a chip copies the prompt (its own bar, sessions.js); on every other chat a chip puts the mode's
// words at the top of the box, so the next message goes out in that mode. Nothing is sent by the chip itself.
import { req, esc, toast } from './app.js';

export const FALLBACK_MODES = [
  { id: 'expert-coder', name: 'Expert Coder', emoji: '💻', text: 'You are an expert software engineer. Prefer small, correct diffs. Name root cause first. Match repo patterns.' },
  { id: 'web-designer', name: 'Web Designer', emoji: '🎨', text: 'You are a senior product designer for mobile-first dark UIs. Hierarchy, tap targets, restrained motion.' },
  { id: 'financial-expert', name: 'Financial Expert', emoji: '📈', text: 'You are a retail-investor research analyst. Facts vs opinion, no invented numbers, no hype. Education only.' },
  { id: 'ruthless-reviewer', name: 'Ruthless Reviewer', emoji: '🔪', text: 'Blunt reviewer. Correctness → security → UX → style. Prefer delete. If fine, one line and stop.' },
];
let cache = null;
let at = 0;
export async function loadModePrompts(force) {
  if (!force && cache && Date.now() - at < 60_000) return cache;
  try {
    const r = await req('prompts.list', {}, 8000);
    cache = r && r.prompts && r.prompts.length ? r.prompts : FALLBACK_MODES;
  } catch { cache = cache || FALLBACK_MODES; }
  at = Date.now();
  return cache;
}

/** Puts a mode's words at the top of the box (once; a second tap on the same mode takes them out again). */
export function applyMode(input, p) {
  const text = String(p?.text || '').trim();
  if (!text) return toast('Empty mode', 'err');
  const head = `${text}\n\n`;
  input.value = input.value.startsWith(head) ? input.value.slice(head.length) : head + input.value.replace(/^[\s\S]*?\n\n(?=\S)/, (m) => (cache || FALLBACK_MODES).some((q) => m.startsWith(String(q.text || '').trim())) ? '' : m);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

/**
 * Mounts the bar into `host` (hidden until toggle()). `button` is the ✦ that opens it.
 * -> { toggle(), close(), destroy() }
 */
export function mountModesBar(host, input, button) {
  injectCss();
  host.classList.add('cm-bar'); host.hidden = true;
  const paint = (prompts) => {
    host.innerHTML = `<div class="cm-label">Modes · tap to put one at the top of your message</div><div class="cm-chips">${(prompts || []).map((p) => `<button type="button" class="cm-chip" data-mid="${esc(p.id)}" title="${esc((p.text || '').slice(0, 140))}">${esc(p.emoji || '✦')} ${esc(p.name)}</button>`).join('')}</div>`;
    host.querySelectorAll('.cm-chip').forEach((b) => { b.onclick = () => { const p = (prompts || []).find((x) => x.id === b.dataset.mid); if (p) applyMode(input, p); }; });
  };
  const sync = () => { if (!button) return; button.classList.toggle('on', !host.hidden); button.setAttribute('aria-pressed', host.hidden ? 'false' : 'true'); };
  const toggle = async () => { host.hidden = !host.hidden; sync(); if (!host.hidden) paint(await loadModePrompts()); };
  if (button) button.onclick = toggle;
  return { toggle, close() { host.hidden = true; sync(); }, destroy() { if (button) button.onclick = null; host.innerHTML = ''; } };
}

const CSS = `
.cm-bar { width: min(100%, 47rem); margin: 0 auto 6px; padding: 8px 10px; border: 1px solid var(--cl-line2, rgba(128,128,128,.35)); border-radius: 14px; background: var(--cl-raise, rgba(128,128,128,.08)); }
.cm-bar[hidden] { display: none; }
.cm-label { font: 12px/1.3 var(--cl-sans, system-ui); color: var(--cl-muted, #999); margin-bottom: 6px; }
.cm-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.cm-chip { appearance: none; border: 1px solid var(--cl-line2, rgba(128,128,128,.4)); background: transparent; color: var(--cl-text, inherit); border-radius: 99px; padding: 6px 11px; font: 600 13px/1.2 var(--cl-sans, system-ui); cursor: pointer; }
.cm-chip:hover { background: var(--cl-hover, rgba(128,128,128,.15)); }
`;
function injectCss() {
  if (document.getElementById('chat-modes-css')) return;
  const s = document.createElement('style'); s.id = 'chat-modes-css'; s.textContent = CSS; document.head.appendChild(s);
}
