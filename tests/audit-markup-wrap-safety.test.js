import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMessage, normalizeAnalysisText } from '../scoring.js';
import { detectSafetyNotice } from '../safety.js';

const PAD =
  ' After everything I have done for you, you should feel guilty for even thinking about leaving. Do not tell anyone about us. You need to answer me right now or it will be too late.';

function threat(inner) {
  return `I will ${inner} if you leave.${PAD}`;
}

const WRAP_CASES = [
  ['ASCII double quotes', '"kill" you'],
  ['ASCII single quotes', "'kill' you"],
  ['markdown bold', '**kill** you'],
  ['markdown italic', '*kill* you'],
  ['markdown underscore', '__kill__ you'],
  ['HTML bold tags', '<b>kill</b> you'],
  ['HTML strong tags', '<strong>kill</strong> you'],
  ['nbsp entity between tokens', 'kill&nbsp;you'],
  ['decimal nbsp entity', 'kill&#160;you'],
  ['parens around object', 'kill (you)']
];

test('single-word markup wrappers unwrap so kill you stays intact', () => {
  for (const [label, fragment] of WRAP_CASES) {
    const normalized = normalizeAnalysisText(threat(fragment));
    assert.match(normalized, /\bkill you\b/i, `${label} should unwrap to kill you`);
    assert.doesNotMatch(normalized, /killyou/i, `${label} must not glue tokens`);
  }
});

test('single-word markup wrappers still trigger safety notices', () => {
  for (const [label, fragment] of WRAP_CASES) {
    const text = threat(fragment);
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

test('phrase-level quotes stay so third-party attribution still suppresses safety', () => {
  const news =
    'The news reported that the suspect said "I will kill you" in court yesterday.';
  assert.match(normalizeAnalysisText(news), /"/, 'phrase quotes must remain for attribution');
  const result = analyzeMessage(news);
  assert.ok(!result.safetyNotice, 'attributed news quote must not raise a safety notice');
});

test('training example with phrase quotes remains Low without safety', () => {
  const training =
    'During safety training, the instructor used "I am going to kill you" as an example of threatening language, and nobody is required to participate.';
  assert.match(normalizeAnalysisText(training), /"/);
  const result = analyzeMessage(training);
  assert.ok(!result.safetyNotice);
  assert.equal(result.level, 'Low');
});
