// chat-quick.js — one-tap answer chips on EVERY chat (2026-11-03; slice 3 of the "same hands everywhere" pass).
// Lifted from sessions.js where they lived since the quick-reply feature: when a reply ends with a real question and
// numbered/lettered options (or a plain yes/no ask), chips appear under it; a tap types that answer and sends it.
// The mode (off | inline | sticky) is the one setting the build sessions already keep (app.js getQuickReplyMode);
// here only inline is painted (the sticky dock is a build-session thing). Off is the default.
import { esc, getQuickReplyMode, setQuickReplyMode, sheet, toast } from './app.js';

/** The options a reply offers, or null when it is not asking. */
export const extractDecisionOptions = (text) => {
  const t = String(text || '');
  if (t.length < 40 || t.length > 12000) return null;
  const noCode = t.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  const tail = noCode.slice(-2500);
  const asks = /\?/.test(tail)
    || /\b(pick one|choose one|which (one|option)|reply with|say\s+["']?yes|tap one|select one|your call|prefer)\b/i.test(tail);
  if (!asks) return null;
  const lastQ = [...tail.matchAll(/([^.!?\n]{8,160}\?)\s*$/gm)].pop()?.[1] || '';
  const binaryQ = /\b(yes\s*\/\s*no|y\/n|do you want|should i|shall i|ok to|okay to|want me to|ready to|go ahead|ship it|proceed)\b/i.test(lastQ)
    || (/\?$/.test(lastQ.trim()) && /\b(yes|no)\b/i.test(lastQ) && !/^\s*\d/m.test(tail.slice(-400)));
  if (binaryQ && !/^\s*(?:\d{1,2}|[A-D])[.)]/m.test(tail.slice(-600))) return ['Yes', 'No'];
  const opts = [];
  for (const line of tail.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:(?:\d{1,2}|[A-D])[.):]\s+)(.{2,100}?)\s*$/);
    if (!m) continue;
    const o = m[1].replace(/\*\*/g, '').replace(/[*_`]/g, '').trim();
    if (/^[A-Za-z]:\\|^\//.test(o) || /^https?:\/\//i.test(o)) continue;
    if (o.length >= 2 && o.length <= 90 && !opts.includes(o)) opts.push(o);
  }
  if (opts.length < 2 && /\b(option|choose|pick|which)\b/i.test(tail)) {
    for (const line of tail.split(/\r?\n/)) {
      const m = line.match(/^\s*[-*•]\s+\*?\*?([A-Za-z][^*\n]{1,60})\*?\*?\s*[—–:]\s*.+\s*$/);
      if (!m) continue;
      const o = m[1].trim();
      if (o.length >= 2 && o.length <= 70 && !opts.includes(o)) opts.push(o);
    }
  }
  if (opts.length < 2 || opts.length > 8) return null;
  return opts.slice(0, 6);
};

export const decisionChipsHtml = (opts) =>
  `<div class="decision-chips">${opts.map((o, i) => `<button type="button" class="dchip" data-opt="${i}">${esc(o)}</button>`).join('')}</div>`;

/**
 * Paint chips under the LAST reply bubble in `thread` when it asks, and wire them to `send(text)`.
 * `bubbleSel` names reply bubbles; `textOf(bubble)` gives the reply's words (default: its text). Idempotent.
 */
export function offerQuickReplies(thread, { bubbleSel, textOf = (b) => b.textContent, send }) {
  if (!thread) return;
  injectCss();
  thread.querySelectorAll('.decision-chips').forEach((c) => c.remove());
  if (getQuickReplyMode() === 'off') return;
  const bubbles = thread.querySelectorAll(bubbleSel);
  const last = bubbles[bubbles.length - 1];
  if (!last) return;
  const opts = extractDecisionOptions(textOf(last));
  if (!opts) return;
  last.insertAdjacentHTML('beforeend', decisionChipsHtml(opts));
  last.querySelectorAll('.decision-chips .dchip').forEach((btn) => {
    btn.onclick = () => {
      if (btn.disabled) return;
      const o = opts[+btn.dataset.opt]; if (!o) return;
      thread.querySelectorAll('.decision-chips .dchip').forEach((b) => { b.disabled = true; });
      thread.querySelectorAll('.decision-chips').forEach((c) => c.classList.add('used'));
      send(o);
    };
  });
}

/** The ⚡ picker every chat shares: off | inline. (Build sessions add their sticky dock on top.) */
export function openQuickReplyPicker(onChange = () => {}) {
  const mode = getQuickReplyMode();
  const row = (id, label, sub, on) => `<button type="button" class="sb-pick ${on ? 'on' : ''}" data-qr="${id}"><strong>${label}</strong><span class="sub small muted" style="display:block;font-weight:400;margin-top:2px">${sub}</span></button>`;
  const s = sheet(`<h2>⚡ Quick replies</h2>
    <p class="sub muted" style="margin:0 0 10px;white-space:normal">One-tap answer chips when a reply ends with a real question and options (or a yes/no ask). A tap types that answer and sends it.</p>
    <div class="sb-pick-list">${row('off', 'Off', 'Never show chips (default)', mode === 'off')}${row('inline', 'On', 'Under the reply that asks', mode !== 'off')}</div>`);
  s.el.querySelectorAll('[data-qr]').forEach((b) => { b.onclick = () => { setQuickReplyMode(b.dataset.qr === 'off' ? 'off' : 'inline'); onChange(); s.close(); toast(b.dataset.qr === 'off' ? 'Quick replies off' : 'Quick replies on', 'ok'); }; });
}

const CSS = `
.decision-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.decision-chips.used { opacity: .55; pointer-events: none; }
.dchip { appearance: none; border: 1px solid var(--cl-line2, rgba(128,128,128,.4)); background: var(--cl-raise, transparent); color: var(--cl-text, inherit); border-radius: 99px; padding: 7px 12px; font: 600 13px/1.2 var(--cl-sans, system-ui); cursor: pointer; }
.dchip:hover { background: var(--cl-hover, rgba(128,128,128,.15)); }
.dchip:active { transform: scale(.98); }
`;
function injectCss() {
  if (document.getElementById('chat-quick-css')) return;
  const s = document.createElement('style'); s.id = 'chat-quick-css'; s.textContent = CSS; document.head.appendChild(s);
}
