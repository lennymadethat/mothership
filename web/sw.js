/* Mothership service worker â€” app-shell cache + payload-free push */
const VERSION = 'ms-v432';
const SC_STATE = 'ms-supercarl-state-v1';
const SHELL = [
  '/js/views/rico-workspace.js?v=3',
  '/js/brief-freshness.js?v=1',
  '/js/gateway-cards.js?v=3', '/js/google-tap.js?v=1',
  '/js/chat-shell.js?v=7', '/js/shell-memory.js?v=1',
  '/js/usage-allowance.js?v=1',
  '/js/session-context.js',
  '/js/shared-ladders.js?v=2',
  '/js/views/agent-stack.js?v=7',
  '/js/core-data.js', '/js/registry.js?v=1', '/js/agent-panels.js?v=4', '/js/views/all-agents.js?v=8', '/js/views/schedule.js?v=1',
  '/js/views/contentAgent.js?v=13', '/js/views/chief.js?v=13', '/js/agent-desk.js?v=27', '/css/chat-media.css?v=3',
  '/js/ladder-picker.js?v=3',
  '/js/supercarl-inbox.js?v=311', '/js/supercarl-inline.js?v=306', '/js/supercarl-store.js?v=306', '/js/supercarl-events.js?v=305',
  '/js/chat-media.js', '/css/chat-media.css?v=1', '/js/chat-rich.js?v=3', '/js/chat-quick.js?v=1', '/js/chat-modes.js?v=1', '/js/chat-recall.js?v=1',
  '/', '/manifest.json',
  '/css/app.css', '/css/app.css?v=159',
  '/img/providers/chatgpt-dark.jpg', '/js/provider-marks.js?v=4', '/js/board-provider.js?v=2', '/js/composer-draft.js?v=2', '/js/supercarl-proposal.js',
  '/js/app.js', '/js/decision-notifications.js?v=1', '/js/brief-fx.js', '/js/brief-fx.js?v=3', '/js/views/brief.js', '/js/views/brief.js?v=12',
  '/js/kokoro-reader.js?v=2', '/js/aloud-core.js?v=28', '/js/views/aloud.js?v=10', '/js/aloud-dock.js?v=5', '/js/aloud-chat.js?v=8',
  '/js/aloud-mini.js?v=8', '/js/notice-strip.js?v=1', '/js/voice-rate.js?v=1', '/js/views/sessions.js?v=332', '/js/views/files.js', '/js/views/fleet.js',
  '/js/views/machine.js?v=5', '/js/views/operator.js?v=313', '/js/views/talk.js?v=331', '/js/carl-telegram.js?v=1', '/js/carl-orb.js?v=6', '/js/views/fieldagent.js?v=36', '/js/chat-skin.js?v=8', '/js/chat-themes.js?v=3', '/js/chat-look.js?v=8', '/js/theme-editor.js?v=2', '/js/carl-energy-orb.js?v=1', '/js/agent-avatar.js?v=5',
  '/js/carl-desk.js?v=321', '/js/views/history.js',
  '/js/views/settings.js', '/js/views/settings.js?v=126', '/js/views/harvest.js?v=125', '/js/views/ingest.js?v=8', '/js/views/work-ingest.js?v=1', '/js/views/library.js',
  '/js/views/more.js', '/js/views/more.js?v=19', '/js/views/ladder-control.js?v=2', '/js/views/mission-control.js?v=11', '/js/views/agents.js', '/js/views/agents.js?v=20', '/js/views/usage.js', '/js/views/usage.js?v=4', '/js/usage-prices.js?v=1', '/js/views/costs.js',
  '/js/views/costs.js?v=2', '/js/views/admin-sessions.js?v=1', '/js/views/coach.js', '/js/views/coach.js?v=19', '/js/views/keeper.js?v=22', '/js/views/ops.js?v=20',
  '/js/views/Inventory.js?v=17', '/js/views/dealAgent.js?v=7', '/js/views/jc.js?v=7', '/js/views/podcast.js', '/js/views/triage.js', '/js/views/templates.js', '/js/views/morning.js', '/js/views/morning.js?v=109',
  '/js/views/dotmap.js', '/js/views/carl.js?v=9',
  '/vendor/marked.min.js',
  '/icons/icon-192.png', '/icons/icon-512.png', '/img/mothership-logo-sm.png',
  ];

