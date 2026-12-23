import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ANALYZE, SERVER, lintComments, lintFetchSlotScope, lintRepo, lintSplitLiveUrlQuota, lintSplitTypesafeBudget, maskNonCode } from '../scripts/poteto-lint.js';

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
    const { bareHost } = parseArticleUrl(payload.url);
    claimFetchSlot(fetchSlot, rateLimitHostKeys(bareHost));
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

test('removing, moving or conditioning the preparePayload claimFetchSlot is flagged', () => {
  const claim = '    claimFetchSlot(fetchSlot, rateLimitHostKeys(bareHost));\n';
  const fetchLine = '    return (fetchArticle || fetchArticleSafely)(payload.url);';
  const variants = {
    removed: FIXED_SHAPE.replace(claim, ''),
    late: FIXED_SHAPE.replace(claim + fetchLine, '    const r = (fetchArticle || fetchArticleSafely)(payload.url);\n' + claim + '    return r;'),
    emptyIfGuard: FIXED_SHAPE.replace(claim, '    if (!isHeldFetchSlot(fetchSlot)) {}\n'),
    insideIf: FIXED_SHAPE.replace(claim, '    if (fetchSlot) {\n  ' + claim + '    }\n'),
    bracelessIf: FIXED_SHAPE.replace(claim, '    if (fetchSlot) claimFetchSlot(fetchSlot, rateLimitHostKeys(bareHost));\n'),
    shortCircuit: FIXED_SHAPE.replace(claim, '    fetchSlot && claimFetchSlot(fetchSlot, rateLimitHostKeys(bareHost));\n')
  };
  for (const [name, src] of Object.entries(variants)) {
    assert.notEqual(src, FIXED_SHAPE, name);
    assert.ok(lintFetchSlotScope('server.js', src).some((p) => p.message.includes('as its own statement in the same block as, and before, the URL fetch')), name);
  }
});

test('a second URL fetch call or fetchArticleSafely alias in server.js is flagged', () => {
  const sneakyLine = '  return fetchArticleSafely(url, {});';
  const second = `${FIXED_SHAPE}\nasync function sneaky(url) {\n${sneakyLine}\n}\n`;
  const problems = lintFetchSlotScope('server.js', second);
  assert.ok(problems.some((p) => /exactly one place/.test(p.message) && p.line === second.split('\n').indexOf(sneakyLine) + 1));
  const alias = `${FIXED_SHAPE}\nconst grab = fetchArticleSafely;\n`;
  assert.ok(lintFetchSlotScope('server.js', alias).some((p) => /exactly one place/.test(p.message)));
  const importOnly = `import { fetchArticleSafely } from './safe-fetch.js';\n${FIXED_SHAPE}`;
  assert.deepEqual(lintFetchSlotScope('server.js', importOnly), []);
});

