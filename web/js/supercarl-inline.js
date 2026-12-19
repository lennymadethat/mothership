import { ownProposal } from './supercarl-proposal.js';
import { decisionFromFrame } from './supercarl-events.js?v=305';
import { isEligibleForProceed } from './supercarl-store.js?v=306';
// A session's request for Lenny's OK, drawn as a button card where it sits in
// the chat (Lenny 2026-10-14: "clickable buttons ... instead of going into the
// chat", like the Agent Hub's decision cards).
//
// The words of a reply are data. The card only offers "Yes, do it" for a
// request the CARL inbox already holds from the bridge's own completion event;
// the tap goes through the inbox's own proceed (same receipt, same retry key,
// same one-send guard). A block in a reply the inbox never saw shows the
// request with no button and says so.

const bindings = new Map();
let publishSource = null;
const TOKEN = (i) => `SCDECISIONCARD${i}X`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Pull every well-formed block out of a reply before markdown sees it. A block
// that is not valid JSON with a proposedAction stays in the text as it was, so
// nothing a session wrote is hidden.
export function liftDecisions(text, source = null) {
  const renderedText = String(text).replace(/\r\n/g, '\n');
  const proposal = source && ownProposal(renderedText);
  if (!proposal || !source.machine || !source.sessionId || (source.sourceId == null)) return {text, cards:[]};
  const sourceText = source.sourceText || text;
  let token = [...bindings].find(([,b]) => b.machine === source.machine && b.sessionId === source.sessionId && b.sourceId === source.sourceId && b.sourceText === sourceText)?.[0];
  if (!token) {
    token = crypto.randomUUID();
    bindings.set(token, {...source, sourceText, action:proposal.action, why:proposal.why});
    if (bindings.size > 2000) bindings.delete(bindings.keys().next().value);
  }
  publishSource?.(bindings.get(token));
  return {text: renderedText.replace(proposal.whole, TOKEN(0)), cards:[{action:proposal.action,why:proposal.why,token}]};
}

export function cardHtml({ action, why, token }) {
  return `<div class="sc-inline" data-sc-token="${esc(token)}" data-sc-action="${esc(action)}">`
    + `<div class="sc-inline-h">Waiting for your OK</div>`
    + `<div class="sc-inline-a">${esc(action)}</div>`
    + (why ? `<div class="sc-inline-w">${esc(why)}</div>` : '')
    + `<div class="sc-inline-row"><button type="button" class="sc-inline-yes" data-sc-yes hidden>Yes, do it</button>`
    + `<button type="button" class="sc-inline-dis" data-sc-dis hidden title="Dismiss on every device. Nothing is sent; it is not a yes.">Dismiss</button>`
    + `<span class="sc-inline-st"></span><button type="button" class="sc-inline-dis sc-inline-undo" data-sc-undo hidden>Undo</button></div>`
    + `</div>`;
}

// Put the cards back where their blocks were, after markdown and the sanitiser.
export function placeDecisions(html, cards) {
  return String(html).replace(/(?:<p>\s*)?SCDECISIONCARD(\d+)X(?:\s*<\/p>)?/g, (m, i) => (cards[+i] ? cardHtml(cards[+i]) : ''));
}

const CSS = `
.sc-inline { margin: 12px 0 4px; padding: 12px 14px; border-radius: 10px; background: rgba(61,126,255,.08); border: 1px solid rgba(91,157,255,.35); font-family: 'Inter', system-ui, sans-serif; white-space: normal; }
.sc-inline-h { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #8cc8ff; }
.sc-inline-a { margin-top: 4px; font-size: 15.5px; font-weight: 600; line-height: 1.35; color: #fff; overflow-wrap: anywhere; }
.sc-inline-w { margin-top: 2px; font-size: 13.5px; line-height: 1.45; color: #9fb0c6; overflow-wrap: anywhere; }
.sc-inline-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin-top: 10px; }
.sc-inline-yes { min-height: 42px; padding: 0 18px; border-radius: 8px; border: 1px solid #3d7eff; background: #3d7eff; color: #fff; font: 600 14px/1 'Inter', system-ui, sans-serif; cursor: pointer; }
.sc-inline-yes:hover { background: #5590ff; }
.sc-inline-yes:disabled { opacity: .55; cursor: default; }
.sc-inline-dis { min-height: 42px; padding: 0 16px; border-radius: 8px; border: 1px solid rgba(255,255,255,.22); background: none; color: #c9d3e0; font: 600 14px/1 'Inter', system-ui, sans-serif; cursor: pointer; }
.sc-inline-dis:hover { background: rgba(255,255,255,.08); color: #fff; }
.sc-inline-dis:disabled { opacity: .55; cursor: default; }
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-dis { color: #3a3f46; border-color: rgba(0,0,0,.22); }
:is([data-cs-light], .chat[data-mu-light]) .sc-inline-undo { color: #1f5fd6; border-color: rgba(31,95,214,.45); }
.sc-inline-undo { min-height: 36px; padding: 0 12px; color: #8cc8ff; border-color: rgba(140,200,255,.45); }
.sc-inline-st { font-size: 13px; line-height: 1.4; color: #9fb0c6; }
.sc-inline-st.ok { color: #57d9a3; }
.sc-inline-st.err { color: #ff8a8a; }
/* Aloud chat mode tucks the reply behind "Detail"; the card stays in view. */
.pe-cards { display: none; }
.aloud-chat .msg.ai.pe-collapsed:not(.pe-open) > .pe-cards { display: block; order: 3; }
`;

