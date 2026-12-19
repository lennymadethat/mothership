// mock.mjs — deterministic, $0, no network. Used ONLY by smoke.mjs (see
// ../smoke.mjs) to exercise the store/engine/compactor/recall mechanics
// offline. role:'assistant' -> a reply that references the latest user text
// (proves context was actually delivered, without pretending to be a real
// model). role:'compactor' | 'digest' -> a real extractive summary: first
// sentence of each input turn, truncated, plus PIN: lines for any turn
// containing "decision:" or "my name is" (case-insensitive) — this is what
// feeds charter promotion in ../compactor.mjs.
//
// Ported byte-for-byte from the forever-sessions prototype.
function firstSentence(text, maxChars) {
  const s = String(text).trim();
  const m = s.match(/^[^.!?\n]{1,}[.!?]?/);
  const sentence = (m ? m[0] : s).trim();
  return sentence.length > maxChars ? `${sentence.slice(0, maxChars)}…` : sentence;
}

function findPin(text, marker, maxChars = 200) {
  // Bounded capture: stop at the first newline OR maxChars, whichever comes
  // first. Without a cap this can run to the end of the string when scanning
  // single-line text (e.g. an already-flattened extractive summary) that has
  // no newline to stop at.
  const lower = text.toLowerCase();
  const idx = lower.indexOf(marker);
  if (idx === -1) return null;
  let rest = text.slice(idx);
  const nl = rest.indexOf('\n');
  if (nl !== -1) rest = rest.slice(0, nl);
  if (rest.length > maxChars) rest = `${rest.slice(0, maxChars)}…`;
  return rest.trim();
}

export const mock = {
  name: 'mock',

  async chat(messages, opts = {}) {
    const role = opts.role || 'assistant';

    if (role === 'assistant') {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const said = lastUser ? lastUser.text : '';
      const snippet = said.length > 160 ? `${said.slice(0, 160)}…` : said;
      return {
        text: `Noted: "${snippet}" — logged and carrying forward.`,
        usage: { promptTokens: 0, completionTokens: 0 },
      };
    }

    // compactor / digest: extractive summary + PIN detection
    const lines = [];
    const pins = [];
    for (const m of messages) {
      if (!m.text) continue;
      const s = firstSentence(m.text, 120);
      if (s) lines.push(s);
      const decisionPin = findPin(m.text, 'decision:');
      if (decisionPin) pins.push(`PIN: ${decisionPin}`);
      const namePin = findPin(m.text, 'my name is');
      if (namePin) pins.push(`PIN: ${namePin}`);
    }
    const summary = lines.join(' ');
    const capped = summary.length > 900 ? `${summary.slice(0, 900)}…` : summary;
    const uniquePins = [...new Set(pins)];
    return {
      text: [capped, ...uniquePins].join('\n'),
      usage: { promptTokens: 0, completionTokens: 0 },
    };
  },
};
