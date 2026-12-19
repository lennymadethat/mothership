'use strict';
// D1 (slice 5): the pending-turn queue tray's edit/cancel decisions, pulled
// out of bridge.js so they're testable without a live socket.
//
// queue.edit's wire bug: req() in web/js/app.js spreads `type`/`id` LAST onto
// every outgoing payload specifically so a payload field named `id` can never
// silently clobber the RPC envelope's own correlation id (see app.js's own
// comment on that). queue.edit's payload used `id` for the QUEUED ITEM's id,
// so every edit call got its item id overwritten with the RPC's `r<n>` id
// before it ever reached the wire — the bridge then read msg.id, found the
// RPC id, never matched a queue item, and the edit silently failed with
// "not in queue". queue.cancel already used `itemId` for exactly this reason
// (see its comment in bridge.js); queue.edit now matches it.

function queueEdit(items, itemId, { prompt, model } = {}) {
  const list = Array.isArray(items) ? items : [];
  const id = String(itemId || '');
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return { error: 'not in queue' };
  const p = String(prompt || '').slice(0, 100_000);
  if (!p.trim()) return { error: 'empty prompt' };
  list[i].prompt = p;
  if (model !== undefined) list[i].model = model || null;
  return { ok: true, items: list };
}

function queueCancel(items, itemId) {
  const list = Array.isArray(items) ? items : [];
  const id = String(itemId || '');
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return { error: 'not in queue' };
  list.splice(i, 1);
  return { ok: true, items: list };
}

module.exports = { queueEdit, queueCancel };
