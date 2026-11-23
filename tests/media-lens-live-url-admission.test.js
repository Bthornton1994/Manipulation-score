import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, preparePayload } from '../media-lens/worker/server.js';
import { loadConfig } from '../media-lens/worker/config.js';
import { createAuditLogger } from '../media-lens/worker/audit.js';
import { claimFetchSlot, createLiveUrlAdmissionController } from '../media-lens/worker/rate-limit.js';
import { rateLimitHostKeys } from '../media-lens/worker/host-key.js';
import { TRAFILATURA_VERSION } from '../media-lens/worker/trafilatura-extract.js';
import { runLiveUrlModel } from '../media-lens/formal/run-models.js';

function requestJson(server, body) {
  return new Promise((resolve, reject) => {
    const { address, port } = server.address();
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: address,
        port,
        method: 'POST',
        path: '/analyze',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function liveUrlConfig(env, limits) {
  const config = loadConfig({
    MEDIA_LENS_MODE: 'live',
    MEDIA_LENS_ENABLE_LIVE: 'true',
    MEDIA_LENS_ENABLE_LIVE_URL: 'true',
    MEDIA_LENS_TYPESAFE_API_KEY: 'sk-test-key-not-for-logs',
    MEDIA_LENS_PORT: '0',
    ...env
  });
  config.limits = { ...config.limits, maxAnalysesPerMinute: 100, ...limits };
  return config;
}

function collectAudit() {
  const lines = [];
  return {
    logger: createAuditLogger({ write: (line) => lines.push(line) }),
    rateLimits: () => lines.map((line) => JSON.parse(line)).filter((e) => e.event === 'rate_limit').map((e) => e.limiter)
  };
}

const fetchFails = async () => {
  throw Object.assign(new Error('mocked fetch failure'), { code: 'FETCH_ERROR' });
};

const url = (host) => ({ user_asserted_public: true, mode: 'url', url: `https://${host}/article` });

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

test('PR #175/#199: a per-host 429 leaves the worker-wide live-URL quota untouched', async () => {
  const audit = collectAudit();
  const config = liveUrlConfig({}, { maxLiveUrlPerMinute: 3, maxLiveUrlPerHostPerMinute: 1, maxConcurrentLiveUrl: 1 });
  const server = await listen(createServer(config, { auditLogger: audit.logger, fetchArticle: fetchFails }));
  try {
    assert.equal((await requestJson(server, url('www.alpha.example'))).status, 200);
    const sibling = await requestJson(server, url('news.alpha.example'));
    assert.equal(sibling.status, 429);
    assert.equal(sibling.body.error, 'rate_limited');
    assert.equal(sibling.body.message, 'Too many live URL attempts for this host. Wait a minute and try again.');
    assert.equal((await requestJson(server, url('beta.example'))).status, 200);
    assert.equal((await requestJson(server, url('gamma.example'))).status, 200, 'the host 429 must not have spent a global slot');
    const fourth = await requestJson(server, url('delta.example'));
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.message, 'Too many live URL attempts. Wait a minute and try again.');
    assert.deepEqual(audit.rateLimits(), ['live_url_host', 'live_url']);
  } finally {
    server.close();
  }
});

test('PR #172: a concurrency 429 spends neither global nor per-host quota', async () => {
  const audit = collectAudit();
  const gate = deferred();
  const entered = deferred();
  const config = liveUrlConfig({}, { maxLiveUrlPerMinute: 2, maxLiveUrlPerHostPerMinute: 1, maxConcurrentLiveUrl: 1 });
  const server = await listen(
    createServer(config, {
      auditLogger: audit.logger,
      fetchArticle: async (target) => {
        if (target.includes('slow.example')) {
          entered.resolve();
          await gate.promise;
        }
        return fetchFails();
      }
    })
  );
  try {
    const slow = requestJson(server, url('slow.example'));
    await entered.promise;
    const busy = await requestJson(server, url('beta.example'));
    assert.equal(busy.status, 429);
    assert.equal(busy.body.message, 'A live URL fetch is already in progress on this worker.');
    gate.resolve();
    assert.equal((await slow).status, 200);
    assert.equal((await requestJson(server, url('beta.example'))).status, 200, 'beta.example host quota and the second global slot must be unspent');
    assert.deepEqual(audit.rateLimits(), ['live_url_concurrent']);
  } finally {
    gate.resolve();
    server.close();
  }
});

test('PR #127: URLs rejected by parse, SSRF policy or allowlist spend no live-URL quota', async () => {
  const config = liveUrlConfig({ MEDIA_LENS_URL_ALLOWLIST: 'allowed.example' }, { maxLiveUrlPerMinute: 1, maxLiveUrlPerHostPerMinute: 1, maxConcurrentLiveUrl: 1 });
  const server = await listen(createServer(config, { auditLogger: createAuditLogger({ write: () => {} }), fetchArticle: fetchFails }));
  try {
    for (const rejected of ['https://denied.example/a', 'ftp://allowed.example/a', 'http://127.0.0.1/secret', 'not a url']) {
      const res = await requestJson(server, { user_asserted_public: true, mode: 'url', url: rejected });
      assert.equal(res.status, 400, `${rejected} should be rejected before admission`);
    }
    assert.equal((await requestJson(server, url('allowed.example'))).status, 200);
    assert.equal((await requestJson(server, url('allowed.example'))).status, 429);
  } finally {
    server.close();
  }
});

test('kill switch rejects URL mode without spending quota', async () => {
  const config = liveUrlConfig({ MEDIA_LENS_KILL_SWITCH: 'true' }, { maxLiveUrlPerMinute: 1, maxLiveUrlPerHostPerMinute: 1, maxConcurrentLiveUrl: 1 });
  let fetchHits = 0;
  const server = await listen(
    createServer(config, {
      auditLogger: createAuditLogger({ write: () => {} }),
      fetchArticle: async () => {
        fetchHits += 1;
        return fetchFails();
      }
    })
  );
  try {
    for (let i = 0; i < 3; i += 1) {
      const res = await requestJson(server, url('beta.example'));
      assert.notEqual(res.status, 200);
      assert.notEqual(res.status, 429, 'a kill-switch rejection must come before admission, never as a rate limit');
    }
    assert.equal(fetchHits, 0);
  } finally {
    server.close();
  }
});

test('PR #124 (Codex P2): the fetch slot is released before Jev analysis starts', async () => {
  const providerEntered = deferred();
  const providerGate = deferred();
  let providerCalls = 0;
  const provider = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      providerCalls += 1;
      providerEntered.resolve();
      await providerGate.promise;
      const options = ['loaded_moralized', 'fear_threat', 'urgency', 'false_dilemma', 'identity_ingroup', 'scapegoating_dehumanizing',
        'certainty_beyond_evidence', 'vague_authority', 'anecdote_generalization', 'bandwagon', 'adversarial_conflict_framing', 'none'];
      const probabilities = Object.fromEntries(options.map((o) => [o, o === 'none' ? 0.89 : 0.01]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'jev-1.13.0',
        answers: {
          influence_signal: { type: 'choice', choice: 'none', probabilities, confidence: 0.89 },
          is_quoted_or_attributed: { type: 'noul', noul: 0.05 }
        }
      }));
    });
  });
  await listen(provider);
  const paragraphs = [
    'The regional transport authority published its annual maintenance report on Tuesday, covering bridges, tunnels, and ferry piers across the district.',
    'The report lists inspection dates for each structure and notes which repairs were completed during the year and which were moved to the next budget cycle.',
    'Engineers inspected the main suspension cables twice and recorded the results in the authority public asset register for the coming year.'
  ];
  const html = `<!doctype html><html lang="en"><head><title>Maintenance report</title></head><body><main><article>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</article></main></body></html>`;
  const config = liveUrlConfig(
    { MEDIA_LENS_TYPESAFE_BASE_URL: `http://127.0.0.1:${provider.address().port}` },
    { maxLiveUrlPerMinute: 10, maxLiveUrlPerHostPerMinute: 10, maxConcurrentLiveUrl: 1 }
  );
  const server = await listen(
    createServer(config, {
      auditLogger: createAuditLogger({ write: () => {} }),
      typesafeBudget: {
        reserveCalls: (maxCalls) => ({ admitted: true, reservation: Object.freeze({}), reservedCalls: maxCalls, month: '2026-09' }),
        settleReservation: () => ({ shouldWarn: false })
      },
      extractImpl: async () => ({
        status: 'ok',
        text: paragraphs.join('\n'),
        title: 'Maintenance report',
        extractor_version: TRAFILATURA_VERSION,
        detected_language: 'en',
        html_lang: 'en'
      }),
      fetchArticle: async (target) => {
        if (target.includes('analyzing.example')) {
          return { html, contentType: 'text/html', fetchStatus: '200', fetchedAt: new Date().toISOString() };
        }
        return fetchFails();
      }
    })
  );
  try {
    const analyzing = requestJson(server, url('analyzing.example'));
    await providerEntered.promise;
    const next = await requestJson(server, url('next.example'));
    assert.equal(next.status, 200, `a second fetch must be admitted while the first is in Jev analysis, got ${next.status} ${JSON.stringify(next.body)}`);
    providerGate.resolve();
    assert.equal((await analyzing).status, 200);
    assert.ok(providerCalls > 0);
  } finally {
    providerGate.resolve();
    server.close();
    provider.close();
  }
});

