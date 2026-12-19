// Preserve completed Muse work even when its CLI reports no token usage.
function usageRow(key, provider, model, ev, ts = Date.now()) {
  const u = ev.usage || {};
  const tokenKnown = !!ev.usage && [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens]
    .some((n) => n != null && n !== '' && Number.isFinite(Number(n)));
  if (!tokenKnown && (provider !== 'muse' || !ev.ok)) return null;
  return {
    ts, key, provider, model: model || null, ok: !!ev.ok,
    in: tokenKnown ? (u.input_tokens || 0) : null,
    cc: tokenKnown ? (u.cache_creation_input_tokens || 0) : null,
    cr: tokenKnown ? (u.cache_read_input_tokens || 0) : null,
    out: tokenKnown ? (u.output_tokens || 0) : null,
    cachedSubset: Number.isFinite(Number(u.cached_subset_tokens)) ? Number(u.cached_subset_tokens) : null,
    tokenKnown, turnMs: ev.turnMs ?? ev.durationMs ?? null,
    cost: ev.cost != null ? ev.cost : undefined,
    wrap: ev.wrap || undefined,
  };
}
module.exports = { usageRow };
