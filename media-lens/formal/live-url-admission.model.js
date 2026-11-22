import { rateLimitHostKeys } from '../worker/host-key.js';

export const LIMITS = Object.freeze({
  maxGlobal: 2,
  maxPerHost: 1,
  maxConcurrent: 1,
  windowMs: 60_000,
  maxHostKeys: 16
});

export const REQUESTS = Object.freeze([
  Object.freeze({ id: 'r0', host: 'www.alpha.example', authorized: true }),
  Object.freeze({ id: 'r1', host: 'news.alpha.example', authorized: true }),
  Object.freeze({ id: 'r2', host: 'beta.example', authorized: true }),
  Object.freeze({ id: 'r3', host: 'blocked.example', authorized: false })
]);

export const MAX_DEPTH = 9;
export const MAX_TICKS = 1;

export const BUGS = Object.freeze({
  host_burn: 'PR #175 / PR #199: per-host 429 burns worker-wide (and sibling host-key) quota',
  concurrency_burn: 'PR #172: concurrency 429 burns global and per-host quota',
  auth_burn: 'PR #127: rejected URL burns quota',
  slot_held_through_analyze: 'PR #124 (Codex P2): fetch slot held during Jev analysis'
});

const effective = (count, max) => Math.min(count, max);

function legacyFixedWindow(max, windowMs, now) {
  let start = now();
  let count = 0;
  return {
    consume() {
      if (now() - start >= windowMs) {
        start = now();
        count = 0;
      }
      count += 1;
      return count <= max;
    },
    count: () => (now() - start >= windowMs ? 0 : effective(count, max))
  };
}

function legacyKeyedFixedWindow(max, windowMs, maxKeys, now) {
  const keys = new Map();
  const live = (slot) => slot && now() - slot.windowStart < windowMs;
  return {
    consume(key) {
      if (max <= 0) return false;
      let slot = keys.get(key);
      if (!live(slot)) {
        for (const [k, s] of keys) if (!live(s)) keys.delete(k);
        if (keys.size >= maxKeys && !keys.has(key)) return false;
        slot = { windowStart: now(), count: 0 };
        keys.set(key, slot);
      }
      if (slot.count >= max) return false;
      slot.count += 1;
      return true;
    },
    counts() {
      const out = {};
      for (const [k, s] of keys) if (live(s) && s.count > 0) out[k] = s.count;
      return out;
    }
  };
}

function legacyGate(maxConcurrent) {
  let inFlight = 0;
  return {
    tryEnter() {
      if (maxConcurrent <= 0 || inFlight >= maxConcurrent) return false;
      inFlight += 1;
      return true;
    },
    exit() {
      if (inFlight > 0) inFlight -= 1;
    },
    get inFlight() {
      return inFlight;
    }
  };
}

function legacySystem({ authorizeFirst }) {
  return (limits, now) => {
    const global = legacyFixedWindow(limits.maxGlobal, limits.windowMs, now);
    const host = legacyKeyedFixedWindow(limits.maxPerHost, limits.windowMs, limits.maxHostKeys, now);
    const gate = legacyGate(limits.maxConcurrent);
    return {
      arrive(request) {
        const consumeAll = () => {
          if (!global.consume()) return { admitted: false, reason: 'global_rate_limit' };
          for (const key of rateLimitHostKeys(request.host)) {
            if (!host.consume(key)) return { admitted: false, reason: 'host_rate_limit' };
          }
          return null;
        };
        if (authorizeFirst && !request.authorized) return { admitted: false, reason: 'unauthorized' };
        const denied = consumeAll();
        if (denied) return denied;
        if (!request.authorized) return { admitted: false, reason: 'unauthorized' };
        if (!gate.tryEnter()) return { admitted: false, reason: 'concurrency_limit' };
        return { admitted: true, releaseFetchSlot: () => gate.exit() };
      },
      observe: () => ({ global: global.count(), hosts: host.counts(), inFlight: gate.inFlight })
    };
  };
}

