// A fake Google for tests (slice 45, GS1): its own RS256 key pair and certs document, an ID-token minter, and a token
// endpoint that answers an authorization code (sign-in) and a refresh token (each tap's fresh ID token). Nothing here
// talks to Google: `fetchFn` (and `answer`, for a test that patches globalThis.fetch) answers only these fake URLs.
//
// Earlier slices' proofs (agent-tools scripts/ad1-proof.mjs, ad1-mm-proof.mjs, rc2-proof.mjs) copy today's Worker tests
// into `git archive` snapshots of Workers from BEFORE this slice, which still checked a Cloudflare Access JWT. So that
// those snapshots can still be driven, `env` also carries the old ACCESS_* names and `tapHeaders()` also carries an
// Access JWT signed by the same fake key. The Worker from this slice on reads neither (gateway-google.test.mjs proves a
// tap with the Access JWT alone is refused).
const enc = new TextEncoder();
const b64url = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64urlStr = (s) => b64url(enc.encode(s));
const rand = (n = 8) => crypto.randomUUID().replace(/-/g, '').slice(0, n);

export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

// The Worker's own sealer when this Worker has one (from slice 45 on); an older snapshot has none, and needs no cookie.
let W = {};
try { W = await import(new URL('../src/gateway-approvals.js', import.meta.url).href); } catch { W = {}; }

