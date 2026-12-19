'use strict';
// CARL's close (2026-10-22, Lenny: "I want CARL to be able to close sessions").
//
// Until now fleet.close was refused for the operator caller always (D3). This
// module is the ONE operator path the verb table opens instead, with its own
// rules. Lenny's phone and desktop keep the old path (lib/fleet/close.js via
// the needsSaid verifier) untouched.
//
// Who CARL may close:
//   - his OWN worker (lib/fleet/carl-workers.js: a card or bg worker he
//     spawned through the door) — no words from Lenny needed;
//   - any other session ONLY with a saidId that is Lenny's NEWEST desk
//     message (phone, desktop or Telegram, at most 10 min old) naming it and
//     saying to close it (the desk verifier, latestOnly).
// Never, whatever the words:
//   - a busy session, or one that is not at an idle prompt (close.js's
//     allow-list for native sessions; a card that is running for cards);
//   - a session Lenny is working in: an interactive terminal session active
//     in the last RECENT_MS (5 min); a card he typed into in that time (his
//     own words — CARL's turns are marked source 'carl'), CARL's cards too;
//   - CARL himself, agent-bridge peers, the desktop app, this bridge
//     (close.js refuses those by name).
// Wrap first:
//   - a native session must already be saved by fleet_wrap (nothing said
//     since); the close never starts a harvest inside the door call;
//   - a card is wrapped by this module: the first call starts the card's
//     wrap-it-up turn and answers partial; a later call (new opId) archives
//     the card once the wrap is proven saved on disk and nothing was said since.
//   - skipWrap only when the SAME clause of Lenny's verified message that
//     names the target and says close also says not to wrap ("close X without
//     wrapping"). "close A without wrapping, close B" never skips B's wrap; a
//     skip said in its own clause ("close X, no wrap") does not count either
//     (fail safe: X is wrapped).
// A card close ARCHIVES the card (reversible: Unarchive on the phone); it
// never deletes. Every call needs a reason; every outcome — done, partial,
// refused — is a row in the action log with who asked (carl / lenny) and why.

