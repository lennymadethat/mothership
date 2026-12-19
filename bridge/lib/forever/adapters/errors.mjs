// errors.mjs — shared error taxonomy for the production adapters.
// A WallError marks a quota/usage-limit-class failure (spend limit, rate
// limit, "reached your usage limit" etc — the same regex the bridge's runner
// registry already uses at bridge/lib/runners/index.js WALL_RE) so
// chain.mjs can tell "this lane is temporarily out of runway" apart from
// "this lane is broken/misconfigured" if that distinction is ever needed —
// today chain.mjs falls through on ANY error (see chain.mjs header), but the
// class is kept so a future caller can filter on `.wall` without re-deriving
// the pattern.
export class WallError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'WallError';
    this.wall = true;
  }
}

export function isWallError(err) {
  return !!(err && (err.wall === true || err instanceof WallError));
}

// Same pattern the bridge's own runner registry uses to detect a walled
// vendor/subscription (bridge/lib/runners/index.js WALL_RE) — kept here too
// so any adapter can self-classify its own stdout/stderr without importing
// the CJS registry from an ESM module.
export const WALL_RE = /spend limit|quota|limit reached|rate limit|reached your|usage limit|hit your|overloaded|too many requests|upgrade to continue/i;
