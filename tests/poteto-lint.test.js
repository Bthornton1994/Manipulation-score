import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { lintComments, lintFetchSlotScope, lintRepo, lintSplitLiveUrlQuota, maskNonCode } from '../scripts/poteto-lint.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const BASELINE_1830401_SHAPE = `
const consumeLiveUrl = createFixedWindowLimiter(config.limits.maxLiveUrlPerMinute);
function liveUrlGate() {
  if (!consumeLiveUrl()) return { status: 429 };
  for (const key of hostKeys) if (!consumeLiveUrlHost(key)) return { status: 429 };
}
async function handle() {
  if (!liveUrlConcurrency.tryEnter()) return;
  try {
    prepared = await preparePayload({ payload });
  } catch (err) {
    liveUrlConcurrency.exit();
    return;
  }
  try {
    await analyze({ prepared });
  } finally {
    liveUrlConcurrency.exit();
  }
}
`;

const FIXED_SHAPE = `
const liveUrlAdmission = createLiveUrlAdmissionController({
  maxGlobal: config.limits.maxLiveUrlPerMinute,
  maxPerHost: config.limits.maxLiveUrlPerHostPerMinute,
  maxConcurrent: config.limits.maxConcurrentLiveUrl
});
async function handle() {
  const admission = liveUrlAdmission.tryAdmit(hostKeys);
  try {
    prepared = await preparePayload({ payload });
  } catch (err) {
    prepareError = err;
  } finally {
    admission.releaseFetchSlot();
  }
  await analyze({ prepared });
}
`;

test('no-split-live-url-quota-mutation flags every split budget mutation in the 1830401 shape and names the fix', () => {
  const problems = lintSplitLiveUrlQuota('server.js', BASELINE_1830401_SHAPE);
  assert.deepEqual(problems.map((p) => p.line), [2, 4, 5, 8, 12, 18]);
  for (const p of problems) {
    assert.equal(p.rule, 'no-split-live-url-quota-mutation');
    assert.match(p.message, /createLiveUrlAdmissionController/);
    assert.match(p.message, /tryAdmit\(hostKeys\)/);
  }
  assert.deepEqual(lintSplitLiveUrlQuota('server.js', FIXED_SHAPE), []);
});

test('no-raw-fetch-slot-held-across-analyze flags a slot released after analyze() and names the fix', () => {
  const problems = lintFetchSlotScope('server.js', BASELINE_1830401_SHAPE);
  assert.ok(problems.length >= 2);
  assert.ok(problems.every((p) => p.rule === 'no-raw-fetch-slot-held-across-analyze'));
  assert.ok(problems.some((p) => p.line === 10), 'preparePayload without a releasing finally');
  assert.ok(problems.some((p) => p.line === 18), 'exit() after analyze');
  assert.ok(problems.every((p) => /finally \{ releaseFetchSlot\(\); \}/.test(p.message)));
  assert.deepEqual(lintFetchSlotScope('server.js', FIXED_SHAPE), []);
});

test('a releasing finally placed after analyze() still fails', () => {
  const late = `
  prepared = await preparePayload({ payload });
  try { await analyze({ prepared }); } finally { releaseFetchSlot(); }
  `;
  assert.ok(lintFetchSlotScope('server.js', late).length > 0);
});

test('identifiers inside comments and strings do not trip the structural rules', () => {
  const src = "// consumeLiveUrl() is gone\nconst s = 'liveUrlConcurrency.tryEnter()';\n";
  assert.deepEqual(lintSplitLiveUrlQuota('server.js', src), []);
  assert.equal(maskNonCode(src).includes('consumeLiveUrl'), false);
});

test('comment rules flag restating comments, untracked TODOs and history prose', () => {
  const src = [
    '// close the server',
    'server.close();',
    '// TODO tidy this up',
    'const a = 1;',
    '// We used to burn quota here',
    'const b = 2;',
    '// H1: never serve a document that fails its own schema.',
    'const graph = await validateOrAbstain({ graph: rawGraph });'
  ].join('\n');
  const rules = lintComments('x.js', src).map((p) => `${p.line}:${p.rule}`);
  assert.deepEqual(rules, ['1:no-restating-comments', '3:no-todo-without-issue', '5:no-restating-comments']);
});

test('the repository lints clean', async () => {
  assert.deepEqual(await lintRepo(ROOT), []);
});
