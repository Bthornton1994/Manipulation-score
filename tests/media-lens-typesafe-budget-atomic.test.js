import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from '../media-lens/worker/server.js';
import { loadConfig } from '../media-lens/worker/config.js';
import { analyze } from '../media-lens/worker/analyze.js';
import { prepareFromPastedText } from '../media-lens/worker/prepare.js';
import { createNewsjackAdapter } from '../media-lens/worker/adapters/newsjack.js';
import { createTypesafeBudget } from '../media-lens/worker/typesafe-budget.js';
import { sanitizeBudgetStoreRecord } from '../media-lens/worker/typesafe-budget-store.js';
import { TRAFILATURA_VERSION } from '../media-lens/worker/trafilatura-extract.js';
import { validate } from '../media-lens/schema/validate.js';
import { createJevAdapter, JEV_MAX_RETRY_ATTEMPTS } from '../media-lens/worker/adapters/jev.js';

const BUDGET_MODULE_URL = pathToFileURL(join(process.cwd(), 'media-lens/worker/typesafe-budget.js')).href;
const detectEnglish = async () => ({ status: 'ok', detected_language: 'en' });
const SEPT = Date.UTC(2026, 8, 30, 23, 59, 0);
const OCT = Date.UTC(2026, 9, 1, 0, 1, 0);

const PARAGRAPHS = [
  'The regional transport authority published its annual maintenance report on Tuesday, covering bridges, tunnels, and ferry piers across the district.',
  'The report lists inspection dates for each structure and notes which repairs were completed during the year and which were moved to the next budget cycle.',
  'Engineers inspected the main suspension cables twice and recorded the results in the public asset register for the coming year.'
];

async function tempStore(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return join(dir, 'typesafe-budget.json');
}

async function readStore(storePath) {
  return JSON.parse(await readFile(storePath, 'utf8'));
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function requestJson(server, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/analyze',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function jevProvider({ holdMs = 0 } = {}) {
  const state = { calls: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.calls += 1;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              influence_signal: { type: 'choice', choice: 'none', probabilities: { none: 1 }, confidence: 0.9 },
              is_quoted_or_attributed: { type: 'noul', noul: 0.05 }
            }
          })
        );
      }, holdMs);
    });
  });
  return { server, state };
}

function liveWorker({ providerPort, storePath, stopUsd }) {
  const config = loadConfig({
    MEDIA_LENS_MODE: 'live',
    MEDIA_LENS_ENABLE_LIVE: 'true',
    MEDIA_LENS_ENABLE_LIVE_URL: 'true',
    MEDIA_LENS_TYPESAFE_API_KEY: 'sk-test-key-not-for-logs',
    MEDIA_LENS_PORT: '0',
    MEDIA_LENS_TYPESAFE_BASE_URL: `http://127.0.0.1:${providerPort}`,
    MEDIA_LENS_TYPESAFE_BUDGET_FILE: storePath,
    MEDIA_LENS_TYPESAFE_ESTIMATED_USD_PER_CALL: '1',
    MEDIA_LENS_TYPESAFE_BUDGET_WARN_USD: '100000',
    MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD: String(stopUsd),
    MEDIA_LENS_MAX_ANALYSES_PER_MINUTE: '50',
    MEDIA_LENS_MAX_LIVE_URL_PER_MINUTE: '50',
    MEDIA_LENS_MAX_LIVE_URL_PER_HOST_PER_MINUTE: '50'
  });
  const html = `<!doctype html><html lang="en"><body><main><article>${PARAGRAPHS.map((p) => `<p>${p}</p>`).join('')}</article></main></body></html>`;
  return createServer(config, {
    extractImpl: async () => ({
      status: 'ok',
      text: PARAGRAPHS.join('\n'),
      title: 'Maintenance report',
      extractor_version: TRAFILATURA_VERSION,
      detected_language: 'en',
      html_lang: 'en'
    }),
    fetchArticle: async () => ({ html, contentType: 'text/html', fetchStatus: '200', fetchedAt: new Date().toISOString() })
  });
}

const ANALYZE_BODY = { user_asserted_public: true, mode: 'url', url: 'https://en.wikipedia.org/wiki/Maintenance_report' };
const BUDGET_REFUSAL =
  /^(This analysis would exceed the configured TypeSafe ESTIMATED monthly budget|TypeSafe ESTIMATED monthly spend reached the configured stop threshold)/;