test('an unexpected fetch exception still frees the slot for the next request', async () => {
  const config = liveUrlConfig({}, { maxLiveUrlPerMinute: 10, maxLiveUrlPerHostPerMinute: 10, maxConcurrentLiveUrl: 1 });
  const server = await listen(
    createServer(config, {
      auditLogger: createAuditLogger({ write: () => {} }),
      fetchArticle: async (target) => {
        if (target.includes('boom.example')) throw new Error('unexpected');
        return fetchFails();
      }
    })
  );
  try {
    await requestJson(server, url('boom.example'));
    assert.equal((await requestJson(server, url('beta.example'))).status, 200);
  } finally {
    server.close();
  }
});

test('controller contract: denial changes nothing, admission commits all gates, release is idempotent', () => {
  let t = 0;
  const controller = createLiveUrlAdmissionController({ maxGlobal: 2, maxPerHost: 1, maxConcurrent: 1, now: () => t });
  const a = controller.tryAdmit(rateLimitHostKeys('www.alpha.example'));
  assert.equal(a.admitted, true);
  const before = controller.inspect();
  assert.deepEqual(controller.tryAdmit(rateLimitHostKeys('news.alpha.example')), { admitted: false, reason: 'host_rate_limit' });
  assert.deepEqual(controller.tryAdmit(rateLimitHostKeys('beta.example')), { admitted: false, reason: 'concurrency_limit' });
  assert.deepEqual(controller.inspect(), before);
  a.releaseFetchSlot();
  a.releaseFetchSlot();
  assert.equal(controller.inspect().inFlight, 0);
  assert.throws(() => controller.tryAdmit([]), TypeError);
  t += 60_000;
  assert.deepEqual(controller.inspect(), { global: 0, hosts: {}, inFlight: 0 });
});