function controllerSystem(createLiveUrlAdmissionController) {
  return (limits, now) => {
    const controller = createLiveUrlAdmissionController({ ...limits, now });
    return {
      arrive(request) {
        if (!request.authorized) return { admitted: false, reason: 'unauthorized' };
        return controller.tryAdmit(rateLimitHostKeys(request.host));
      },
      observe: () => controller.inspect()
    };
  };
}

export function systems({ createLiveUrlAdmissionController } = {}) {
  const out = {
    'baseline-1830401': {
      describe: '1830401 server.js:351-373 (global consume, then each host key, then concurrency) and :788 (slot released after analyze)',
      build: legacySystem({ authorizeFirst: true }),
      releaseOn: 'analyze_complete',
      checkDoubleRelease: false
    },
    'baseline-pre-127': {
      describe: 'deab7a0^ (before PR #127): quota consumed before URL authorization',
      build: legacySystem({ authorizeFirst: false }),
      releaseOn: 'analyze_complete',
      checkDoubleRelease: false
    }
  };
  if (typeof createLiveUrlAdmissionController === 'function') {
    out.controller = {
      describe: 'createLiveUrlAdmissionController().tryAdmit with releaseFetchSlot() in the finally around preparePayload',
      build: controllerSystem(createLiveUrlAdmissionController),
      releaseOn: 'fetch_complete',
      checkDoubleRelease: true
    };
  }
  return out;
}

function newWorld(system) {
  let t = 0;
  const now = () => t;
  const impl = system.build(LIMITS, now);
  const requests = REQUESTS.map(() => ({ phase: 'IDLE', releaseFetchSlot: null, released: false }));
  const admits = new Map();
  let ticks = 0;
  let admitsGlobal = 0;

  function observe() {
    const o = impl.observe();
    return { global: o.global, hosts: { ...o.hosts }, inFlight: o.inFlight };
  }

  function release(i) {
    const r = requests[i];
    r.releaseFetchSlot();
    r.released = true;
  }

  const world = {
    actions() {
      const list = [];
      requests.forEach((r, i) => {
        if (r.phase === 'IDLE' || r.phase === 'REJECTED') list.push({ type: 'arrive', i });
        if (r.phase === 'FETCHING') list.push({ type: 'fetch_complete', i });
        if (r.phase === 'ANALYZING') list.push({ type: 'analyze_complete', i });
        if (system.checkDoubleRelease && r.released && r.phase !== 'FETCHING') list.push({ type: 'double_release', i });
      });
      if (ticks < MAX_TICKS) list.push({ type: 'window_tick' });
      return list;
    },
    apply(action) {
      const before = observe();
      let outcome = null;
      const r = requests[action.i];
      if (action.type === 'arrive') {
        const request = REQUESTS[action.i];
        outcome = impl.arrive(request);
        if (outcome.admitted) {
          r.phase = 'FETCHING';
          r.releaseFetchSlot = outcome.releaseFetchSlot;
          r.released = false;
          admitsGlobal += 1;
          for (const key of rateLimitHostKeys(request.host)) admits.set(key, (admits.get(key) || 0) + 1);
        } else {
          r.phase = 'REJECTED';
        }
      } else if (action.type === 'fetch_complete') {
        r.phase = 'ANALYZING';
        if (system.releaseOn === 'fetch_complete') release(action.i);
      } else if (action.type === 'analyze_complete') {
        r.phase = 'DONE';
        if (system.releaseOn === 'analyze_complete') release(action.i);
      } else if (action.type === 'double_release') {
        r.releaseFetchSlot();
      } else if (action.type === 'window_tick') {
        t += LIMITS.windowMs;
        ticks += 1;
        admits.clear();
        admitsGlobal = 0;
      }
      return { before, after: observe(), outcome };
    },
    signature() {
      return JSON.stringify({
        ticks,
        obs: observe(),
        phases: requests.map((r) => `${r.phase}:${r.released ? 1 : 0}`),
        admitsGlobal,
        admits: [...admits.entries()].sort()
      });
    },
    spec: () => ({ admitsGlobal, admits: Object.fromEntries(admits), phases: requests.map((r) => r.phase) })
  };
  return world;
}