// Exact authenticated reply binding; identical action words elsewhere cannot
// select a different request or recipient.
function findItem(inbox, card) {
  const bound = bindings.get(card?.dataset.scToken);
  if (!bound) return null;
  return (inbox?.getStore?.().getSnapshot?.().items || []).find(it =>
    it.machine === bound.machine && it.sessionId === bound.sessionId &&
    ((it.sourceText === bound.sourceText && it.sourceId === bound.sourceId) || (it.receiptAccepted && it.latestSource?.text === bound.sourceText && it.latestSource?.sourceId === bound.sourceId)) &&
    it.proposedAction === bound.action && it.whyNeeded === bound.why) || null;
}

const SENT = { sent: 'Sent. It has your OK.', queued: 'Queued. It gets your OK when its current reply ends.', saved: 'Already sent earlier.', resolved: 'Done.' };

// Still waiting on him (pending, put off with Later, or a send that failed): Dismiss is offered.
const WAITING = new Set(['pending', 'dismissed', 'failed']);

function paintCard(card, inbox) {
  const btn = card.querySelector('[data-sc-yes]');
  const st = card.querySelector('.sc-inline-st');
  if (!btn || !st) return;
  const it = findItem(inbox, card);
  // An old reply can outlive its approval. Once the shared inbox has no live
  // matching request, the card itself is gone, including its stale red dot.
  const checked = inbox?.getStore?.().getSnapshot?.().lastSync?.ok;
  if ((!it && checked) || (it && ['answered', 'queued', 'sent', 'saved', 'resolved', 'expired', 'stale', 'cleared'].includes(it.status))) { card.remove(); return; }
  const dis = card.querySelector('[data-sc-dis]');
  const undo = card.querySelector('[data-sc-undo]');
  if (dis) { dis.hidden = !(it && it.hasStructuredAction && WAITING.has(it.status)); dis.disabled = false; }
  if (undo) { undo.hidden = !(it && it.status === 'cleared'); undo.disabled = false; }
  const head = card.querySelector('.sc-inline-h');
  if (head) head.textContent = !it ? 'Waiting for your OK' : it.status === 'cleared' ? 'Dismissed' : it.status === 'answered' ? 'Answered' : it.status === 'expired' ? 'No longer waiting' : 'Waiting for your OK';
  let show = false; let words = ''; let cls = '';
  if (!it) words = 'No current approval is bound to this reply. Check the Session inbox for its original request or replacement.';
  else if (it.status === 'submitting') { show = true; btn.disabled = true; btn.textContent = 'Sending…'; }
  else if (SENT[it.status]) { words = `✓ ${SENT[it.status]}`; cls = 'ok'; }
  else if (it.status === 'cleared') words = `Dismissed. Nothing was sent and it was not approved.${it.clearNote ? ` ${it.clearNote}` : ''}`;
  else if (it.status === 'answered') { words = it.answered && it.answered.there ? `You answered it ${it.answered.by === 'terminal' ? 'in its terminal' : 'in the chat'}. Nothing was sent from here.` : '✓ Answered.'; cls = it.answered && it.answered.there ? '' : 'ok'; }
  else if (it.status === 'expired') words = `No longer waiting: ${it.error || 'it expired'}. Nothing was sent.`;
  else if (it.status === 'stale') { words = it.error || 'This request was replaced by a newer one.'; cls = 'err'; }
  else if (it.unreachable) { words = `${it.unreachable.replace(/^c/, 'C')}. Nothing was sent.`; cls = 'err'; }
  else if (it.status === 'failed') { show = isEligibleForProceed(it); words = `Not sent: ${it.error || 'the bridge refused it'}. Tap again to retry.`; cls = 'err'; }
  else show = isEligibleForProceed(it); // pending, or put off with ✕
  if (show && it.status !== 'submitting') { btn.disabled = false; btn.textContent = 'Yes, do it'; }
  btn.hidden = !show;
  st.textContent = words;
  st.className = `sc-inline-st${cls ? ` ${cls}` : ''}`;
}