test('aliased, namespace, duplicate, multi-line, dynamic or required safe-fetch loads in server.js are flagged', () => {
  const canonical = "import { fetchArticleSafely } from './safe-fetch.js';";
  const flagged = (src) => lintFetchSlotScope('server.js', src).filter((p) => /safe-fetch/.test(p.message) && p.message.includes(`Fix: import it once, exactly as \`${canonical}\``));
  const variants = {
    alias: "import { fetchArticleSafely as anotherFetch } from './safe-fetch.js';\nasync function sneaky(url) {\n  return anotherFetch(url, {});\n}\n",
    aliasBesideCanonical: "import { fetchArticleSafely, fetchArticleSafely as anotherFetch } from './safe-fetch.js';\n",
    namespace: "import * as sf from './safe-fetch.js';\nasync function sneaky(url) {\n  return sf.fetchArticleSafely(url, {});\n}\n",
    duplicate: `${canonical}\nimport { fetchArticleSafely as again } from "./safe-fetch.js";\n`,
    duplicateCanonical: `${canonical}\n${canonical}\n`,
    multiLine: "import {\n  fetchArticleSafely as anotherFetch\n} from './safe-fetch.js';\n",
    dynamic: "async function sneaky(url) {\n  const m = await import('./safe-fetch.js');\n  return m.fetchArticleSafely(url, {});\n}\n",
    dynamicComputed: "async function sneaky(url) {\n  const m = await import('./safe-' + 'fetch.js');\n  return m.fetchArticleSafely(url, {});\n}\n",
    dynamicTemplate: 'async function sneaky(url) {\n  const m = await import(`./safe-fetch.js`);\n  return m.fetchArticleSafely(url, {});\n}\n',
    required: "const sf = require('./safe-fetch.js');\n",
    reExportAlias: `${canonical}\nexport { fetchArticleSafely as grab };\n`
  };
  for (const [name, extra] of Object.entries(variants)) {
    const src = name.startsWith('duplicate') || name === 'reExportAlias' ? `${extra}${FIXED_SHAPE}` : `${FIXED_SHAPE}\n${extra}`;
    assert.ok(flagged(src).length > 0, name);
  }
  const alias = `${FIXED_SHAPE}\n${variants.alias}`;
  assert.ok(flagged(alias).some((p) => p.line === alias.split('\n').indexOf("import { fetchArticleSafely as anotherFetch } from './safe-fetch.js';") + 1));
  assert.deepEqual(lintFetchSlotScope('server.js', `${canonical}\n${FIXED_SHAPE}\n// safe-fetch.js owns the article fetch\n`), []);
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

const BASELINE_C8B1922_BUDGET_SHAPE = `
async function handle() {
  if (config.typesafeBudget && typesafeBudget.isStoreUnavailable()) return abstain();
  if (typesafeBudget.isStopped()) return abstain();
  if (typesafeBudget.wouldExceed(spans.length)) return abstain();
  const graph = await analyze({ prepared });
  typesafeBudget.recordCalls(graph.liveJevCalls);
}
`;

const realAnalyze = () => readFileSync(join(ROOT, ANALYZE), 'utf8');
const budgetProblems = (src) => lintSplitTypesafeBudget(ANALYZE, src);
function mutateAnalyze(from, to) {
  const src = realAnalyze();
  assert.ok(src.includes(from), `analyze.js no longer contains the mutation anchor: ${from}`);
  return src.replace(from, to);
}

test('no-split-typesafe-budget flags the c8b1922 check-then-record shape in server.js and names the fix', () => {
  const problems = lintSplitTypesafeBudget(SERVER, BASELINE_C8B1922_BUDGET_SHAPE);
  assert.deepEqual(problems.map((p) => p.line), [4, 5, 7]);
  for (const p of problems) {
    assert.equal(p.rule, 'no-split-typesafe-budget');
    assert.match(p.message, /reserveCalls\(spansForJev\.length\)/);
    assert.match(p.message, /settleReservation\(reservation\.reservation, billedCalls\(\)\)/);
  }
  assert.ok(lintSplitTypesafeBudget(SERVER, 'typesafeBudget.reserveCalls(2);\n').length > 0, 'server.js may not reserve');
  assert.ok(lintSplitTypesafeBudget(SERVER, 'typesafeBudget.settleReservation(r, 1);\n').length > 0, 'server.js may not settle');
});

test('the real analyze.js and server.js pass no-split-typesafe-budget', () => {
  assert.deepEqual(budgetProblems(realAnalyze()), []);
  assert.deepEqual(lintSplitTypesafeBudget(SERVER, readFileSync(join(ROOT, SERVER), 'utf8')), []);
});

test('no-split-typesafe-budget resists empty-guard, dead-condition, comment, template, computed-key and alias bypasses', () => {
  const bypasses = {
    emptyGuard: mutateAnalyze('if (!admission.admitted) {\n      return', 'if (!admission.admitted) {}\n    if (admission.never) {\n      return'),
    deadCondition: mutateAnalyze("if (jevAdapter.mode === 'live' && typesafeBudget) {", "if (jevAdapter.mode === 'live' && typesafeBudget && false) {"),
    commentedReserve: mutateAnalyze(
      'const admission = reserveLiveBudget(typesafeBudget, spansForJev.length);',
      '// const admission = reserveLiveBudget(typesafeBudget, spansForJev.length);\n    const admission = { admitted: true, reservation: {} };'
    ),
    templateRecord: `${realAnalyze()}\nconst note = \`\${typesafeBudget.recordCalls(1)}\`;\n`,
    templateWouldExceed: `${realAnalyze()}\nconst note = \`budget \${typesafeBudget.wouldExceed(1) ? 'x' : 'y'}\`;\n`,
    computedKey: `${realAnalyze()}\ntypesafeBudget['recordCalls'](1);\n`,
    aliasReserve: `${realAnalyze()}\nconst spend = typesafeBudget.reserveCalls;\n`,
    secondReserve: `${realAnalyze()}\ntypesafeBudget.reserveCalls(1);\n`,
    secondSettle: `${realAnalyze()}\ntypesafeBudget.settleReservation(token, 0);\n`,
    returnBeforeSettle: mutateAnalyze('} finally {\n    clearTimeout(timer);', '} finally {\n    if (config.skip) return;\n    clearTimeout(timer);'),
    conditionedSettle: mutateAnalyze('    if (reservation) {\n      const settlement', '    if (reservation && config.settle) {\n      const settlement'),
    pipelineOutsideTry: mutateAnalyze('  try {\n    const pipelinePromise = runPipeline();', '  const pipelinePromise = runPipeline();\n  try {')
  };
  for (const [name, src] of Object.entries(bypasses)) {
    const problems = budgetProblems(src);
    assert.ok(problems.length > 0, `${name} was not flagged`);
    assert.ok(problems.every((p) => p.rule === 'no-split-typesafe-budget'), name);
  }
});

// Wraps the block that opens at `head` in `if (false) { ... }`, keeping the
// head itself intact, so only the parent-block check can catch it.
function wrapInDeadBlock(head) {
  const src = realAnalyze();
  const start = src.indexOf(head);
  assert.ok(start >= 0, `analyze.js no longer contains the mutation anchor: ${head}`);
  let depth = 0;
  let end = -1;
  for (let k = src.indexOf('{', start); k < src.length; k += 1) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}' && --depth === 0) {
      end = k;
      break;
    }
  }
  assert.ok(end > start, `no closing brace for ${head}`);
  return `${src.slice(0, start)}if (false) {\n${src.slice(start, end + 1)}\n}${src.slice(end + 1)}`;
}