const RECENT_MS = 5 * 60_000;
const SKIP_WRAP_RE = /\b(?:no|without|skip|skipping|don['’]?t|do not|never)\s+(?:the\s+|a\s+)?wrap(?:ping|ped|\s+it(?:\s+up)?|\s+up)?\b/i;
const CARD_PREFIX = 'card:';

const msg = (e) => (e && e.message ? e.message : String(e));
const minsAgo = (ms) => `${Math.max(0, Math.round(ms / 60_000))} min ago`;

function createOperatorCloser({
  closer, cards, carlWorkers, consent, resolve, oplog,
  now = Date.now, recentMs = RECENT_MS, log = () => {},
} = {}) {
  const refused = (reason, extra = {}) => ({ ok: false, status: 'refused', reason, ...extra });

  // A refusal decided before any receipt exists still leaves a row.
  function refuseLogged(p, reason, extra = {}) {
    if (oplog && typeof oplog.finding === 'function') {
      try {
        oplog.finding({
          type: 'refusal', verb: 'fleet.close', caller: 'operator', reason,
          args: { key: p.key || null, sessionId: p.sessionId || null, name: p.name || null, saidId: p.saidId || null, why: p.reason ? String(p.reason).slice(0, 300) : null },
        });
      } catch { /* the refusal stands */ }
    }
    return refused(reason, extra);
  }

  // -> {kind:'card', card} | {kind:'native', row} | {refusal}
  async function targetOf(p) {
    let key = p.key ? String(p.key) : null;
    if (!key && typeof p.sessionId === 'string' && p.sessionId.startsWith(CARD_PREFIX)) key = p.sessionId.slice(CARD_PREFIX.length);
    if (key) {
      const c = cards && typeof cards.get === 'function' ? cards.get(key) : null;
      return c ? { kind: 'card', card: c } : { refusal: `unknown card ${key}` };
    }
    if (!p.sessionId && !p.name) return { refusal: 'say which session: key (a card), sessionId or name' };
    let native = null;
    try { native = typeof resolve === 'function' ? await resolve({ sessionId: p.sessionId, name: p.name }) : null; } catch (e) { native = { ok: false, reason: msg(e) }; }
    const cardHits = p.name && cards && typeof cards.findByName === 'function' ? cards.findByName(String(p.name)) : [];
    if (native && native.ok && cardHits.length) return { refusal: `name ambiguous: "${p.name}" is a session and a card (${cardHits.join(', ')}) — pass key or sessionId` };
    if (native && native.ok) return { kind: 'native', row: native.row };
    if (cardHits.length === 1) return targetOf({ key: cardHits[0] });
    if (cardHits.length > 1) return { refusal: `name ambiguous: ${cardHits.length} cards are "${p.name}" (${cardHits.join(', ')}) — pass key` };
    return { refusal: (native && native.reason) || `unknown session ${p.sessionId || p.name}` };
  }

  // Lenny's words, newest message only. -> {ok, saidId, text} | {ok:false, reason}
  async function lennySaid(p, names) {
    if (typeof p.saidId !== 'string' || !p.saidId.trim()) return { ok: false, reason: "no Lenny receipt: this session is not one you spawned, so it needs his newest desk message naming it (desk_receipt finds it; pass its saidId)" };
    if (!consent || typeof consent.verify !== 'function') return { ok: false, reason: 'the desk verifier is not running' };
    let last = null;
    for (const params of names) {
      let v;
      try { v = await consent.verify({ verb: 'fleet.close', params: { ...params, saidId: p.saidId, latestOnly: true } }); } catch (e) { v = { ok: false, reason: `the verifier threw: ${msg(e)}` }; }
      if (v && v.ok) return v;
      last = v;
    }
    return { ok: false, reason: (last && last.reason) || 'consent not verified' };
  }

  async function markUsed(p, params, result) {
    if (!p.saidId || !consent || typeof consent.markUsed !== 'function') return;
    try { await consent.markUsed({ verb: 'fleet.close', params: { ...params, saidId: p.saidId }, result }); } catch { /* the close stands */ }
  }

  /* -------------------------------------------------------------- cards --- */

  async function closeCard(p, c, ctx) {
    const label = c.name || c.key;
    if (c.archived) return refused(`${label} is already closed (archived)`);
    if (c.busy) return { ...refused(`busy: ${label} is mid-turn — wait for its turn to end (fleet_await or fleet_peek), then close it`), status: 'busy' };
    // His own words on the card are the signal; on a card that is not CARL's,
    // any use (lastUsed) counts too.
    const lennyAt = Math.max(Number(c.lastLennyTs) || 0, ctx.carl ? 0 : Number(c.lastUsed) || 0);
    if (lennyAt && now() - lennyAt < recentMs) {
      return refused(`Lenny is working in ${label} (last used ${minsAgo(now() - lennyAt)}): not closed — ask him again in a few minutes`);
    }
    if (!ctx.skipWrap) {
      const v = c.wrapVerdict || null;
      const lastTalk = Number(c.lastTalkTs) || 0;
      const current = v && Number(v.at) >= lastTalk;
      if (c.wrapState === 'wrapping') return { ok: true, status: 'partial', reason: `${label} is still wrapping to the vault — call fleet_close again (a new opId) when fleet_peek shows it finished; nothing was closed`, key: c.key, wrapping: true };
      if (current && c.wrapState === 'error') return refused(`the wrap of ${label} did not save (${v.reason || c.wrapError || 'no reason given'}) — not closed; tell Lenny (he can say "close ${label} without wrapping")`, { key: c.key });
      if (!(current && c.wrapState === 'done' && (v.state === 'saved' || v.state === 'empty'))) {
        let w;
        try { w = await cards.startWrap(c.key); } catch (e) { w = { error: msg(e) }; }
        if (!w || w.error) return { ok: false, status: 'error', reason: `the wrap of ${label} did not start: ${(w && w.error) || 'no answer'} — nothing was closed`, key: c.key };
        return { ok: true, status: 'partial', reason: `wrapping ${label} to the vault now (one turn on that card); call fleet_close again with a new opId once it finishes — nothing was closed yet`, key: c.key, wrapping: true };
      }
    }
    let a;
    try { a = await cards.archive(c.key); } catch (e) { a = { error: msg(e) }; }
    if (!a || a.error || a.ok === false) return { ok: false, status: 'error', reason: `archive failed: ${(a && (a.error || a.reason)) || 'no answer'}`, key: c.key };
    log(`[fleet.close] CARL archived card ${c.key} (asked by ${ctx.askedBy}; ${ctx.skipWrap ? 'no wrap, on Lenny\'s word' : 'wrapped first'})`);
    if (ctx.carl && carlWorkers) { try { carlWorkers.markClosed({ lane: 'card', key: c.key }, { how: 'archived' }); } catch { /* the close stands */ } }
    return {
      ok: true, status: 'done', reason: null, key: c.key, name: c.name || null, closed: 'archived',
      undo: 'reversible: Unarchive on the phone brings the card back', wrapped: ctx.skipWrap ? 'skipped on Lenny\'s word' : (c.wrapVerdict && c.wrapVerdict.artifacts) || [],
    };
  }

  /* ------------------------------------------------------------- native --- */

  async function closeNative(p, row, ctx) {
    const label = row.name || row.short || String(row.sessionId).slice(0, 8);
    if (row.interactive === true && row.idleMin != null && row.idleMin * 60_000 < recentMs) {
      return refuseLogged(p, `Lenny is working in ${label} (an interactive session, active ${row.idleMin} min ago): not closed — ask him again in a few minutes`);
    }
    if (!closer || typeof closer.close !== 'function') return refuseLogged(p, 'the closer (lib/fleet/close.js) is not running');
    const r = await closer.close({
      sessionId: row.sessionId, saidId: p.saidId || null, opId: p.opId, caller: 'operator',
      requireSaved: !ctx.skipWrap, skipHarvest: ctx.skipWrap, askedBy: ctx.askedBy, reason: p.reason,
    });
    if (r && (r.killed || r.status === 'done')) {
      await markUsed(p, { sessionId: row.sessionId, name: row.name || null }, r);
      if (ctx.carl && carlWorkers) { try { carlWorkers.markClosed({ lane: 'bg', sessionId: row.sessionId }, { how: 'killed' }); } catch { /* the close stands */ } }
    }
    return r;
  }

  // The words that may name a card in Lenny's message: its display name only
  // when no other live card or session carries that name (else "close rir
  // desk" could mean the other one); its key always.
  async function cardNames(card) {
    const out = [];
    const nm = card.name && card.name !== card.key ? card.name : null;
    if (nm) {
      const cardHits = cards && typeof cards.findByName === 'function' ? cards.findByName(nm).filter((k) => k !== card.key) : [];
      let native = null;
      try { native = typeof resolve === 'function' ? await resolve({ name: nm }) : null; } catch { native = { ok: true }; }   // unread: treat as taken
      const nativeTaken = !!(native && (native.ok || /ambiguous/i.test(String(native.reason || ''))));
      if (!cardHits.length && !nativeTaken) out.push({ name: nm });
    }
    out.push({ name: card.key });
    return out;
  }

  /* -------------------------------------------------------------- close --- */

  async function close(p = {}) {
    if (typeof p.opId !== 'string' || !p.opId.trim()) return refuseLogged(p, 'opId required (a repeat returns the first receipt)');
    if (typeof p.reason !== 'string' || !p.reason.trim()) return refuseLogged(p, 'reason required: say in a few words why this session should close (it goes in the log)');
    const t = await targetOf(p);
    if (t.refusal) return refuseLogged(p, t.refusal);

    const carl = !!(carlWorkers && (t.kind === 'card'
      ? carlWorkers.owns({ lane: 'card', key: t.card.key })
      : carlWorkers.owns({ lane: 'bg', sessionId: t.row.sessionId })));
    const wantSkip = p.skipWrap === true;
    let said = null;
    if (!carl || wantSkip || p.saidId) {
      const names = t.kind === 'card' ? await cardNames(t.card) : [{ sessionId: t.row.sessionId, name: t.row.name || undefined }];
      said = await lennySaid(p, names);
      if (!said.ok && (!carl || wantSkip)) {
        return refuseLogged(p, wantSkip && carl
          ? `skipWrap needs Lenny's own words: ${said.reason}`
          : `${said.reason}`);
      }
      if (!said.ok) said = null;   // CARL's own worker: a bad saidId is just ignored
    }
    if (wantSkip && !(said && SKIP_WRAP_RE.test(String(said.clause || '')))) {
      return refuseLogged(p, "skipWrap refused: the part of Lenny's message that closes this session does not say not to wrap (e.g. \"close it without wrapping\") — wrap it first");
    }
    const ctx = { carl, skipWrap: wantSkip, askedBy: said ? 'lenny' : 'carl' };
    const pp = said ? p : { ...p, saidId: null };

    if (t.kind === 'native') return closeNative(pp, t.row, ctx);

    if (!oplog || typeof oplog.act !== 'function') return refuseLogged(p, 'the action log is not wired: no close without a receipt');
    return oplog.act({
      verb: 'fleet.close', caller: 'operator', sessionId: `${CARD_PREFIX}${t.card.key}`, nonce: p.opId,
      args: { key: t.card.key, name: t.card.name || null, saidId: pp.saidId || null, askedBy: ctx.askedBy, why: String(p.reason).slice(0, 300), skipWrap: wantSkip, carlOwned: carl },
    }, async () => {
      const r = await closeCard(pp, t.card, ctx);
      if (r && r.status === 'done') await markUsed(pp, { name: t.card.name || t.card.key }, r);
      return r;
    });
  }

  return { close };
}

module.exports = { createOperatorCloser, SKIP_WRAP_RE, RECENT_MS };