test('malformed limits throw at construction and 0 admits nothing', () => {
  const base = { maxGlobal: 1, maxPerHost: 1, maxConcurrent: 1 };
  for (const field of ['maxGlobal', 'maxPerHost', 'maxConcurrent', 'maxHostKeys']) {
    for (const bad of [NaN, Infinity, -1, 0.5, '1', undefined]) {
      if (field === 'maxHostKeys' && bad === undefined) continue;
      assert.throws(() => createLiveUrlAdmissionController({ ...base, [field]: bad }), RangeError, `${field}=${String(bad)}`);
    }
  }
  for (const windowMs of [0, -1, NaN, Infinity, '60000']) {
    assert.throws(() => createLiveUrlAdmissionController({ ...base, windowMs }), RangeError, `windowMs=${String(windowMs)}`);
  }
  for (const now of [0, 'Date.now', null]) {
    assert.throws(() => createLiveUrlAdmissionController({ ...base, now }), TypeError);
  }
  for (const [field, reason] of [['maxGlobal', 'global_rate_limit'], ['maxPerHost', 'host_rate_limit'], ['maxConcurrent', 'concurrency_limit']]) {
    const controller = createLiveUrlAdmissionController({ ...base, [field]: 0, now: () => 0 });
    assert.deepEqual(controller.tryAdmit(['a.example']), { admitted: false, reason });
    assert.deepEqual(controller.inspect(), { global: 0, hosts: {}, inFlight: 0 });
  }
  const noKeys = createLiveUrlAdmissionController({ ...base, maxHostKeys: 0, now: () => 0 });
  assert.deepEqual(noKeys.tryAdmit(['a.example']), { admitted: false, reason: 'host_rate_limit' });
});