async function rsaPair() {
  return crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
}
async function sign(key, head, body) {
  const h = b64urlStr(JSON.stringify(head)); const b = b64urlStr(JSON.stringify(body));
  return `${h}.${b}.${b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${h}.${b}`)))}`;
}

export async function makeGoogle({ emails = 'lenny@example.test', clientId = `test-${rand()}.apps.googleusercontent.com` } = {}) {
  const pair = await rsaPair();
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'g-' + rand(), alg: 'RS256', use: 'sig' };
  const secret = 'fake-google-client-secret-' + rand(16);
  const signinKey = 'fake-signin-key-' + rand(32) + rand(32);
  const first = emails.split(',')[0].trim();
  const sub = '1' + String(Math.floor(Math.random() * 1e15)).padStart(15, '0');
  // the old Access team (only for pre-GS1 snapshots; see the header)
  const team = `lenny-test-${rand()}.cloudflareaccess.com`;
  const aud = 'aud-test-' + rand(12);
  const accessCerts = `https://${team}/cdn-cgi/access/certs`;
  const env = { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: secret, SIGNIN_KEY: signinKey, GATEWAY_APPROVER_EMAILS: emails, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud };
  const counts = { certs: 0, code: 0, refresh: 0, revoke: 0 };
  const revoked = [];
  const codes = new Map();     // code -> {email, sub, nonce, redirect_uri}
  const refresh = new Map();   // refresh token -> {email, sub}
  let refreshFails = null;     // 'invalid_grant' | 'down' | null

  /** A Google ID token; every claim can be bent for a refusal test. */
  async function idToken({ email = first, audience = clientId, issuer = 'https://accounts.google.com', expIn = 3600, iatIn = 0, key = pair.privateKey, kid = jwk.kid, alg = 'RS256', emailVerified = true, subject = sub, nonce, azp } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const body = { iss: issuer, azp: azp === undefined ? audience : azp, aud: audience, sub: subject, email, email_verified: emailVerified, iat: now + iatIn, exp: now + expIn, ...(nonce ? { nonce } : {}) };
    return sign(key, { alg, kid, typ: 'JWT' }, body);
  }
  /** This device's sign-in cookie value, sealed by the Worker's own sealer (null for a pre-GS1 snapshot). Case (eee):
   *  a session has an id (sid), a birth (born; bornAgo seconds back) and the generation it was born under (gen). */
  async function signinCookie({ subject = sub, email = first, rt = null, expIn = 90 * 86400, key = signinKey, sid = rand(32), bornAgo = 0, gen = 0 } = {}) {
    if (!W.sealSignin) return null;
    const now = Math.floor(Date.now() / 1000);
    const token = rt || ('1//fake-refresh-' + rand(24));
    refresh.set(token, { email, sub: subject });
    return W.sealSignin({ SIGNIN_KEY: key }, { v: 1, t: 'session', sid, born: now - bornAgo, gen, rt: token, sub: subject, email, iat: now, exp: now + expIn });
  }
  async function accessJwt() {
    const now = Math.floor(Date.now() / 1000);
    return sign(pair.privateKey, { alg: 'RS256', kid: jwk.kid, typ: 'JWT' }, { aud: [aud], email: first, exp: now + 3600, iat: now, nbf: now, iss: `https://${team}`, sub: 'test-sub', type: 'app' });
  }
  /** Everything a signed-in device sends with a tap (token + cookie); `{token, cookie}` bend either side. */
  async function tapHeaders({ token = {}, cookie = {}, omit = [] } = {}) {
    const h = {};
    if (!omit.includes('token')) h['X-Google-Id-Token'] = await idToken(token);
    const c = omit.includes('cookie') ? null : await signinCookie(cookie);
    if (c) h.Cookie = `ms_gtap=${c}`;
    if (!omit.includes('access')) h['Cf-Access-Jwt-Assertion'] = await accessJwt();
    return h;
  }
  async function otherKey() { return (await rsaPair()).privateKey; }
  /** The fake Google sign-in page's answer: a one-time code for this nonce and redirect URI. */
  function issueCode({ email = first, subject = sub, nonce, redirect_uri, withRefresh = true } = {}) {
    const code = '4/fake-code-' + rand(20);
    codes.set(code, { email, sub: subject, nonce, redirect_uri, withRefresh });
    return code;
  }
  const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
  /** Response for one of the fake URLs, or null for anything else. */
  async function answer(u, init = {}) {
    const url = String(typeof u === 'string' ? u : u.url);
    if (url === GOOGLE_CERTS_URL || url === accessCerts) { counts.certs++; return reply({ keys: [jwk] }); }
    if (url === GOOGLE_REVOKE_URL) {
      counts.revoke++;
      const tok = new URLSearchParams(String(init.body || '')).get('token');
      if (!tok || !refresh.has(tok)) return reply({ error: 'invalid_token' }, 400);
      refresh.delete(tok); revoked.push(tok);
      return reply({});
    }
    if (url !== GOOGLE_TOKEN_URL) return null;
    const f = new URLSearchParams(String(init.body || ''));
    if (f.get('client_id') !== clientId || f.get('client_secret') !== secret) return reply({ error: 'invalid_client' }, 401);
    if (f.get('grant_type') === 'authorization_code') {
      counts.code++;
      const c = codes.get(f.get('code')); codes.delete(f.get('code'));
      if (!c || c.redirect_uri !== f.get('redirect_uri')) return reply({ error: 'invalid_grant' }, 400);
      const out = { access_token: 'ya29.fake', expires_in: 3599, token_type: 'Bearer', scope: 'openid email', id_token: await idToken({ email: c.email, subject: c.sub, nonce: c.nonce }) };
      if (c.withRefresh) { out.refresh_token = '1//fake-refresh-' + rand(24); refresh.set(out.refresh_token, { email: c.email, sub: c.sub }); }
      return reply(out);
    }
    if (f.get('grant_type') === 'refresh_token') {
      counts.refresh++;
      if (refreshFails === 'down') return reply({ error: 'internal_failure' }, 500);
      const r = refresh.get(f.get('refresh_token'));
      if (!r || refreshFails === 'invalid_grant') return reply({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      return reply({ access_token: 'ya29.fake', expires_in: 3599, token_type: 'Bearer', scope: 'openid email', id_token: await idToken({ email: r.email, subject: r.sub }) });
    }
    return reply({ error: 'unsupported_grant_type' }, 400);
  }
  const fetchFn = async (u, init) => {
    const r = await answer(u, init);
    if (!r) throw new Error('unexpected fetch in test: ' + String(typeof u === 'string' ? u : u.url));
    return r;
  };
  /** Patch globalThis.fetch so the Worker's default fetcher reaches this fake (anything else is refused). -> restore() */
  function installFetch() {
    const real = globalThis.fetch;
    globalThis.fetch = async (u, init) => { const r = await answer(u, init); if (r) return r; throw new Error('test refused a fetch to ' + String(typeof u === 'string' ? u : u.url)); };
    return () => { globalThis.fetch = real; };
  }
  return {
    env, clientId, secret, sub, email: first, idToken, signinCookie, accessJwt, tapHeaders, otherKey, issueCode, answer, fetchFn, installFetch,
    counts, revoked, revoke: (rt) => refresh.delete(rt), failRefresh: (how) => { refreshFails = how; },
    // pre-GS1 snapshot names (makeAccess): jwt() = the Access JWT, certFetches()
    jwt: accessJwt, certFetches: () => counts.certs,
  };
}