test('#139/#150: two workers sharing one store and analyzing concurrently near the stop never bill past it', async () => {
  const calibration = jevProvider();
  await listen(calibration.server);
  const calibrationWorker = await listen(
    liveWorker({ providerPort: calibration.server.address().port, storePath: await tempStore('ml-atomic-cal-'), stopUsd: 100000 })
  );
  try {
    assert.equal((await requestJson(calibrationWorker, ANALYZE_BODY)).status, 200);
  } finally {
    calibrationWorker.close();
    calibration.server.close();
  }
  const callsPerAnalysis = calibration.state.calls;
  assert.ok(callsPerAnalysis > 0, 'calibration analysis must reach the provider');

  const stopCalls = Math.floor(callsPerAnalysis * 1.5);
  const storePath = await tempStore('ml-atomic-http-');
  const provider = jevProvider({ holdMs: 60 });
  await listen(provider.server);
  const port = provider.server.address().port;
  const w1 = await listen(liveWorker({ providerPort: port, storePath, stopUsd: stopCalls }));
  const w2 = await listen(liveWorker({ providerPort: port, storePath, stopUsd: stopCalls }));
  try {
    const results = await Promise.all([requestJson(w1, ANALYZE_BODY), requestJson(w2, ANALYZE_BODY)]);
    for (const r of results) assert.equal(r.status, 200);
    assert.ok(provider.state.calls <= stopCalls, `billed ${provider.state.calls} provider calls past the ${stopCalls}-call stop`);
    assert.ok((await readStore(storePath)).calls <= stopCalls);
    assert.equal((await readStore(storePath)).calls, provider.state.calls, 'durable spend equals billed calls after settlement');
    // The first reservation also covers retries where they fit, so the peer
    // sees either "would exceed" or "stopped"; both refuse before any call.
    const refused = results.filter((r) => r.body.abstentions.some((a) => BUDGET_REFUSAL.test(a.message)));
    assert.equal(refused.length, 1, 'exactly one of the overlapping analyses is refused at reservation');
  } finally {
    w1.close();
    w2.close();
    provider.server.close();
  }
});

