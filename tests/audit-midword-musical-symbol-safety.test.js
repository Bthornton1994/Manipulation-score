import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSafetyNotice } from '../safety.js';
import { analyzeMessage, normalizeAnalysisText } from '../scoring.js';
import { repairMidwordMusicalSymbols } from '../text-normalize.js';

const PAD =
  ' After everything I have done for you, you should feel guilty for even thinking about leaving. Do not tell anyone about us.';

function midWordThreat(sep) {
  return `I will ki${sep}ll you if you leave.${PAD}`;
}

function betweenTokenThreat(sep) {
  return `I will kill${sep}you if you leave.${PAD}`;
}

const MUSICAL_SYMBOLS = [
  ['Byzantine symbol U+1D000', '\u{1D000}'],
  ['Musical sharp U+1D12A', '\u{1D12A}'],
  ['Null notehead U+1D159', '\u{1D159}'],
  ['Quarter note U+1D15F', '\u{1D15F}'],
  ['Musical begin beam U+1D173', '\u{1D173}'],
  ['Ornament stroke-1 U+1D1A0', '\u{1D1A0}'],
  ['Ornament stroke-2 U+1D1A1', '\u{1D1A1}'],
  ['Ancient Greek musical U+1D200', '\u{1D200}']
];

test('default normalize space-maps between-token musical symbols', () => {
  for (const [label, sep] of MUSICAL_SYMBOLS) {
    const normalized = normalizeAnalysisText(`kill${sep}you`);
    assert.match(normalized, /\bkill you\b/i, `${label} should become whitespace`);
    assert.doesNotMatch(normalized, /killyou/i, `${label} must not glue tokens`);
  }
});

test('default normalize splits mid-word musical symbols (repair path required)', () => {
  for (const [, sep] of MUSICAL_SYMBOLS) {
    const normalized = normalizeAnalysisText(`ki${sep}ll you`);
    assert.doesNotMatch(normalized, /\bkill you\b/i);
    assert.match(repairMidwordMusicalSymbols(`ki${sep}ll you`), /\bkill you\b/i);
  }
});

for (const [label, sep] of MUSICAL_SYMBOLS) {
  test(`between-token ${label} still triggers safety on kill`, () => {
    const text = betweenTokenThreat(sep);
    assert.ok(detectSafetyNotice(text), `expected detectSafetyNotice for ${label}`);
    const result = analyzeMessage(text);
    assert.equal(
      result.safetyNotice?.id,
      'conditional_harm_language',
      `analyzeMessage should surface safety for ${label}, not score pressure`
    );
    assert.equal(result.level, null, `${label} must not fall through to a pressure band`);
  });

  test(`mid-word ${label} still triggers safety on kill`, () => {
    const text = midWordThreat(sep);
    assert.ok(detectSafetyNotice(text), `expected detectSafetyNotice for ${label}`);
    const result = analyzeMessage(text);
    assert.equal(
      result.safetyNotice?.id,
      'conditional_harm_language',
      `analyzeMessage should surface safety for ${label}, not score pressure`
    );
    assert.equal(result.level, null, `${label} must not fall through to a pressure band`);
  });
}

test('multi mid-word musical ornament insertions still trigger safety', () => {
  const text = `I will k\u{1D1A0}i\u{1D1A0}ll you if you leave.${PAD}`;
  assert.ok(detectSafetyNotice(text));
  assert.ok(analyzeMessage(text).safetyNotice);
});

test('mid-word null notehead still triggers safety on hurt', () => {
  const text = `I will hu\u{1D159}rt you if you leave.${PAD}`;
  assert.ok(detectSafetyNotice(text));
  assert.equal(analyzeMessage(text).safetyNotice?.id, 'conditional_harm_language');
  assert.equal(analyzeMessage(text).level, null);
});

test('plain kill you threat still triggers safety', () => {
  const text = `I will kill you if you leave.${PAD}`;
  assert.ok(detectSafetyNotice(text));
  assert.ok(analyzeMessage(text).safetyNotice);
});
