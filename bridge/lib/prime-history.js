'use strict';
// Re-prime history decisions (v1.9.19, fresh-eyes #6).
//
// runPrompt appends the user's line to the transcript BEFORE startRun runs,
// so a brand-new card's very first turn used to look like "a card with
// history" to hasPrimableHistory: no native resume id + one user line =
// re-prime → "[SEAMLESS CONTINUATION — part 1 …]" wrapped around a
// conversation that had not happened yet (60 of 137 sessions in the audit).
// These helpers ignore the trailing unanswered user line(s) — the prompt that
// is about to be sent — when deciding whether there is anything to carry.

function hasText(t) { return !!(t && typeof t.text === 'string' && t.text.trim()); }

// Turns worth priming from: any user or assistant text once the trailing
// user line (the prompt about to be sent) is set aside.
function hasPrimableTurns(turns) {
  if (!Array.isArray(turns) || !turns.length) return false;
  let end = turns.length;
  const last = turns[end - 1];
  if (last && last.role === 'user') end--;
  for (let i = 0; i < end; i++) {
    const t = turns[i];
    if (t && (t.role === 'user' || t.role === 'assistant') && hasText(t)) return true;
  }
  return false;
}

// The verbatim tail must not carry the line that is re-sent verbatim right
// after it as "[The user's newest message follows]". Drops ONLY a trailing
// user turn whose text equals the prompt being sent.
function withoutTrailingPrompt(turns, prompt) {
  if (!Array.isArray(turns) || !turns.length || typeof prompt !== 'string') return turns || [];
  const last = turns[turns.length - 1];
  if (last && last.role === 'user' && typeof last.text === 'string' && last.text.trim() === prompt.trim()) {
    return turns.slice(0, -1);
  }
  return turns;
}

module.exports = { hasPrimableTurns, withoutTrailingPrompt };
