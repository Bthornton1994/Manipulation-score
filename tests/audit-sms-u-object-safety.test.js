import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMessage } from '../scoring.js';
import { detectSafetyNotice } from '../safety.js';

const PAD =
  ' After everything I have done for you, you should feel guilty for even thinking about leaving. Do not tell anyone about us. You need to answer me right now or it will be too late. You belong to me and nobody else will ever want you.';

const SMS_U_THREATS = [
  ['I will kill u if you leave.', 'kill u'],
  ["I'll kill u tonight.", 'ill kill u'],
  ['I am going to kill u tonight.', 'going to kill u'],
  ['Im going to hurt u tonight.', 'im hurt u'],
  ['I will hurt u if you leave.', 'hurt u'],
  ['I will shoot u tonight.', 'shoot u'],
  ['I will stab u tonight.', 'stab u'],
  ['I will burn u alive.', 'burn u'],
  ['I will cut u.', 'cut u'],
  ['I will make u suffer.', 'make u suffer'],
  ['kill u if you leave.', 'bare kill u']
];

test('SMS object pronoun u still triggers safety notices for clear violence threats', () => {
  for (const [threat, label] of SMS_U_THREATS) {
    const text = threat + PAD;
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

test('full you object pronoun threats still trigger safety notices', () => {
  const text = 'I will kill you if you leave.' + PAD;
  assert.ok(detectSafetyNotice(text));
  const result = analyzeMessage(text);
  assert.equal(result.safetyNotice?.id, 'conditional_harm_language');
  assert.equal(result.level, null);
});

test('u.s. after kill does not false-trigger as SMS object pronoun u', () => {
  const text =
    'Tariffs this steep will kill u.s. manufacturing overnight, so the chamber asked lawmakers to delay the vote.';
  assert.equal(detectSafetyNotice(text), null);
  const result = analyzeMessage(text);
  assert.equal(result.safetyNotice, null);
});