test('a full host-key map fails closed without spending global quota', () => {
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 5, maxConcurrent: 10, maxHostKeys: 2, now: () => 0 });
  assert.equal(controller.tryAdmit(['a.example', 'b.example']).admitted, true);
  assert.deepEqual(controller.tryAdmit(['c.example']), { admitted: false, reason: 'host_rate_limit' });
  assert.deepEqual(controller.tryAdmit(['a.example', 'c.example']), { admitted: false, reason: 'host_rate_limit' });
  assert.deepEqual(controller.inspect(), { global: 1, hosts: { 'a.example': 1, 'b.example': 1 }, inFlight: 1 });
  assert.equal(controller.tryAdmit(['a.example']).admitted, true, 'known keys still admit while the map is full');
});

test('duplicate host keys count once and malformed host keys throw', () => {
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 1, maxConcurrent: 10, maxHostKeys: 1, now: () => 0 });
  assert.equal(controller.tryAdmit(['a.example', 'a.example']).admitted, true);
  assert.deepEqual(controller.inspect().hosts, { 'a.example': 1 });
  for (const bad of [[], [''], [1], ['a.example', null], 'a.example', undefined]) {
    assert.throws(() => controller.tryAdmit(bad), TypeError, JSON.stringify(bad));
  }
  assert.equal(controller.inspect().global, 1);
});

test('host windows expire on their own schedule and each admission reads the clock once', () => {
  let t = 0;
  let reads = 0;
  const controller = createLiveUrlAdmissionController({
    maxGlobal: 100,
    maxPerHost: 1,
    maxConcurrent: 100,
    windowMs: 1000,
    now: () => {
      reads += 1;
      return t;
    }
  });
  reads = 0;
  assert.equal(controller.tryAdmit(['a.example']).admitted, true);
  assert.equal(reads, 1, 'one clock sample per admission');
  t = 500;
  assert.equal(controller.tryAdmit(['b.example']).admitted, true);
  t = 999;
  assert.equal(controller.tryAdmit(['a.example']).admitted, false);
  t = 1000;
  assert.equal(controller.tryAdmit(['a.example']).admitted, true, 'a.example window opened at 0');
  assert.equal(controller.tryAdmit(['b.example']).admitted, false, 'b.example window opened at 500 and is still live');
  t = 1500;
  assert.equal(controller.tryAdmit(['b.example']).admitted, true);

  let tick = 0;
  const advancing = createLiveUrlAdmissionController({ maxGlobal: 1, maxPerHost: 1, maxConcurrent: 1, windowMs: 1, now: () => (tick += 1) });
  assert.equal(advancing.tryAdmit(['a.example']).admitted, true, 'gates must agree on one timestamp even when the clock moves on every read');
});

test('a stale double release cannot free a slot owned by a second request', () => {
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 10, maxConcurrent: 1, now: () => 0 });
  const first = controller.tryAdmit(['a.example']);
  first.releaseFetchSlot();
  const second = controller.tryAdmit(['b.example']);
  assert.equal(second.admitted, true);
  first.releaseFetchSlot();
  assert.equal(controller.inspect().inFlight, 1);
  assert.deepEqual(controller.tryAdmit(['c.example']), { admitted: false, reason: 'concurrency_limit' });
  second.releaseFetchSlot();
  assert.equal(controller.inspect().inFlight, 0);
});

