// Archive numbering belongs to the conversation, not the current model.
// A missing meter after a handoff is unknown, never an empty context window.
export function sessionContextLabel(session = {}) {
  const c = session.ctx;
  const known = c?.pct != null && Number.isFinite(Number(c.pct));
  const pct = known ? Math.max(0, Math.round(Number(c.pct))) : null;
  return {
    part: Math.max(1, Number(session.part) || 1),
    pct,
    label: known ? `${c.estimated ? '~' : ''}${pct}%` : 'Context unknown',
    detail: known
      ? `${c.estimated ? 'Estimated' : 'Reported'} context for the current model`
      : 'The current model has not reported context usage. History is still preserved.',
  };
}