function spawnReserveChild({ storePath, stopUsd, goPath, reserveSize }) {
  const code = `
    const { existsSync } = await import('node:fs');
    const { createTypesafeBudget } = await import(${JSON.stringify(BUDGET_MODULE_URL)});
    const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 100000, stopUsd: ${stopUsd}, storePath: ${JSON.stringify(storePath)} });
    process.stdout.write('READY;');
    while (!existsSync(${JSON.stringify(goPath)})) pause(1);
    let admitted = 0;
    let settled = 0;
    for (let i = 0; i < 1000; i += 1) {
      const r = budget.reserveCalls(${reserveSize});
      if (!r.admitted) {
        if (r.reason === 'store_unavailable') { process.stdout.write(JSON.stringify({ error: r.reason })); process.exit(2); }
        break;
      }
      admitted += r.reservedCalls;
      pause(3);
      const actual = i % 2 === 0 ? r.reservedCalls : r.reservedCalls - 1;
      budget.settleReservation(r.reservation, actual);
      settled += actual;
    }
    process.stdout.write(JSON.stringify({ admitted, settled }));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let markReady;
  const ready = new Promise((resolve) => (markReady = resolve));
  child.stdout.on('data', (d) => {
    out += d;
    if (out.includes('READY;')) markReady();
  });
  child.stderr.on('data', (d) => (err += d));
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => {
      markReady();
      if (exitCode !== 0) return reject(new Error(`reserve child exited ${exitCode}: ${out} ${err}`));
      resolve(JSON.parse(out.slice(out.indexOf('READY;') + 'READY;'.length)));
    });
  });
  return { ready, done };
}

test('#139/#150: real processes reserving on one store file never pass the stop and durable spend equals settled spend', async () => {
  const storePath = await tempStore('ml-atomic-proc-');
  const goPath = `${storePath}.go`;
  const stopUsd = 61;
  const children = Array.from({ length: 4 }, () => spawnReserveChild({ storePath, stopUsd, goPath, reserveSize: 3 }));
  await Promise.all(children.map((c) => c.ready));
  await writeFile(goPath, 'go', 'utf8');
  const results = await Promise.all(children.map((c) => c.done));
  const settled = results.reduce((sum, r) => sum + r.settled, 0);
  const durable = await readStore(storePath);
  assert.ok(durable.calls <= stopUsd, `durable calls ${durable.calls} passed the ${stopUsd}-call stop`);
  assert.equal(durable.calls, settled, 'every settled call is durable and nothing else is');
  assert.ok(results.filter((r) => r.admitted > 0).length >= 2, `reservations interleaved across processes: ${JSON.stringify(results)}`);
});

test('#188: a worker that rolls into the new month after a peer never wipes the peer spend', async () => {
  const storePath = await tempStore('ml-atomic-roll-');
  let clockA = SEPT;
  const opts = { estimatedUsdPerCall: 0.001, warnUsd: 20, stopUsd: 30, storePath };
  const workerA = createTypesafeBudget({ ...opts, now: () => clockA });
  const septReservation = workerA.reserveCalls(5);
  assert.equal(septReservation.admitted, true);
  workerA.settleReservation(septReservation.reservation, 5);
  let clockC = SEPT;
  const workerC = createTypesafeBudget({ ...opts, now: () => clockC });

  const workerB = createTypesafeBudget({ ...opts, now: () => OCT });
  workerB.recordCalls(14000);
  assert.equal((await readStore(storePath)).calls, 14000);

  clockA = OCT;
  assert.equal(workerA.isStoreUnavailable(), false);
  assert.equal(workerA.isStopped(), false);
  assert.equal(workerA.getSnapshot().calls, 14000);
  assert.deepEqual(await readStore(storePath), { version: 1, month: '2026-10', calls: 14000, estimatedTokens: 14000 * 1500, warnEmitted: false });

  const octReservation = workerA.reserveCalls(2);
  assert.equal(octReservation.admitted, true);
  workerA.settleReservation(octReservation.reservation, 2);
  assert.equal((await readStore(storePath)).calls, 14002);

  clockC = OCT;
  const firstActionAfterRoll = workerC.reserveCalls(1);
  assert.equal(firstActionAfterRoll.admitted, true);
  assert.equal((await readStore(storePath)).calls, 14003);
  workerC.settleReservation(firstActionAfterRoll.reservation, 1);
  assert.equal((await readStore(storePath)).calls, 14003);
});

test('a settle whose write fails once keeps the reservation charged and refuses later spend after the store recovers', async () => {
  const storePath = await tempStore('ml-atomic-settle-fault-');
  let failNextLock = false;
  const io = {
    openSync(path, flags, mode) {
      if (failNextLock && path.endsWith('.lock')) {
        failNextLock = false;
        throw Object.assign(new Error('injected lock failure'), { code: 'EACCES' });
      }
      return openSync(path, flags, mode);
    }
  };
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 0.001, warnUsd: 20, stopUsd: 30, storePath, io, now: () => SEPT });
  const admission = budget.reserveCalls(4);
  assert.equal(admission.admitted, true);
  failNextLock = true;
  budget.settleReservation(admission.reservation, 1);
  assert.equal(failNextLock, false, 'the injected failure fired during settle');
  assert.equal((await readStore(storePath)).calls, 4, 'the forgone refund leaves the full reservation durable');
  assert.deepEqual(budget.reserveCalls(1), { admitted: false, reason: 'store_unavailable' });
  assert.equal(budget.getSnapshot().storeUnavailable, true);
  assert.equal((await readStore(storePath)).calls, 4);
});

function timeoutConfig(perAnalysisTimeoutMs) {
  const config = loadConfig({ MEDIA_LENS_MODE: 'live', MEDIA_LENS_ENABLE_LIVE: 'true', MEDIA_LENS_TYPESAFE_API_KEY: 'k' });
  config.limits = { ...config.limits, perAnalysisTimeoutMs, maxJevCallsPerAnalysis: 160 };
  return config;
}

function spyingBudget(budget) {
  const seen = { reserved: null, settled: [] };
  return {
    seen,
    budget: {
      ...budget,
      reserveCalls(maxCalls, opts) {
        const r = budget.reserveCalls(maxCalls, opts);
        if (r.admitted) seen.reserved = r.reservedCalls;
        return r;
      },
      settleReservation(token, actual) {
        seen.settled.push(actual);
        return budget.settleReservation(token, actual);
      }
    }
  };
}

function jevResult(calls) {
  return {
    answersBySpanId: new Map(),
    failedSpanIds: new Set(),
    reviewSpanIds: new Set(),
    unavailableSpanIds: new Set(),
    dispositionsBySpanId: new Map(),
    calls,
    failures: 0,
    elapsedMs: 0,
    modelReported: 'jev-1.13.0',
    modelMatch: true,
    capReached: false
  };
}

async function multiSpanPrepared() {
  return prepareFromPastedText({ text: PARAGRAPHS.join('\n\n'), detectImpl: detectEnglish });
}

test('#139/#153/#182: a timeout whose adapter reports 150ms after abort bills the exact count and refunds the rest', async () => {
  const { budget, seen } = spyingBudget(createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000 }));
  const jevAdapter = {
    mode: 'live',
    analyzeSpans: (_spans, _artifact, { signal } = {}) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => setTimeout(() => resolve(jevResult(1)), 150), { once: true });
      })
  };
  const graph = await analyze({
    prepared: await multiSpanPrepared(),
    config: timeoutConfig(30),
    jevAdapter,
    newsjackAdapter: createNewsjackAdapter({ mode: 'disabled' }),
    typesafeBudget: budget,
    userAssertedPublic: true,
    consentAt: '2026-09-21T00:00:00.000Z'
  });
  assert.equal(budget.getSnapshot().calls, 1);
  assert.equal(graph.engine.jev.calls, 1);
  assert.ok(seen.reserved > 1, 'the reservation covers every span sent to Jev');
  assert.deepEqual(seen.settled, [1]);
});

test('#139/#153/#182: an adapter that never reports after a timeout keeps the full reservation charged', async () => {
  const { budget, seen } = spyingBudget(createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000 }));
  const settlements = [];
  const graph = await analyze({
    prepared: await multiSpanPrepared(),
    config: timeoutConfig(30),
    jevAdapter: { mode: 'live', analyzeSpans: () => new Promise(() => {}) },
    newsjackAdapter: createNewsjackAdapter({ mode: 'disabled' }),
    typesafeBudget: budget,
    onBudgetSettlement: (s) => settlements.push(s),
    userAssertedPublic: true,
    consentAt: '2026-09-21T00:00:00.000Z'
  });
  // The real counter first: the spies below only confirm how it got there.
  assert.ok(budget.getSnapshot().calls > 0);
  assert.equal(budget.getSnapshot().calls, seen.reserved);
  assert.deepEqual(seen.settled, [seen.reserved]);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].calls, seen.reserved);
  // Whether spans left the worker is unknown, and the graph says so.
  assert.equal(graph.engine.jev.mode, 'live');
  assert.equal(graph.engine.jev.calls, null);
  assert.deepEqual(graph.privacy.external_processing, [
    {
      recipient: 'typesafe.ai (Jev)',
      data_sent: 'Prepared public span text (capped length) and immediate surrounding context. No full article is persisted.',
      occurred: 'unknown'
    }
  ]);
  assert.deepEqual(validate(graph), { valid: true, errors: [] });
});

test('an adapter that throws before reporting keeps the full reservation charged', async () => {
  const { budget, seen } = spyingBudget(createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000 }));
  await assert.rejects(
    analyze({
      prepared: await multiSpanPrepared(),
      config: timeoutConfig(5000),
      jevAdapter: {
        mode: 'live',
        analyzeSpans: async () => {
          throw new Error('adapter crashed mid-flight');
        }
      },
      newsjackAdapter: createNewsjackAdapter({ mode: 'disabled' }),
      typesafeBudget: budget,
      userAssertedPublic: true,
      consentAt: '2026-09-21T00:00:00.000Z'
    }),
    /adapter crashed/
  );
  assert.ok(budget.getSnapshot().calls > 0);
  assert.equal(budget.getSnapshot().calls, seen.reserved);
  assert.deepEqual(seen.settled, [seen.reserved]);
});

test('settleReservation rejects a second settle and a forged token, and never drives the counter negative', async () => {
  const storePath = await tempStore('ml-atomic-token-');
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => SEPT });
  const r = budget.reserveCalls(4);
  assert.equal(r.admitted, true);
  assert.equal(Object.isFrozen(r.reservation), true);
  budget.settleReservation(r.reservation, 0);
  assert.equal((await readStore(storePath)).calls, 0);
  assert.throws(() => budget.settleReservation(r.reservation, 0), TypeError);
  assert.throws(() => budget.settleReservation(Object.freeze({}), 0), TypeError);
  assert.throws(() => budget.settleReservation(null, 0), TypeError);
  assert.throws(() => budget.settleReservation({ ...r.reservation }, 0), TypeError);

  const other = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => SEPT });
  const foreign = other.reserveCalls(2);
  assert.throws(() => budget.settleReservation(foreign.reservation, 0), TypeError);

  const r2 = budget.reserveCalls(3);
  assert.throws(() => budget.settleReservation(r2.reservation, -1), RangeError);
  assert.throws(() => budget.settleReservation(r2.reservation, 1.5), RangeError);
  assert.throws(() => budget.settleReservation(r2.reservation, Number.NaN), RangeError);
  budget.settleReservation(r2.reservation, 3);
  assert.equal((await readStore(storePath)).calls, 5);
  assert.ok(budget.getSnapshot().calls >= 0);
});

test('a reservation settled after the month rolls refunds only its own carried reservation and bills its calls to the new month', async () => {
  const storePath = await tempStore('ml-atomic-xmonth-');
  let clock = SEPT;
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => clock });
  const under = budget.reserveCalls(10);
  const over = budget.reserveCalls(10);
  assert.deepEqual(await readStore(storePath), { version: 1, month: '2026-09', calls: 20, estimatedTokens: 30000, warnEmitted: false, inFlightCalls: 20 });

  clock = OCT;
  budget.recordCalls(7);
  assert.equal((await readStore(storePath)).calls, 27, 'October starts with the 20 calls still in flight plus its own 7');
  budget.settleReservation(under.reservation, 4);
  const afterUnder = await readStore(storePath);
  assert.deepEqual({ month: afterUnder.month, calls: afterUnder.calls, inFlightCalls: afterUnder.inFlightCalls }, { month: '2026-10', calls: 21, inFlightCalls: 10 });
  assert.ok(afterUnder.calls >= 7 + 4, 'an under-run never lowers October below its own spend plus the calls that ran');
  budget.settleReservation(over.reservation, 13);
  const afterOver = await readStore(storePath);
  assert.equal(afterOver.calls, 7 + 4 + 13, 'every September-reserved call that ran is billed to October');
  assert.equal(Object.hasOwn(afterOver, 'inFlightCalls'), false);
});

test('open reservations carry across the month boundary so a peer cannot spend them twice', async () => {
  const storePath = await tempStore('ml-atomic-carry-');
  let clock = SEPT;
  const opts = { estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 4, storePath, now: () => clock };
  const w1 = createTypesafeBudget(opts);
  const w2 = createTypesafeBudget(opts);
  const held = w1.reserveCalls(3);
  assert.equal(held.admitted, true);
  assert.equal(held.month, '2026-09');

  clock = OCT;
  const refused = w2.reserveCalls(3);
  assert.equal(refused.admitted, false);
  assert.equal(refused.reason, 'would_exceed');

  w1.settleReservation(held.reservation, 1);
  const record = await readStore(storePath);
  assert.equal(record.month, '2026-10');
  assert.equal(record.calls, 1);
  assert.equal(Object.hasOwn(record, 'inFlightCalls'), false, 'the five-key schema is back once nothing is in flight');
  const admitted = w2.reserveCalls(3);
  assert.equal(admitted.admitted, true);
  assert.equal((await readStore(storePath)).calls, 4);
});

test('calls of unknown outcome settled just before midnight still count toward the next month', async () => {
  for (const durable of [true, false]) {
    const storePath = durable ? await tempStore('ml-atomic-hang-roll-') : null;
    let clock = SEPT;
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 4, storePath, now: () => clock });
    const peer = durable ? createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 4, storePath, now: () => clock }) : budget;
    const held = budget.reserveCalls(3);
    budget.settleReservation(held.reservation, 3, { callsUnknown: true });
    assert.equal(budget.getSnapshot().calls, 3);
    assert.throws(() => budget.settleReservation(held.reservation, 3), TypeError);

    clock = OCT;
    assert.equal(peer.getSnapshot().calls, 3, 'the hung calls may run, and be billed, after midnight');
    assert.deepEqual(peer.reserveCalls(2), { admitted: false, reason: 'would_exceed' });
    assert.equal(peer.reserveCalls(1).admitted, true);
  }
});

test('an open reservation carries into the next month only, even when every month is active', async () => {
  const NOV = Date.UTC(2026, 10, 1, 0, 1, 0);
  for (const durable of [true, false]) {
    const storePath = durable ? await tempStore('ml-atomic-carry-once-') : null;
    let clock = SEPT;
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 100, storePath, now: () => clock });
    const crashed = budget.reserveCalls(10);
    assert.equal(crashed.admitted, true);

    clock = OCT;
    const october = budget.reserveCalls(2);
    assert.equal(budget.getSnapshot().calls, 12);

    clock = NOV;
    assert.equal(budget.getSnapshot().calls, 2, 'November carries only the reservation October opened');
    budget.settleReservation(october.reservation, 1);
    assert.equal(budget.getSnapshot().calls, 1);
    budget.settleReservation(crashed.reservation, 4);
    assert.equal(budget.getSnapshot().calls, 5, 'a two-month-old settle refunds nothing and is charged in full');
  }
});

test('a carried reservation and one opened this month are released separately', async () => {
  const storePath = await tempStore('ml-atomic-split-');
  let clock = SEPT;
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 100, storePath, now: () => clock });
  const september = budget.reserveCalls(5);
  clock = OCT;
  const october = budget.reserveCalls(3);
  const open = await readStore(storePath);
  assert.deepEqual([open.calls, open.inFlightCalls, open.carriedCalls], [8, 8, 5]);
  budget.settleReservation(october.reservation, 1);
  const afterOctober = await readStore(storePath);
  assert.deepEqual([afterOctober.calls, afterOctober.inFlightCalls, afterOctober.carriedCalls], [6, 5, 5]);
  budget.settleReservation(september.reservation, 0);
  assert.deepEqual(await readStore(storePath), { version: 1, month: '2026-10', calls: 1, estimatedTokens: 1500, warnEmitted: false });
});

test('store records whose carried count is malformed or above the open count are refused', () => {
  const base = { version: 1, month: '2026-10', calls: 5, estimatedTokens: 0, warnEmitted: false, inFlightCalls: 3 };
  assert.deepEqual(sanitizeBudgetStoreRecord({ ...base, carriedCalls: 3 }), { ...base, carriedCalls: 3 });
  for (const carriedCalls of [4, -1, 1.5, '1', null]) {
    assert.equal(sanitizeBudgetStoreRecord({ ...base, carriedCalls }), null, String(carriedCalls));
  }
});

test('analyze() keeps a hung or crashed Jev call open across the month boundary', async () => {
  const adapters = {
    hang: () => new Promise(() => {}),
    crash: async () => {
      throw new Error('adapter crashed mid-flight');
    }
  };
  for (const [name, analyzeSpans] of Object.entries(adapters)) {
    let clock = SEPT;
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, now: () => clock });
    await analyze({
      prepared: await multiSpanPrepared(),
      config: timeoutConfig(30),
      jevAdapter: { mode: 'live', analyzeSpans },
      newsjackAdapter: createNewsjackAdapter({ mode: 'disabled' }),
      typesafeBudget: budget,
      userAssertedPublic: true,
      consentAt: '2026-09-21T00:00:00.000Z'
    }).catch((err) => assert.match(err.message, /adapter crashed/));
    const september = budget.getSnapshot().calls;
    assert.ok(september > 0, name);
    clock = OCT;
    assert.equal(budget.getSnapshot().calls, september, name);
  }
});

test('a store whose month is not a real calendar month is refused, latches unavailable and is never overwritten', async () => {
  for (const month of ['2026-00', '2026-13', '2026-99', '0000-01']) {
    const raw = { version: 1, month, calls: 0, estimatedTokens: 0, warnEmitted: false };
    assert.equal(sanitizeBudgetStoreRecord(raw), null, month);
    const storePath = await tempStore('ml-atomic-month-');
    const text = `${JSON.stringify(raw)}\n`;
    await writeFile(storePath, text, 'utf8');
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => SEPT });
    assert.equal(budget.isStoreUnavailable(), true, month);
    assert.deepEqual(budget.reserveCalls(1), { admitted: false, reason: 'store_unavailable' }, month);
    assert.equal(budget.isStoreUnavailable(), true, `${month} stays latched`);
    assert.equal(await readFile(storePath, 'utf8'), text, `${month} store left untouched`);
  }
});

test('a real live Jev adapter retrying HTTP 500s near the stop never sends more requests than the stop allows', async () => {
  const prepared = await multiSpanPrepared();
  const provider = { requests: 0, failing: false };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      provider.requests += 1;
      if (provider.failing) {
        res.writeHead(500, { 'content-type': 'application/json', 'retry-after-ms': '0' });
        res.end(JSON.stringify({ error: 'upstream' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'jev-1.13.0',
          answers: {
            influence_signal: { type: 'choice', choice: 'none', probabilities: { none: 1 }, confidence: 0.9 },
            is_quoted_or_attributed: { type: 'noul', noul: 0.05 }
          }
        })
      );
    });
  });
  await listen(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const base = timeoutConfig(10000);
  let lastGraph = null;
  const run = (stopUsd, maxJevCallsPerAnalysis) => {
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 100000, stopUsd });
    const jevAdapter = createJevAdapter({ mode: 'live', baseUrl, apiKey: 'test-key', concurrency: 4 });
    return analyze({
      prepared,
      config: maxJevCallsPerAnalysis ? { ...base, limits: { ...base.limits, maxJevCallsPerAnalysis } } : base,
      jevAdapter,
      newsjackAdapter: createNewsjackAdapter({ mode: 'disabled' }),
      typesafeBudget: budget,
      userAssertedPublic: true,
      consentAt: '2026-09-21T00:00:00.000Z'
    }).then((graph) => {
      lastGraph = graph;
      return budget;
    });
  };
  try {
    await run(100000);
    const spans = provider.requests;
    assert.ok(spans > 1, 'calibration must reach the provider once per span');

    provider.requests = 0;
    provider.failing = true;
    const stop = spans + 1;
    const budget = await run(stop);
    assert.ok(provider.requests <= stop, `${provider.requests} HTTP requests past the ${stop}-call stop`);
    assert.ok(provider.requests < spans * JEV_MAX_RETRY_ATTEMPTS, 'the cap, not the retry limit, stopped the retries');
    assert.equal(budget.getSnapshot().calls, provider.requests, 'every HTTP attempt is billed');
    assert.match(lastGraph.abstentions[0].message, /monthly budget did not cover the retries/);

    await run(spans * JEV_MAX_RETRY_ATTEMPTS - 1, spans);
    assert.match(lastGraph.abstentions[0].message, /monthly budget did not cover the retries/, 'the budget is named even when spans equal the call cap');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }
});

test('two workers sharing one store and posting pasted text concurrently near the stop never bill past it', async () => {
  const storePath = await tempStore('ml-atomic-pasted-');
  const provider = jevProvider({ holdMs: 30 });
  await listen(provider.server);
  const port = provider.server.address().port;
  const stopCalls = 2;
  const w1 = await listen(liveWorker({ providerPort: port, storePath, stopUsd: stopCalls }));
  const w2 = await listen(liveWorker({ providerPort: port, storePath, stopUsd: stopCalls }));
  const body = { user_asserted_public: true, mode: 'pasted_text', text: PARAGRAPHS.join('\n\n') };
  try {
    const results = await Promise.all([requestJson(w1, body), requestJson(w2, body)]);
    // Live pasted text stays gated off until its own review, so neither
    // request may reach Jev or the budget.
    for (const r of results) {
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'live_pasted_text_disabled');
    }
    assert.equal(provider.state.calls, 0);
    assert.ok(provider.state.calls <= stopCalls);
    await assert.rejects(readFile(storePath, 'utf8'), { code: 'ENOENT' }, 'nothing was reserved or settled');
  } finally {
    w1.close();
    w2.close();
    provider.server.close();
  }
});

async function runningWorkerNearStop() {
  const storePath = await tempStore('media-lens-budget-lost-');
  const opts = { estimatedUsdPerCall: 1, warnUsd: 100, stopUsd: 10, storePath, now: () => SEPT };
  const budget = createTypesafeBudget(opts);
  budget.recordCalls(2);
  const older = await readFile(storePath, 'utf8');
  budget.recordCalls(8);
  assert.equal(budget.isStopped(), true);
  return { storePath, opts, budget, older };
}

test('a store that vanishes under a running worker stops spend instead of starting a new allowance', async () => {
  const { storePath, budget } = await runningWorkerNearStop();
  await rename(storePath, `${storePath}.moved`);
  assert.deepEqual(budget.reserveCalls(1), { admitted: false, reason: 'store_unavailable' });
  assert.equal(budget.isStoreUnavailable(), true);
  assert.equal(budget.getSnapshot().calls, 10);
  await assert.rejects(readFile(storePath, 'utf8'), { code: 'ENOENT' }, 'a lost store is not recreated');
});

test('an older copy restored under a running worker stops spend and is not overwritten', async () => {
  for (const act of [(b) => b.reserveCalls(1), (b) => b.getSnapshot()]) {
    const { storePath, budget, older } = await runningWorkerNearStop();
    await writeFile(storePath, older, 'utf8');
    act(budget);
    assert.equal(budget.isStoreUnavailable(), true);
    assert.equal(budget.getSnapshot().calls, 10);
    assert.equal(budget.reserveCalls(1).admitted, false);
    assert.equal(await readFile(storePath, 'utf8'), older);
  }
});

test('an older copy missing this worker\'s open calls stops spend even when finished calls match', async () => {
  for (const callsUnknown of [true, false]) {
    const storePath = await tempStore('media-lens-budget-open-lost-');
    const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 100, stopUsd: 10, storePath, now: () => SEPT });
    budget.recordCalls(1);
    const older = await readFile(storePath, 'utf8');
    const held = budget.reserveCalls(9);
    if (callsUnknown) budget.settleReservation(held.reservation, 9, { callsUnknown });
    await writeFile(storePath, older, 'utf8');
    assert.equal(budget.reserveCalls(1).admitted, false);
    assert.equal(budget.isStoreUnavailable(), true);
    assert.equal(budget.getSnapshot().calls, 10);
    assert.equal(await readFile(storePath, 'utf8'), older);
  }
});

test('an older copy missing calls this worker carried over the month turn stops spend', async () => {
  const storePath = await tempStore('media-lens-budget-carried-lost-');
  let nowMs = SEPT;
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 100, stopUsd: 10, storePath, now: () => nowMs });
  const held = budget.reserveCalls(9);
  budget.settleReservation(held.reservation, 9, { callsUnknown: true });
  nowMs = OCT;
  assert.equal(budget.getSnapshot().calls, 9);
  await writeFile(storePath, JSON.stringify({ version: 1, month: '2026-10', calls: 0, estimatedTokens: 0, warnEmitted: false }), 'utf8');
  assert.equal(budget.reserveCalls(1).admitted, false);
  assert.equal(budget.isStoreUnavailable(), true);
});

test('a store from an earlier month restored after the month turned stops spend', async () => {
  const storePath = await tempStore('media-lens-budget-old-month-');
  let nowMs = SEPT;
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 100, stopUsd: 10, storePath, now: () => nowMs });
  budget.recordCalls(1);
  const september = await readFile(storePath, 'utf8');
  nowMs = OCT;
  budget.recordCalls(10);
  await writeFile(storePath, september, 'utf8');
  assert.equal(budget.reserveCalls(1).admitted, false);
  assert.equal(budget.isStoreUnavailable(), true);
});

test('peer refunds, unknown outcomes and month turns never look like a lost store', async () => {
  const storePath = await tempStore('media-lens-budget-continuity-');
  let nowMs = SEPT;
  const opts = { estimatedUsdPerCall: 1, warnUsd: 100, stopUsd: 100, storePath, now: () => nowMs };
  const a = createTypesafeBudget(opts);
  const b = createTypesafeBudget(opts);
  const heldA = a.reserveCalls(20);
  const heldB = b.reserveCalls(30);
  assert.equal(a.getSnapshot().calls, 50);
  b.settleReservation(heldB.reservation, 0);
  assert.equal(a.getSnapshot().calls, 20);
  const unknownB = b.reserveCalls(5);
  b.settleReservation(unknownB.reservation, 5, { callsUnknown: true });
  assert.equal(a.getSnapshot().calls, 25);
  nowMs = OCT;
  assert.equal(a.getSnapshot().calls, 25);
  assert.equal(a.wouldExceed(1), false);
  a.settleReservation(heldA.reservation, 1);
  assert.equal(b.getSnapshot().calls, 6);
  assert.equal(b.reserveCalls(1).admitted, true);
  assert.equal(a.isStoreUnavailable(), false);
  assert.equal(b.isStoreUnavailable(), false);
});

test('a store dated after the clock fails closed and is never overwritten', async () => {
  const storePath = await tempStore('ml-atomic-clock-');
  const future = { version: 1, month: '2026-10', calls: 3, estimatedTokens: 4500, warnEmitted: false };
  await writeFile(storePath, `${JSON.stringify(future)}\n`, 'utf8');
  const budget = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => SEPT });
  assert.equal(budget.isStoreUnavailable(), true);
  assert.deepEqual(budget.reserveCalls(1), { admitted: false, reason: 'store_unavailable' });
  assert.deepEqual(await readStore(storePath), future);

  let lagging = SEPT;
  const laggingWorker = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, storePath, now: () => lagging });
  assert.deepEqual(laggingWorker.reserveCalls(1), { admitted: false, reason: 'store_unavailable' });
  lagging = OCT;
  assert.equal(laggingWorker.isStoreUnavailable(), false, 'a worker behind the store recovers once its clock catches up');
  assert.equal(laggingWorker.reserveCalls(1).admitted, true);
  assert.equal((await readStore(storePath)).calls, 4);

  let clock = OCT;
  const memory = createTypesafeBudget({ estimatedUsdPerCall: 1, warnUsd: 1000, stopUsd: 2000, now: () => clock });
  assert.equal(memory.reserveCalls(1).admitted, true);
  clock = SEPT;
  assert.deepEqual(memory.reserveCalls(1), { admitted: false, reason: 'store_unavailable' });
  assert.equal(memory.isStoreUnavailable(), true);
});

test('malformed budget constructor values throw RangeError', () => {
  for (const bad of [Number.NaN, -1, 0, Infinity, '0.002', null]) {
    assert.throws(() => createTypesafeBudget({ estimatedUsdPerCall: bad }), RangeError, `estimatedUsdPerCall=${String(bad)}`);
  }
  for (const key of ['warnUsd', 'stopUsd']) {
    for (const bad of [Number.NaN, -0.01, Infinity, '30']) {
      assert.throws(() => createTypesafeBudget({ [key]: bad }), RangeError, `${key}=${String(bad)}`);
    }
  }
  for (const bad of [1.5, -1, Number.NaN, '1500']) {
    assert.throws(() => createTypesafeBudget({ estimatedTokensPerCall: bad }), RangeError, `estimatedTokensPerCall=${String(bad)}`);
  }
  const budget = createTypesafeBudget();
  for (const bad of [-1, 1.5, Number.NaN, '3', Infinity]) {
    assert.throws(() => budget.reserveCalls(bad), RangeError, `reserveCalls(${String(bad)})`);
  }
});

test('malformed budget env values throw RangeError without echoing the raw value', () => {
  const cases = [
    ['MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD', '30abc-secret'],
    ['MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD', '-5'],
    ['MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD', 'Infinity'],
    ['MEDIA_LENS_TYPESAFE_BUDGET_WARN_USD', '1e3'],
    ['MEDIA_LENS_TYPESAFE_ESTIMATED_USD_PER_CALL', '0.000'],
    ['MEDIA_LENS_TYPESAFE_ESTIMATED_USD_PER_CALL', 'NaN'],
    ['MEDIA_LENS_TYPESAFE_ESTIMATED_TOKENS_PER_CALL', '1500x']
  ];
  for (const [name, raw] of cases) {
    assert.throws(
      () => loadConfig({ [name]: raw }),
      (err) => err instanceof RangeError && err.message.includes(name) && !err.message.includes(raw),
      `${name}=${raw}`
    );
  }
  assert.equal(loadConfig({ MEDIA_LENS_TYPESAFE_BUDGET_STOP_USD: '30.5' }).typesafeBudget.stopUsd, 30.5);
  assert.equal(loadConfig({}).typesafeBudget.stopUsd, 30);
});