const sameCounts = (a, b) =>
  a.global === b.global && a.inFlight === b.inFlight && JSON.stringify(sortKeys(a.hosts)) === JSON.stringify(sortKeys(b.hosts));

function sortKeys(obj) {
  return Object.fromEntries(Object.entries(obj).sort(([x], [y]) => (x < y ? -1 : 1)));
}

export function checkTransition(action, step, spec) {
  const found = [];
  const { before, after, outcome } = step;
  if (action.type === 'arrive' && outcome && !outcome.admitted && !sameCounts(before, after)) {
    const bug = { host_rate_limit: 'host_burn', concurrency_limit: 'concurrency_burn', unauthorized: 'auth_burn' }[outcome.reason] || null;
    found.push({ invariant: 'I1_NO_QUOTA_BURN_ON_REJECT', bug, detail: `${outcome.reason} changed counters ${JSON.stringify(before)} -> ${JSON.stringify(after)}` });
  }
  if (after.inFlight < 0 || after.inFlight > LIMITS.maxConcurrent || after.global < 0 || after.global > LIMITS.maxGlobal || Object.values(after.hosts).some((c) => c < 0 || c > LIMITS.maxPerHost)) {
    found.push({ invariant: 'I2_BOUNDED_CONCURRENCY_AND_RATES', bug: null, detail: JSON.stringify(after) });
  }
  const fetching = spec.phases.filter((p) => p === 'FETCHING').length;
  if (after.inFlight !== fetching) {
    const bug = spec.phases.includes('ANALYZING') && after.inFlight > fetching ? 'slot_held_through_analyze' : null;
    found.push({
      invariant: action.type === 'double_release' ? 'I4_IDEMPOTENT_RELEASE' : 'I3_SLOT_RELEASED_BEFORE_ANALYZE',
      bug,
      detail: `inFlight=${after.inFlight} but ${fetching} request(s) FETCHING; phases=${spec.phases.join(',')}`
    });
  }
  if (action.type === 'double_release' && !sameCounts(before, after)) {
    found.push({ invariant: 'I4_IDEMPOTENT_RELEASE', bug: null, detail: `${JSON.stringify(before)} -> ${JSON.stringify(after)}` });
  }
  const hostMismatch = Object.keys({ ...after.hosts, ...spec.admits }).some((k) => (after.hosts[k] || 0) !== (spec.admits[k] || 0));
  if (after.global !== spec.admitsGlobal || hostMismatch) {
    found.push({
      invariant: 'I5_EXACT_ADMISSION_ACCOUNTING',
      bug: null,
      detail: `counters ${JSON.stringify(after)} vs admitted-in-window global=${spec.admitsGlobal} hosts=${JSON.stringify(spec.admits)}`
    });
  }
  return found;
}

export function explore(system) {
  const fmt = (a) => (a.type === 'window_tick' ? 'window_tick' : `${a.type}(${REQUESTS[a.i].id}:${REQUESTS[a.i].host})`);
  const replay = (trace) => {
    const world = newWorld(system);
    for (const a of trace) world.apply(a);
    return world;
  };
  const seen = new Set([newWorld(system).signature()]);
  let frontier = [[]];
  const violations = new Map();
  const coverage = new Set();
  let transitions = 0;
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next = [];
    for (const trace of frontier) {
      for (const action of replay(trace).actions()) {
        const world = replay(trace);
        const step = world.apply(action);
        transitions += 1;
        coverage.add(step.outcome ? (step.outcome.admitted ? 'admitted' : step.outcome.reason) : action.type);
        const nextTrace = [...trace, action];
        const found = checkTransition(action, step, world.spec());
        for (const v of found) {
          const key = `${v.invariant}|${v.bug}`;
          if (!violations.has(key)) violations.set(key, { ...v, trace: nextTrace.map(fmt) });
        }
        if (found.length > 0) continue;
        const sig = world.signature();
        if (seen.has(sig)) continue;
        seen.add(sig);
        next.push(nextTrace);
      }
    }
    frontier = next;
  }
  return { states: seen.size, transitions, violations: [...violations.values()], coverage: [...coverage].sort() };
}