/* Cache the shell WITHOUT letting one bad url brick the install.
 *
 * `cache.addAll` is all-or-nothing: one entry that 404s, or merely REDIRECTS,
 * rejects the whole promise, `skipWaiting()` never runs, and the old worker
 * stays in charge serving a stale mix of files. It looks like the app is
 * "sometimes broken" rather than like a failed deploy, and nothing reports it.
 *
 * That is exactly what happened: `/brief.html` was added to SHELL at ms-v150 and
 * Cloudflare canonicalises `.html` away with a 307 (the same trap written up in
 * methodology/cf-pages-html-extension-308.md). Every version bump from v150 to
 * v157 silently failed to install.
 *
 * So: cache entries individually, keep whatever succeeds, and report what did
 * not. A missing shell entry costs one network fetch â€” the fetch handler is
 * network-first anyway. A failed INSTALL costs every fix in the deploy.
 */
self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    const failed = [];
    await Promise.all(SHELL.map(async (u) => {
      try {
        // redirect:'follow' resolves the .html canonicalisation, and putting the
        // FINAL response (not a redirect) is what Cache.put will accept.
        const res = await fetch(new Request(u, { redirect: 'follow' }));
        if (!res.ok) { failed.push(res.status + ' ' + u); return; }
        await c.put(u, res);
      } catch (err) { failed.push('ERR ' + u); }
    }));
    if (failed.length) console.warn('[sw] ' + VERSION + ' shell misses (install still OK):', failed);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== SC_STATE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  // network-first: always try to show the freshest deploy, fall back to cache offline
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) caches.open(VERSION).then((c) => c.put(e.request, res.clone()));
      return res;
    }).catch(() => caches.match(e.request))
  );
});

