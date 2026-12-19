// Google sign-in for the Yes button (Agent Core slice 45, GS1; Lenny 2026-11-03: "dont like the cloudflare access
// login. i like the google sign in thats already on most of my stack").
//
// The Worker signs a gateway card only when the tap carries Lenny's Google sign-in. This module is the page's half:
//   - sign in ONCE per device: "Sign in with Google" asks the Worker for Google's page (POST /api/gateway/google/start,
//     the same "Lenny tools sign-in" client the Shelf and buildstory use), the whole app goes there and Google sends
//     it back to the route it was on; the Worker keeps the sign-in in an HttpOnly cookie for 90 days (the PWA keeps it
//     like any other cookie: nothing here stores a Google secret);
//   - every Yes and No then fetches a fresh Google ID token (POST /api/gateway/google/token, cached until a couple of
//     minutes before it expires) and sends it as X-Google-Id-Token; the Worker verifies it against Google before signing.
// If this device is not signed in (or Google ended the sign-in), the tap is NOT sent: the row reads back why, and the
// notice strip shows one "Sign in with Google" row. Nothing here can approve anything by itself.
//
// It wraps the authenticated `api` that app.js hands to gateway-cards.js (mountGatewayCards({ api: withGoogleTap(api) })),
// so the notice strip and the chat shell's Yes row both go through it without either module changing.
import { setNotices, clearNotices, currentNotice, stepNotice } from './notice-strip.js?v=1';

export const ID_TOKEN_HEADER = 'X-Google-Id-Token';
const TAP_RX = /^\/api\/gateway\/cards\/card_[0-9a-f]{24}\/(yes|no)$/;
const REFRESH_EARLY_S = 120;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export const NEEDS_SIGNIN = 'Your answer needs your Google sign-in on this device first. Tap "Sign in with Google" at the top, then answer again. Nothing was signed.';

let rawApi = null;
let cached = null;          // { token, exp, email }
let checked = false;        // looked once whether this device is signed in (only when a card is waiting)
let shownAt = 0;            // a new notice id per showing, so a closed row can come back when it is needed again
const loadTs = Date.now().toString(36);

/** One "Sign in with Google" row in the notice strip (phone and desk). */
function showSignin(reason) {
  shownAt++;
  const id = `gsi:${loadTs}:${shownAt}`;
  setNotices('google-signin', [{
    id,
    dismissLabel: 'Hide this on this device',
    dismissTitle: 'Hide this on this device. Your Yes still needs a Google sign-in.',
    html: `<div class="gw-card gsi-row" data-gsi-row>
      <span class="gw-nm" title="${esc(reason || '')}"><b>Google</b> · Sign in so your Yes counts<span class="gw-what">One sign-in on this device; every Yes then carries it.</span></span>
      <button type="button" class="gw-yes" data-gsi-start>Sign in with Google</button>
    </div>`,
    wire: (el) => {
      const b = el.querySelector('[data-gsi-start]');
      b?.addEventListener('click', () => { b.disabled = true; startGoogleSignin().catch(() => { b.disabled = false; }); });
    },
  }]);
  // bring it to the front: the card's own row then says to sign in first
  for (let n = 0; n < 20 && currentNotice() && currentNotice().id !== id; n++) stepNotice(1);
}
function hideSignin() { clearNotices('google-signin'); }

/** Leave for Google's sign-in page; Google brings the app back to the route it was on. */
export async function startGoogleSignin() {
  const r = await rawApi('/api/gateway/google/start', { method: 'POST', body: JSON.stringify({ next: location.hash || '#/sessions' }) });
  if (!r || !r.ok || typeof r.url !== 'string' || !r.url.startsWith('https://accounts.google.com/')) throw new Error((r && r.error) || 'Google sign-in is not available right now.');
  location.assign(r.url);
}

/** A Google ID token for this tap: { token } | { signin: true, reason } | { error } */
export async function googleIdToken({ fresh = false } = {}) {
  const now = Math.floor(Date.now() / 1000);
  if (!fresh && cached && cached.exp - REFRESH_EARLY_S > now) return { token: cached.token };
  cached = null;
  let r;
  try { r = await rawApi('/api/gateway/google/token', { method: 'POST', body: '{}' }); } catch (e) { return { error: `The Mothership did not answer (${e && e.message ? e.message : 'offline'}). Nothing was signed; try again.` }; }
  if (r && r.ok && typeof r.id_token === 'string') { cached = { token: r.id_token, exp: Number(r.exp) || now + 300, email: r.email }; hideSignin(); return { token: r.id_token }; }
  if (r && r.signin) return { signin: true, reason: r.error };
  return { error: (r && r.error) || 'Google sign-in did not answer. Nothing was signed; try again.' };
}

/** The address this device is signed in as (after a token was fetched), or null. */
export const signedInAs = () => (cached ? cached.email || null : null);

/** Wrap app.js's api(): a tap (POST .../yes|no) carries the Google ID token, or is not sent at all. */
export function withGoogleTap(api) {
  rawApi = api;
  return async function googleTapApi(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    if (!(method === 'POST' && TAP_RX.test(path))) {
      const r = await api(path, opts);
      // A card is waiting: look once whether this device can answer, so the sign-in row is up before he taps.
      if (!checked && path === '/api/gateway/cards' && r && Array.isArray(r.cards) && r.cards.some((c) => c.state === 'pending')) {
        checked = true;
        googleIdToken().then((id) => { if (id.signin) showSignin(id.reason); }).catch(() => {});
      }
      return r;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = await googleIdToken({ fresh: attempt > 0 });
      if (id.signin) { showSignin(id.reason); return { ok: false, signin: true, error: NEEDS_SIGNIN }; }
      if (!id.token) return { ok: false, error: id.error };
      const r = await api(path, { ...opts, headers: { ...(opts.headers || {}), [ID_TOKEN_HEADER]: id.token } });
      if (!(r && r.signin)) return r;
      cached = null;
      if (r.code !== 'expired') { showSignin(r.error); return { ...r, error: `${r.error} Tap "Sign in with Google" at the top, then answer again.` }; }
      // an ID token that expired in flight: one fresh token, one more try
    }
    showSignin();
    return { ok: false, signin: true, error: NEEDS_SIGNIN };
  };
}

/**
 * Sign this device out (case (eee)): Google forgets its lasting token and the Worker refuses the old cookie.
 * `everywhere: true` also signs out every other device (case (fff): needs this device's live sign-in and a fresh
 * Google token, so it sends one). There is no button for it yet; from the app's console:
 *   (await import('/js/google-tap.js?v=1')).signOutGoogle({ everywhere: true })
 */
export async function signOutGoogle({ everywhere = false } = {}) {
  if (!rawApi) throw new Error('google-tap is not mounted yet');
  const headers = {};
  if (everywhere) {
    const id = await googleIdToken({ fresh: true });
    if (!id.token) return { ok: false, error: id.error || 'Sign in with Google on this device first.' };
    headers[ID_TOKEN_HEADER] = id.token;
  }
  const r = await rawApi('/api/gateway/google/signout', { method: 'POST', headers, body: JSON.stringify({ everywhere: !!everywhere }) });
  cached = null; checked = false;
  return r;
}
