// Standard public API text-token prices, USD per million, checked 2026-10-25.
// These are comparison rates, never the charge for a subscription CLI turn.
// Unknown model ids are intentionally not mapped to a guessed family price.
export const PRICE_CHECKED = '2026-10-25';
export const PRICES = Object.freeze({
  'gpt-6-astra': { in: 10, cr: 1, cc: 12.5, out: 50, source: 'https://developers.openai.com/api/docs/models/gpt-6-astra' },
  'gpt-6-sol': { in: 2, cr: .2, cc: 2.5, out: 10, source: 'https://developers.openai.com/api/docs/models/gpt-6-sol' },
  'gpt-6-luna': { in: .1, cr: .01, cc: .125, out: .5, source: 'https://developers.openai.com/api/docs/models/gpt-6-luna' },
  'gpt-5.6-terra': { in: 2, cr: .2, cc: 2.5, out: 12, source: 'https://developers.openai.com/api/docs/models/gpt-5.6-terra' },
  'claude-opus-5-5': { in: 4, cr: .2, cc: 5, out: 20, source: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  'claude-opus-5': { in: 5, cr: .5, cc: 6.25, out: 25, source: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  'claude-sonnet-5': { in: 2, cr: .2, cc: 2.5, out: 10, source: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  'claude-sonnet-5-5': { in: 2, cr: .1, cc: 2.5, out: 10, source: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  'claude-fable-5-1': { in: 10, cr: .25, cc: 12.5, out: 50, source: 'https://platform.claude.com/docs/en/about-claude/pricing' },
  'grok-4.7': { in: 2, cr: .5, cc: null, out: 6, source: 'https://docs.x.ai/developers/models/grok-4.7' },
  'grok-4.6': { in: 2, cr: .5, cc: null, out: 6, source: 'https://docs.x.ai/developers/models/grok-4.6' },
  // Gemini 3.8 Flash introductory input/output rates expire 2026-12-31.
  'Gemini 3.8 Flash (High)': { in: .75, cr: null, cc: null, out: 3.75, source: 'https://ai.google.dev/gemini-api/docs/latest-model' },
  'Gemini 3.5 Flash (High)': { in: 1.5, cr: .15, cc: null, out: 9, source: 'https://ai.google.dev/gemini-api/docs/pricing' },
});

export function estimateModel(model, row, provider) {
  const rate = PRICES[model];
  if (!rate || !row || row.unknownTurns || row.missingCacheBreakdown) return null;
  if (((row.cr || 0) || (row.cachedSubset || 0)) && rate.cr == null) return null;
  if ((row.cc || 0) && rate.cc == null) return null;
  // Codex's input includes cached tokens. New ledger rows retain that subset;
  // old rows cannot be priced honestly until the cache split is known.
  const subset = provider === 'codex' || provider === 'openai';
  const cached = subset ? (row.cachedSubset || 0) : (row.cr || 0);
  const input = subset ? Math.max(0, (row.in || 0) - cached) : (row.in || 0);
  return (input * rate.in + cached * rate.cr + (row.cc || 0) * rate.cc + (row.out || 0) * rate.out) / 1e6;
}