// Payload-free push (the wire carries nothing): on arrival, fetch the recorded
// notifications and show the real content.
// Bridge tags â†’ deep-link to that chat:
//   claude-<key>  finished/failed run
//   roll-<key>    forever-chat rollover
//   beam-<key>    terminal beam aboard
//   handoff-<key> LLM wall handoff (Claudeâ†’Grok etc.)  â€” residual fix: was missing
//   reprime-<key> stale-resume re-prime retry
//   sc-<source>   a SuperCARL notice (2026-10-15): it carries its own deep link
//                 (sc.path), its kind and, for a decision, a Proceed action.
const sessionUrlFromTag = (tag) => {
  if (tag === 'plh-content') return '/#/contentAgent';
  if (tag === 'plh-chief') return '/#/chief';
  if (tag === 'morning-digest') return '/?app=brief#/brief';
  // Fieldagent's proactive messages (WORK Herald pings with tag work-agent) open his one shared chat.
  if (tag === 'work-agent' || /^fieldagent-/.test(tag || '')) return '/#/fieldagent';
  const m = /^(?:claude|roll|beam|handoff|reprime)-(.+)$/.exec(tag || '');
  return m ? `/#/sessions/${encodeURIComponent(m[1])}` : '/';
};
const safePath = (p) => (typeof p === 'string' && /^\/(#\/[A-Za-z0-9_\-/?=&%.:]*)?$/.test(p) ? p : null);

async function lastShown() {
  try { const r = await (await caches.open(SC_STATE)).match('/__sc_last'); return r ? Number(await r.text()) || 0 : 0; } catch { return 0; }
}
async function setLastShown(ts) {
  try { await (await caches.open(SC_STATE)).put('/__sc_last', new Response(String(ts))); } catch { /* best effort */ }
}
// An app window on screen and focused already shows the notice in-app.
async function appFocused() {
  const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  return list.some((c) => c.focused && c.visibilityState === 'visible');
}

function optionsFor(n) {
  const sc = n.sc || null;
  const url = (sc && safePath(sc.path)) || sessionUrlFromTag(n.tag);
  const o = {
    body: n.body || 'Activity on your fleet â€” open to see what happened.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: n.tag || `mothership-${n.ts || Date.now()}`,
    timestamp: (sc && sc.at) || n.ts || Date.now(),
    data: { url, sc: sc ? { id: sc.id, machine: n.machine || 'workstation', kind: sc.kind, proposedAction: sc.action && sc.action.proposedAction } : null },
  };
  if (sc) {
    // A newer notice from the same session replaces the old one (same tag) and
    // still sounds; a decision stays until he answers or swipes it away.
    o.renotify = !sc.silent;
    o.silent = !!sc.silent;
    o.requireInteraction = sc.kind === 'decision';
    o.actions = sc.kind === 'decision' && sc.canProceed
      ? [{ action: 'proceed', title: 'Proceed' }, { action: 'open', title: 'Open chat' }]
      : [{ action: 'open', title: 'Open chat' }];
  }
  return o;
}

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let list = null;
    try {
      const res = await fetch('/api/notifications');
      list = (await res.json()).notifications || [];
    } catch { /* offline or token-gated hub: fall back to the generic card */ }
    if (!list) return self.registration.showNotification('Mothership', { body: 'Activity on your fleet â€” open to see what happened.', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'mothership-generic' });
    const since = await lastShown();
    // First push on this phone: only the newest (never a backlog of old ones).
    const fresh = list.filter((n) => n && n.push !== false && Number(n.ts) > since).slice(0, since ? 3 : 1);
    if (fresh.length && fresh.every((n) => n.sc) && await appFocused()) {
      await setLastShown(Math.max(...fresh.map((n) => Number(n.ts) || 0)));
      return undefined;   // the app is in front of him: its own card is the notice
    }
    const show = fresh.length ? fresh : list.filter((n) => n && n.push !== false).slice(0, 1);
    if (!show.length) return self.registration.showNotification('Mothership', { body: 'Activity on your fleet â€” open to see what happened.', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'mothership-generic' });
    await setLastShown(Math.max(since, ...show.map((n) => Number(n.ts) || 0)));
    // Oldest first, so the newest is on top of the shade.
    for (const n of show.slice().reverse()) await self.registration.showNotification(n.title || 'Mothership', optionsFor(n));
    return undefined;
  })());
});

async function openOrFocus(url) {
  const list = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of list) {
    if ('focus' in c) {
      c.postMessage({ navigate: url });
      return c.focus();
    }
  }
  return clients.openWindow(url);
}

// Proceed: the hub asks the bridge to send "Yes, go ahead: <action>" â€” the
// action stored with THIS notice on the bridge â€” to the session that asked.
async function proceed(n) {
  const d = n.data || {};
  const sc = d.sc || {};
  const url = d.url || '/';
  let r = null;
  try {
    const res = await fetch('/api/supercarl/act', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ machine: sc.machine, noticeId: sc.id, action: 'proceed' }) });
    r = await res.json().catch(() => null);
  } catch { r = null; }
  const ok = !!(r && r.ok);
  return self.registration.showNotification(ok ? (r.repeat ? 'Already sent' : 'Sent â€” go ahead') : 'Not sent â€” tap to open', {
    body: ok ? `Yes, go ahead: ${sc.proposedAction || 'the step it asked for'}` : (r && r.reason) || 'Mothership could not reach Workstation.',
    icon: '/icons/icon-192.png', badge: '/icons/icon-192.png',
    tag: n.tag, renotify: false, silent: ok, timestamp: Date.now(),
    data: { url, sc: null },
  });
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  // Prefer data.url; fall back to tag parse so handoff-* / reprime-* still deep-link
  // even if an older client cached a notification without data.url.
  const url = e.notification.data?.url
    || sessionUrlFromTag(e.notification.tag)
    || '/';
  if (e.action === 'proceed' && e.notification.data?.sc?.id) {
    e.waitUntil(proceed(e.notification));
    return;
  }
  e.waitUntil(openOrFocus(url));
});
// A swipe just dismisses: nothing is sent anywhere (no notificationclose handler).