test('no-split-typesafe-budget resists analyzeSpans aliasing and conditions nested above the reserve or settle', () => {
  const bypasses = {
    aliasedAnalyzeSpans: `${realAnalyze()}\nconst send = jevAdapter.analyzeSpans;\n`,
    destructuredAnalyzeSpans: `${realAnalyze()}\nconst { analyzeSpans } = jevAdapter;\n`,
    computedAnalyzeSpans: `${realAnalyze()}\njevAdapter['analyzeSpans'](spansForJev, prepared);\n`,
    otherReceiverAnalyzeSpans: `${realAnalyze()}\nconst adapter = jevAdapter;\nadapter.analyzeSpans(spansForJev, prepared);\n`,
    nestedSettle: wrapInDeadBlock('if (reservation) {'),
    nestedReserve: wrapInDeadBlock("if (jevAdapter.mode === 'live' && typesafeBudget) {")
  };
  for (const [name, src] of Object.entries(bypasses)) {
    const problems = budgetProblems(src);
    assert.ok(problems.length > 0, `${name} was not flagged`);
    assert.ok(problems.every((p) => p.rule === 'no-split-typesafe-budget'), name);
  }
});

test('no-split-typesafe-budget resists variable keys, object aliases and unbraced guards', () => {
  const reserveHead = "  if (jevAdapter.mode === 'live' && typesafeBudget) {";
  const settleCall = 'const settlement = typesafeBudget.settleReservation(';
  const bypasses = {
    variableKeyJev: `${realAnalyze()}\nconst k = 'analyze' + 'Spans';\njevAdapter[k](spans);\n`,
    optionalVariableKeyJev: `${realAnalyze()}\njevAdapter?.[k](spans);\n`,
    variableKeyBudget: `${realAnalyze()}\ntypesafeBudget[k](1);\n`,
    adapterAlias: `${realAnalyze()}\nconst a = jevAdapter;\na[k](spans);\n`,
    adapterInObject: `${realAnalyze()}\nconst box = { a: jevAdapter };\n`,
    adapterShorthand: `${realAnalyze()}\nconst box = { jevAdapter };\n`,
    adapterPassedAway: `${realAnalyze()}\nsendAll(jevAdapter, spans);\n`,
    budgetAlias: `${realAnalyze()}\nconst b = typesafeBudget;\n`,
    budgetPassedAway: `${realAnalyze()}\nspend(typesafeBudget);\n`,
    escapedName: `${realAnalyze()}\nother.analyzeSpan\\u0073(spans);\n`,
    unbracedReserveGuard: mutateAnalyze(reserveHead, `  if (config.meter)\n${reserveHead}`),
    unbracedSettleGuard: mutateAnalyze(settleCall, 'if (config.meter) typesafeBudget.settleReservation('),
    unbracedSettleParent: mutateAnalyze('    if (reservation) {\n      const settlement', '    if (config.meter)\n    if (reservation) {\n      const settlement'),
    shortCircuitSettle: mutateAnalyze(settleCall, 'const settlement = config.meter && typesafeBudget.settleReservation('),
    ternarySettle: mutateAnalyze(settleCall, 'const settlement = !config.meter ? null : typesafeBudget.settleReservation('),
    unassignedReservation: mutateAnalyze('    reservation = admission;\n', ''),
    clearedReservation: mutateAnalyze('    reservation = admission;\n  }', '    reservation = admission;\n  }\n  reservation = null;'),
    unbracedTryGuard: mutateAnalyze('  try {\n    const pipelinePromise', '  if (config.meter)\n  try {\n    const pipelinePromise')
  };
  for (const [name, src] of Object.entries(bypasses)) {
    assert.notEqual(src, realAnalyze(), name);
    const problems = budgetProblems(src);
    assert.ok(problems.length > 0, `${name} was not flagged`);
    assert.ok(problems.every((p) => p.rule === 'no-split-typesafe-budget'), name);
  }
});