// A session reply in Aloud chat mode is collapsed behind its "Detail" pill.
// Its request card is copied out under the summary, so the button is never
// hidden; opening Detail shows the original in place instead.
function liftIntoRow(row, inbox) {
  if (!row || row.querySelector(':scope > .pe-cards')) return;
  const cards = row.querySelectorAll(':scope > .bubble .sc-inline');
  if (!cards.length) return;
  const box = document.createElement('div');
  box.className = 'pe-cards';
  cards.forEach((c) => box.appendChild(c.cloneNode(true)));
  row.appendChild(box);
  paintInlineDecisions(inbox, box);
}

export function paintInlineDecisions(inbox, root = document) {
  root.querySelectorAll?.('.sc-inline').forEach((c) => paintCard(c, inbox));
}

export function wireInlineDecisions({ inbox, state }) {
  const seen = new Set();
  publishSource = source => {
    const identity = JSON.stringify([source.machine,source.sessionId,source.sourceId,source.sourceText]);
    if (seen.has(identity)) return;
    seen.add(identity);
    decisionFromFrame({type:'claude.event', key:source.sessionId, machine:source.machine, origin:source.origin,
      ev:{kind:'done',text:source.sourceText,sourceId:source.sourceId,ts:source.at,ok:true}}, state.sessions, source.machine)
      .then(event => { if (event && state.machine === source.machine) { inbox.ingest({...event, interrupt:false}); paintInlineDecisions(inbox); } }).catch(() => {});
  };
  if (!document.getElementById('supercarl-inline-css')) {
    const s = document.createElement('style');
    s.id = 'supercarl-inline-css';
    s.textContent = CSS;
    document.head.appendChild(s);
  }
  document.addEventListener('click', async (e) => {
    const db = e.target.closest?.('[data-sc-dis], [data-sc-undo]');
    if (db) {
      const card = db.closest('.sc-inline');
      const it = card && findItem(inbox, card);
      if (!it) { paintCard(card, inbox); return; }
      db.disabled = true;
      if (db.hasAttribute('data-sc-undo')) await inbox.undoDismiss(it); else await inbox.dismissItem(it);
      paintInlineDecisions(inbox);
      return;
    }
    const btn = e.target.closest?.('[data-sc-yes]');
    if (!btn) return;
    const card = btn.closest('.sc-inline');
    const it = card && findItem(inbox, card);
    if (!it) { paintCard(card, inbox); return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    await inbox.yes(it);
    paintInlineDecisions(inbox);
  });
  // Chats redraw their replies; a card that appears is painted with what the
  // inbox knows. Only added nodes that carry a card are looked at.
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType !== 1 || n.classList.contains('pe-cards')) continue;
      if (n.matches('.pe-wrap, .pe-text')) { liftIntoRow(n.parentElement, inbox); continue; }
      const cards = n.matches('.sc-inline') ? [n] : [...n.querySelectorAll('.sc-inline')];
      for (const c of cards) {
        paintCard(c, inbox);
        const row = c.closest('.msg.ai');
        if (row && row.classList.contains('pe-collapsed')) liftIntoRow(row, inbox);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  // The popup redraws whenever a request's state changes (sent, queued,
  // failed): the cards in the chat follow it.
  const host = document.getElementById('noticeStrip');   // 2026-10-23: the popup lives in the notice strip
  if (host) new MutationObserver(() => paintInlineDecisions(inbox)).observe(host, { childList: true, subtree: true });
  window.addEventListener('storage', () => paintInlineDecisions(inbox));
  document.addEventListener('supercarl:updated', () => paintInlineDecisions(inbox));
}