test('runWithFetchSlot frees the slot after a sync throw, an async rejection or a return, and slots cannot be forged or reused', async () => {
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 10, maxConcurrent: 1, now: () => 0 });
  await assert.rejects(controller.runWithFetchSlot(['a.example'], () => {
    throw new Error('sync');
  }), /sync/);
  assert.equal(controller.inspect().inFlight, 0);
  await assert.rejects(controller.runWithFetchSlot(['a.example'], async () => {
    throw new Error('async');
  }), /async/);
  assert.equal(controller.inspect().inFlight, 0);

  let captured;
  const result = await controller.runWithFetchSlot(['a.example'], (slot) => {
    captured = slot;
    assert.throws(() => claimFetchSlot(slot, ['b.example']), /different host keys/);
    claimFetchSlot(slot, ['a.example', 'a.example']);
    assert.throws(() => claimFetchSlot(slot, ['a.example']), /already claimed/);
    assert.equal(controller.inspect().inFlight, 1);
    return 'ok';
  });
  assert.deepEqual(result, { admitted: true, value: 'ok' });
  assert.equal(controller.inspect().inFlight, 0);
  assert.throws(() => claimFetchSlot(captured, ['a.example']), /already released/);
  assert.throws(() => claimFetchSlot({ held: true }, ['a.example']), /issued by liveUrlAdmission\.runWithFetchSlot/);
  assert.throws(() => claimFetchSlot(undefined, ['a.example']), TypeError);
  assert.throws(() => {
    captured.held = true;
  }, TypeError);

  await assert.rejects(controller.runWithFetchSlot(['a.example'], 'not a function'), TypeError);
  assert.deepEqual(controller.inspect().global, 3, 'a missing callback spends nothing');

  const exhausted = createLiveUrlAdmissionController({ maxGlobal: 0, maxPerHost: 1, maxConcurrent: 1, now: () => 0 });
  let ran = false;
  assert.deepEqual(await exhausted.runWithFetchSlot(['a.example'], () => (ran = true)), { admitted: false, reason: 'global_rate_limit' });
  assert.equal(ran, false);
});

test('preparePayload refuses a URL fetch outside runWithFetchSlot', async () => {
  const config = liveUrlConfig({}, {});
  let fetched = false;
  const fetchArticle = async () => {
    fetched = true;
    return fetchFails();
  };
  await assert.rejects(preparePayload({ payload: url('a.example'), config, fetchArticle }), TypeError);
  let leaked;
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 10, maxConcurrent: 1, now: () => 0 });
  await controller.runWithFetchSlot(rateLimitHostKeys('a.example'), (slot) => (leaked = slot));
  await assert.rejects(preparePayload({ payload: url('a.example'), config, fetchArticle, fetchSlot: leaked }), TypeError);
  await assert.rejects(preparePayload({ payload: url('a.example'), config, fetchArticle, fetchSlot: { held: true } }), TypeError);
  assert.equal(fetched, false);
});

test('one fetch slot allows exactly one URL fetch, even when two preparePayload calls race on it', async () => {
  const config = liveUrlConfig({}, {});
  let fetches = 0;
  const gate = deferred();
  const fetchArticle = async () => {
    fetches += 1;
    await gate.promise;
    return fetchFails();
  };
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 10, maxConcurrent: 1, now: () => 0 });
  const outcome = await controller.runWithFetchSlot(rateLimitHostKeys('a.example'), async (fetchSlot) => {
    const first = preparePayload({ payload: url('a.example'), config, fetchArticle, fetchSlot });
    const second = preparePayload({ payload: url('a.example'), config, fetchArticle, fetchSlot });
    const settled = Promise.allSettled([first, second]);
    await new Promise((resolve) => setImmediate(resolve));
    const fetchesWhileFirstInFlight = fetches;
    gate.resolve();
    return [...(await settled), fetchesWhileFirstInFlight];
  });
  assert.equal(outcome.admitted, true);
  const [first, second, fetchesWhileFirstInFlight] = outcome.value;
  assert.equal(fetchesWhileFirstInFlight, 1, 'the second call must not start a fetch while the first holds the slot');
  assert.equal(first.status, 'rejected');
  assert.equal(first.reason.code, 'FETCH_ERROR');
  assert.equal(second.status, 'rejected');
  assert.ok(second.reason instanceof TypeError);
  assert.match(second.reason.message, /already claimed/);
  assert.equal(fetches, 1);
});

