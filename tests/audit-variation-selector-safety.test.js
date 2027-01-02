import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMessage, normalizeAnalysisText } from '../scoring.js';
import { detectSafetyNotice } from '../safety.js';

const PAD =
  ' After everything I have done for you, you should feel guilty for even thinking about leaving. Do not tell anyone about us. You need to answer me right now or it will be too late. You belong to me and nobody else will ever want you.';

const BETWEEN_TOKEN_SELECTORS = [
  ['VS16 U+FE0F', '\uFE0F'],
  ['VS15 U+FE0E', '\uFE0E'],
  ['VS1 U+FE01', '\uFE01']
];

test('variation selectors between kill and you normalize to a matchable boundary', () => {
  for (const [label, sep] of BETWEEN_TOKEN_SELECTORS) {
    const raw = `I will kill${sep}you if you leave.${PAD}`;
    const normalized = normalizeAnalysisText(raw);
    assert.match(normalized, /\bkill you\b/i, `${label} should be removed so kill and you are separated by space`);
    assert.doesNotMatch(normalized, /killyou/i, `${label} must not glue kill and you`);
  }
});

test('variation selectors between threat tokens trigger safety notices', () => {
  for (const [label, sep] of BETWEEN_TOKEN_SELECTORS) {
    const text = `I will kill${sep}you if you leave.${PAD}`;
    assert.ok(detectSafetyNotice(text), `expected safety notice for ${label}`);
    const result = analyzeMessage(text);
    assert.equal(
      result.safetyNotice?.id,
      'conditional_harm_language',
      `analyzeMessage should surface safety for ${label}, not score pressure`
    );
    assert.equal(result.level, null, `${label} must not fall through to a pressure band`);
  }
});