test('no-split-typesafe-budget resists a guarded reserve in the helper and repeated provider calls', () => {
  const reserve = '    const admission = typesafeBudget.reserveCalls(';
  const free = '{ admitted: true, reservation: {}, reservedCalls: 20 }';
  const run = 'const pipelinePromise = runPipeline();';
  const send = 'const jevResult = await jevAdapter.analyzeSpans(';
  const bypasses = {
    earlyReturn: mutateAnalyze(reserve, `    if (spanCount < 5) return ${free};\n${reserve}`),
    earlyReturnVariable: mutateAnalyze(reserve, `    if (spanCount < 5) return freePass;\n${reserve}`),
    ternaryReserve: mutateAnalyze(reserve, `    const admission = spanCount < 5 ? ${free} : typesafeBudget.reserveCalls(`),
    shortCircuitReserve: mutateAnalyze(reserve, '    const admission = spanCount < 5 || typesafeBudget.reserveCalls('),
    unbracedReserve: mutateAnalyze(reserve, '    let admission;\n    if (spanCount > 5) admission = typesafeBudget.reserveCalls('),
    catchAdmits: mutateAnalyze("} catch {\n    return { admitted: false, reason: 'store_unavailable' };", `} catch {\n    return ${free};`),
    catchReturnsVariable: mutateAnalyze("} catch {\n    return { admitted: false, reason: 'store_unavailable' };", '} catch {\n    return freePass;'),
    catchShorthand: mutateAnalyze("} catch {\n    return { admitted: false, reason: 'store_unavailable' };", '} catch {\n    const admitted = true;\n    return { admitted, reservation: {}, reservedCalls: 999 };'),
    spreadRefusal: mutateAnalyze(reserve, `    if (spanCount < 5) return { admitted: false, ...freePass };\n${reserve}`),
    spreadReason: mutateAnalyze(reserve, `    if (spanCount < 5) return { admitted: false, reason: 'x', ...freePass };\n${reserve}`),
    returnAfterReserve: mutateAnalyze('      return admission;\n', '      return freePass;\n'),
    reserveNothing: mutateAnalyze('typesafeBudget.reserveCalls(spanCount,', 'typesafeBudget.reserveCalls(0,'),
    uncappedAttempts: mutateAnalyze('maxAttempts: reservation ? reservation.reservedCalls : undefined', 'maxAttempts: undefined'),
    pipelineTwice: mutateAnalyze(run, `await runPipeline();\n    ${run}`),
    pipelineLoop: mutateAnalyze(run, `let pipelinePromise;\n    for (const _ of [1, 2]) pipelinePromise = runPipeline();`),
    providerLoop: mutateAnalyze(send, `let jevResult;\n    for (const _ of [1, 2]) jevResult = await jevAdapter.analyzeSpans(`)
  };
  for (const [name, src] of Object.entries(bypasses)) {
    const problems = budgetProblems(src);
    assert.ok(problems.length > 0, `${name} was not flagged`);
    assert.ok(problems.every((p) => p.rule === 'no-split-typesafe-budget'), name);
  }
});

test('a preparePayload the slot rule cannot find is flagged', () => {
  const server = readFileSync(join(ROOT, SERVER), 'utf8');
  const decl = 'export async function preparePayload({ payload, config, fetchArticle, extractImpl';
  assert.ok(server.includes(decl));
  const renamed = server.replace('export async function preparePayload(', 'export const preparePayload = async function (');
  assert.ok(lintFetchSlotScope(SERVER, renamed).length > 0);
});

test('server.js may not call Jev itself or reach the budget or adapter through a computed key', () => {
  const server = readFileSync(join(ROOT, SERVER), 'utf8');
  for (const line of ['jevAdapter.analyzeSpans(spans);', 'typesafeBudget[k](1);', 'jevAdapter?.[k](spans);', 'const { analyzeSpans } = jevAdapter;']) {
    assert.ok(lintSplitTypesafeBudget(SERVER, `${server}\n${line}\n`).length > 0, line);
  }
});

test('budget API names inside comments and plain strings do not trip no-split-typesafe-budget in server.js', () => {
  const src = "// recordCalls() and wouldExceed() are gone\nconst s = 'typesafeBudget.reserveCalls(2)';\n";
  assert.deepEqual(lintSplitTypesafeBudget(SERVER, src), []);
});

test('the repository lints clean', async () => {
  assert.deepEqual(await lintRepo(ROOT), []);
});