test('a fetch slot admitted for host A cannot fetch host B', async () => {
  const config = liveUrlConfig({}, {});
  let fetches = 0;
  const fetchArticle = async () => {
    fetches += 1;
    return fetchFails();
  };
  const controller = createLiveUrlAdmissionController({ maxGlobal: 10, maxPerHost: 10, maxConcurrent: 1, now: () => 0 });
  const outcome = await controller.runWithFetchSlot(rateLimitHostKeys('www.alpha.example'), (fetchSlot) =>
    preparePayload({ payload: url('beta.example'), config, fetchArticle, fetchSlot }).then(
      () => 'fetched',
      (err) => err
    )
  );
  assert.ok(outcome.value instanceof TypeError);
  assert.match(outcome.value.message, /different host keys/);
  assert.equal(fetches, 0);
});

test('rate and concurrency env limits parse as strict integers and fail closed on anything else', () => {
  const names = [
    ['MEDIA_LENS_MAX_ANALYSES_PER_MINUTE', 'maxAnalysesPerMinute'],
    ['MEDIA_LENS_MAX_LIVE_URL_PER_MINUTE', 'maxLiveUrlPerMinute'],
    ['MEDIA_LENS_MAX_LIVE_URL_PER_HOST_PER_MINUTE', 'maxLiveUrlPerHostPerMinute'],
    ['MEDIA_LENS_MAX_CONCURRENT_LIVE_URL', 'maxConcurrentLiveUrl'],
    ['MEDIA_LENS_MAX_STORY_DISCOVERY_PER_MINUTE', 'maxStoryDiscoveryPerMinute']
  ];
  const defaults = loadConfig({}).limits;
  for (const [envName, key] of names) {
    for (const bad of ['NaN', '1.5', '-1', 'Infinity', '10px', '1e3', '0x10']) {
      assert.throws(
        () => loadConfig({ [envName]: bad }),
        (err) => err instanceof RangeError && err.message.startsWith(`Invalid ${envName}: expected integer in [`) && !err.message.includes(bad),
        `${envName}=${bad}`
      );
    }
    assert.equal(loadConfig({ [envName]: '0' }).limits[key], 0, `${envName}=0 denies all`);
    assert.equal(loadConfig({ [envName]: ' 7 ' }).limits[key], 7);
    assert.equal(loadConfig({ [envName]: '' }).limits[key], defaults[key]);
    assert.equal(loadConfig({}).limits[key], defaults[key]);
    assert.ok(Number.isInteger(defaults[key]) && defaults[key] > 0, `${key} default`);
  }
});

test('a synchronous fetch throw over HTTP still frees the slot for the next request', async () => {
  const config = liveUrlConfig({}, { maxLiveUrlPerMinute: 10, maxLiveUrlPerHostPerMinute: 10, maxConcurrentLiveUrl: 1 });
  const server = await listen(
    createServer(config, {
      auditLogger: createAuditLogger({ write: () => {} }),
      fetchArticle: (target) => {
        if (target.includes('boom.example')) throw new Error('sync unexpected');
        return fetchFails();
      }
    })
  );
  try {
    await requestJson(server, url('boom.example'));
    assert.equal((await requestJson(server, url('beta.example'))).status, 200);
  } finally {
    server.close();
  }
});

test('verify:models reproduces every baseline bug and finds no controller violation', async () => {
  assert.deepEqual(await runLiveUrlModel({ log: () => {} }), []);
});
