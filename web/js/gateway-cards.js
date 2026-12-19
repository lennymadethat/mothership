// Agent Core gateway cards (slice 34, HA1): when a Hub agent's hands on Workstation reach for something on the
// ask-first list, the gateway stops it and its card lands here, in the notice strip under the app bar (phone and
// desk alike), as ONE row with the card's own plain words and a "Yes, do it" button. The tap goes to
// POST /api/gateway/cards/<id>/yes with the hash of the card he is looking at; the Worker signs it, hands it back
// through the hub to the gateway, and answers with one plain sentence that this row then reads back to him
// ("Done: ...", "Not done: ...", "Signed, but not delivered yet ..."). No is a button too. Nothing here can make
// an approval: the key lives in the Worker, and the gateway on Workstation checks the signature.
// Slice 40 (AD1): a card raised from Workstation itself (the standing-rules card) is answered over the machine relay;
// its row reads "Signed and filed on Workstation: ..." once the bridge filed it. An answer that did not arrive
// ("Signed, not delivered yet; tap again", or a No the hub/Workstation has not heard) keeps ONE button on the row that
// re-sends the SAME answer: the Worker never signs twice.
import { setNotices } from './notice-strip.js?v=1';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const CSS = `
.gw-card { display: flex; align-items: center; gap: 6px; min-height: 52px; padding: 4px 6px; box-sizing: border-box; color: #e8edf5; font: 14px/1.3 'Inter', system-ui, sans-serif; }
.gw-nm { flex: 1; min-width: 0; color: #9fb0c6; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.gw-nm b { color: #fff; font-weight: 650; }
.gw-what { display: block; font-size: 12px; color: #7f8ea3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.gw-yes, .gw-no { flex: none; min-height: 40px; padding: 0 14px; border-radius: 20px; font: 700 14px/1 'Inter', system-ui, sans-serif; cursor: pointer; }
.gw-yes { border: 0; background: #3d7eff; color: #fff; }
.gw-no { border: 1px solid rgba(255,255,255,0.16); background: none; color: #c9d3e0; font-weight: 600; padding: 0 10px; }
.gw-yes:disabled, .gw-no:disabled { opacity: 0.6; cursor: default; }
.gw-said { flex: 1; min-width: 0; color: #e8edf5; }
.gw-said.ok { color: #57d9a3; }
.gw-said.bad { color: #ffb4a8; }
@media (max-width: 560px) { .gw-what { display: none; } }
`;

let apiFn = null;
let cards = [];
const said = new Map();   // card id -> {text, ok, retry} read back after a tap on this device
const GOOD = /^Done:|^No\.|^Signed and filed on /;
// The answer was recorded but did not arrive: offer the same answer again ('yes' | 'no'), else null.
const retryOf = (state, delivered) => (delivered === false && (state === 'approved' || state === 'denied') ? (state === 'approved' ? 'yes' : 'no') : null);
let timer = null;

function itemFor(c) {
  const back = said.get(c.id) || (c.readback && c.state !== 'pending' ? { text: c.readback, ok: GOOD.test(c.readback), retry: retryOf(c.state, c.delivery && c.delivery.delivered) } : null);
  if (back) {
    const again = back.retry && c.state !== 'expired' ? back.retry : null;
    return { id: `gw:${c.id}`,  // the same id as the ask, so the strip stays on this row when the answer arrives
       dismissLabel: 'Close this answer', dismissTitle: 'Close this answer',
       html: `<div class="gw-card" data-gw="${esc(c.id)}"><span class="gw-said ${back.ok ? 'ok' : 'bad'}" role="status"><b>${esc(c.who)}</b> · ${esc(back.text)}</span>${again ? `<button type="button" class="${again === 'yes' ? 'gw-yes' : 'gw-no'}" data-gw-again="${esc(again)}">Tap again</button>` : ''}</div>`,
       ...(again ? { wire: (el) => { el.querySelector('[data-gw-again]')?.addEventListener('click', () => answer(c, again, el)); } } : {}) };
  }
  if (c.state !== 'pending') return null;
  return {
    id: `gw:${c.id}`,
    dismissLabel: 'Hide this ask on this device; nothing is approved or refused',
    dismissTitle: 'Hide on this device. Nothing is approved or refused; it stays pending until it expires.',
    html: `<div class="gw-card" data-gw="${esc(c.id)}">
      <span class="gw-nm" title="${esc(c.whyNeeded)}"><b>${esc(c.who)}</b> · ${esc(c.proposedAction)}<span class="gw-what">${esc(c.title)}</span></span>
      <button type="button" class="gw-yes" data-gw-yes="${esc(c.id)}">Yes, do it</button>
      <button type="button" class="gw-no" data-gw-no="${esc(c.id)}">No</button>
    </div>`,
    wire: (el) => {
      el.querySelector('[data-gw-yes]')?.addEventListener('click', () => answer(c, 'yes', el));
      el.querySelector('[data-gw-no]')?.addEventListener('click', () => answer(c, 'no', el));
    },
  };
}

function paint() {
  setNotices('gateway', cards.map(itemFor).filter(Boolean));
  // The chat shell (chat-shell.js) shows the same asks inside the agent's own desk: it repaints on this.
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('gw-cards'));
}

/** Slice 41 (LK1): the chat shell's Yes-do-it row. The cards waiting on him for one agent, newest list, plus what a
 *  tap on this device already read back. `match(agentSlug)` says whether a card's agent is this desk's agent. */
export function gatewayCardsFor(match) {
  return cards.filter((c) => match(c.agent)).map((c) => ({ card: c, said: said.get(c.id) || null })).filter((x) => x.card.state === 'pending' || x.said);
}
/** The same answer the notice strip sends (one place signs, one place reads back): 'yes' or 'no'. */
export function answerGatewayCard(id, which, el) {
  const c = cards.find((x) => x.id === id);
  if (!c || (which !== 'yes' && which !== 'no')) return Promise.resolve(false);
  return answer(c, which, el).then(() => true);
}

async function answer(c, which, el) {
  el.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  let r;
  try {
    r = await apiFn(`/api/gateway/cards/${encodeURIComponent(c.id)}/${which}`, { method: 'POST', body: JSON.stringify({ hash: c.hash }) });
  } catch (e) {
    r = { ok: false, error: `The Mothership did not answer (${e && e.message ? e.message : 'offline'}). Nothing was signed; try again.` };
  }
  const text = r.readback || r.error || 'No answer.';
  said.set(c.id, { text, ok: !!r.ok && GOOD.test(text), retry: retryOf(r.state, r.delivered) });
  const i = cards.findIndex((x) => x.id === c.id);
  if (i >= 0) cards[i] = { ...cards[i], state: r.state || cards[i].state, readback: text };
  paint();
}

export async function refreshGatewayCards() {
  if (!apiFn) return;
  try {
    const r = await apiFn('/api/gateway/cards');
    if (r && Array.isArray(r.cards)) { cards = r.cards; paint(); }
  } catch { /* offline or signed out: keep what is on screen */ }
}

/** Mount once. `api(path, opts)` is app.js's authenticated fetch. */
export function mountGatewayCards({ api, everyMs = 20000 } = {}) {
  if (apiFn) return;
  apiFn = api;
  if (!document.getElementById('gwCardsCss')) {
    const st = document.createElement('style'); st.id = 'gwCardsCss'; st.textContent = CSS; document.head.appendChild(st);
  }
  refreshGatewayCards();
  timer = setInterval(() => { if (document.visibilityState !== 'hidden') refreshGatewayCards(); }, everyMs);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshGatewayCards(); });
}
