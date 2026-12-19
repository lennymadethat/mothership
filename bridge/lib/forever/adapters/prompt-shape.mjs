// prompt-shape.mjs — shared helpers for the one-shot CLI adapters
// (claude-sub, grok-sub). The engine hands adapter.chat() a `messages` array
// whose layers already carry their own headers (Standing facts / Recent
// conversation / Earlier in this session (summarized) / Recalled from
// earlier / the new user turn — see engine.mjs buildContext()). A one-shot
// CLI spawn has no concept of a multi-turn "messages" list, so this flattens
// that array into a single plain-text block, preserving the layer headers
// verbatim, and supplies the small per-role instruction that tells the CLI
// what to DO with that block (reply naturally / extractively summarize +
// PIN / write a digest) — mirroring the three roles engine.mjs actually
// calls adapters with (assistant/compactor/digest, see compactor.mjs and
// engine.mjs wrapUp()).
export function flattenMessages(messages) {
  return (messages || [])
    .map((m) => `${String((m && m.role) || 'user').toUpperCase()}: ${(m && m.text) || ''}`)
    .join('\n\n');
}

// Kept intentionally short and free of characters (", %, ^, newlines) that
// misbehave once they cross into a Windows `shell:true` cmd.exe command
// line — see bridge/lib/claude.js recap()'s RECAP_SYSTEM_PROMPT for the same
// constraint on the exact same code path this adapter is modeled on.
export const ROLE_INSTRUCTIONS = {
  assistant:
    'You are a helpful assistant inside a persistent, never-ending session. '
    + 'The next message contains everything you need: standing facts, recent '
    + 'conversation, older summarized history, and recalled snippets, followed '
    + 'by the users newest message. Reply naturally to the user using ONLY that '
    + 'context. No tools are available and none are needed.',
  compactor:
    'Summarize the conversation turns below into one extractive summary of at '
    + 'most 250 tokens, roughly 1000 characters: pull the single most important '
    + 'sentence from each turn. Then, each on its own line, write PIN: followed '
    + 'by any durable fact worth remembering forever, such as a decision, a '
    + 'name, or a standing preference. Output only the summary paragraph '
    + 'followed by zero or more PIN lines. No preamble, no markdown.',
  digest:
    'Write a short closing digest, a few plain sentences, of the session '
    + 'summaries below. No preamble, no markdown.',
};

export function roleInstruction(role) {
  return ROLE_INSTRUCTIONS[role] || ROLE_INSTRUCTIONS.assistant;
}
