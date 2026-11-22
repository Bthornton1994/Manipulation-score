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

const GUARDED_PREPARE = `
async function preparePayload({ payload, fetchArticle, fetchSlot }) {
  if (payload.mode === 'url') {
    if (!isHeldFetchSlot(fetchSlot)) {
      throw new TypeError('no slot');
    }
    return (fetchArticle || fetchArticleSafely)(payload.url);
  }
}
`;

const fixedShape = (callback) => `${GUARDED_PREPARE}
const liveUrlAdmission = createLiveUrlAdmissionController({
  maxGlobal: config.limits.maxLiveUrlPerMinute,
  maxPerHost: config.limits.maxLiveUrlPerHostPerMinute,
  maxConcurrent: config.limits.maxConcurrentLiveUrl
});
async function handle() {
  const fetched = await liveUrlAdmission.runWithFetchSlot(hostKeys, ${callback});
  await analyze({ prepared: fetched.value });
}
`;

const FIXED_SHAPE = fixedShape('(fetchSlot) => preparePayload({ payload, config, fetchSlot })');

test('no-split-live-url-quota-mutation flags every split budget mutation in the 1830401 shape and names the fix', () => {
  const problems = lintSplitLiveUrlQuota('server.js', BASELINE_1830401_SHAPE);
  assert.deepEqual(problems.map((p) => p.line), [2, 4, 5, 8, 12, 18]);
  for (const p of problems) {
    assert.equal(p.rule, 'no-split-live-url-quota-mutation');
    assert.match(p.message, /createLiveUrlAdmissionController/);
    assert.match(p.message, /runWithFetchSlot\(hostKeys, \(fetchSlot\) => preparePayload/);
  }
  assert.deepEqual(lintSplitLiveUrlQuota('server.js', FIXED_SHAPE), []);
});

test('no-raw-fetch-slot-held-across-analyze flags the 1830401 shape and accepts the runWithFetchSlot shape', () => {
  const problems = lintFetchSlotScope('server.js', BASELINE_1830401_SHAPE);
  assert.ok(problems.length >= 1);
  assert.ok(problems.every((p) => p.rule === 'no-raw-fetch-slot-held-across-analyze'));
  assert.ok(problems.every((p) => /runWithFetchSlot\(hostKeys, \(fetchSlot\) => preparePayload/.test(p.message)));
  assert.deepEqual(lintFetchSlotScope('server.js', FIXED_SHAPE), []);
  assert.deepEqual(lintFetchSlotScope('server.js', fixedShape('(slot) => preparePayload({ payload, fetchSlot: slot })')), []);
});

test('Security bypass 1: a split mutation inside a template-literal interpolation is flagged', () => {
  const src = 'const note = `spent ${consumeLiveUrl()} and ${`nested ${liveUrlConcurrency.tryEnter()}`}`;\n';
  const problems = lintSplitLiveUrlQuota('server.js', src);
  assert.equal(problems.length, 2);
  assert.ok(maskNonCode('`text ${code} more`').includes('code'));
  assert.equal(maskNonCode('`text ${code} more`').includes('text'), false);
});

test('Security bypass 2: raw tryAdmit with a separate releasing finally is flagged by both rules', () => {
  const src = `${GUARDED_PREPARE}
async function handle() {
  const admission = liveUrlAdmission.tryAdmit(hostKeys);
  prepared = await preparePayload({ payload });
  try { await other(); } finally { admission.releaseFetchSlot(); }
  await analyze({ prepared });
}
`;
  const split = lintSplitLiveUrlQuota('server.js', src);
  assert.ok(split.some((p) => p.message.startsWith('`.tryAdmit(`')));
  assert.ok(split.some((p) => p.message.startsWith('`releaseFetchSlot`')));
  assert.ok(lintFetchSlotScope('server.js', src).some((p) => /No liveUrlAdmission\.runWithFetchSlot/.test(p.message)));
});

test('Security bypass 3: analysis or any other call inside the slot callback is flagged, whatever it is named', () => {
  const held = [
    'async (fetchSlot) => { const p = await preparePayload({ payload, fetchSlot }); return analyze({ prepared: p }); }',
    '(fetchSlot) => fetchAndAnalyze(fetchSlot)',
    '(fetchSlot) => preparePayload({ payload, fetchSlot: wrap(fetchSlot) })',
    'async (fetchSlot) => analyze(await preparePayload({ payload, fetchSlot }))',
    'prepareAndAnalyze'
  ];
  for (const callback of held) {
    const problems = lintFetchSlotScope('server.js', fixedShape(callback));
    assert.ok(problems.length > 0, callback);
    assert.ok(problems.every((p) => p.rule === 'no-raw-fetch-slot-held-across-analyze'), callback);
  }
  const dropped = lintFetchSlotScope('server.js', fixedShape('() => preparePayload({ payload, config })'));
  assert.ok(dropped.some((p) => /as `fetchSlot`/.test(p.message)));
});

test('removing or moving the preparePayload slot guard is flagged', () => {
  const unguarded = FIXED_SHAPE.replace('if (!isHeldFetchSlot(fetchSlot)) {', 'if (false) {');
  assert.ok(lintFetchSlotScope('server.js', unguarded).some((p) => /isHeldFetchSlot/.test(p.message)));
  const late = FIXED_SHAPE.replace(
    "    if (!isHeldFetchSlot(fetchSlot)) {\n      throw new TypeError('no slot');\n    }\n    return (fetchArticle || fetchArticleSafely)(payload.url);",
    "    const r = (fetchArticle || fetchArticleSafely)(payload.url);\n    if (!isHeldFetchSlot(fetchSlot)) {\n      throw new TypeError('no slot');\n    }\n    return r;"
  );
  assert.notEqual(late, FIXED_SHAPE);
  assert.ok(lintFetchSlotScope('server.js', late).some((p) => /isHeldFetchSlot/.test(p.message)));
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
