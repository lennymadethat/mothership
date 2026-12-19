'use strict';

// Detect short replies that announce work without reporting a result.
const STATUS_START = /^(?:i(?:['’]m| am)\s+(?:now\s+)?|i(?:['’]ll| will)\s+(?:now\s+)?|let me\s+|first i(?:['’]ll| will)\s+)(?:check(?:ing)?|verif(?:y|ying)|look(?:ing)?(?:\s+into)?|pull(?:ing)?|read(?:ing)?|review(?:ing)?|search(?:ing)?|investigat(?:e|ing)|gather(?:ing)?|open(?:ing)?|fetch(?:ing)?|quer(?:y|ying)|find(?:ing)?|inspect(?:ing)?|compar(?:e|ing)|confirm(?:ing)?|work(?:ing\s+on)|report(?:ing)?|summariz(?:e|ing)|shar(?:e|ing)|send(?:ing)?|go(?:ing)\s+to\s+(?:check|verify|look|pull|read|review|search|investigate|gather|open|fetch|query|find|inspect|compare))\b/i;

function isProgressOnly(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 320 || /[?`\r\n]|<use_tool>|https?:\/\//i.test(text)) return false;
  if (/\b(?:found|shows?|contains?|means?|result|answer|because|cannot|can't|unable|blocked|done|complete)\b/i.test(text)) return false;
  const sentences = text.split(/[.!?]+/).map((part) => part.trim()).filter(Boolean);
  return sentences.length > 0 && sentences.length <= 2
    && sentences.every((sentence) => STATUS_START.test(sentence) && sentence.length <= 300);
}

function followThroughPrompt(request, progress) {
  return [
    String(request || '').trim(), '', '---', '',
    'Your previous reply was only a progress update, not the answer. Do the requested work now in this turn. Use available tools or hands to check the underlying facts, then report what you found. Do not repeat an announcement or plan. If you cannot complete the work, state the concrete blocker and what remains incomplete.',
    '', 'The progress update you already sent was:', String(progress || '').trim(),
  ].join('\n');
}

module.exports = { isProgressOnly, followThroughPrompt };
