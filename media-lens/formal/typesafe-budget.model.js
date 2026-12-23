/**
 * Bounded exhaustive model of the shared TypeSafe ESTIMATED budget.
 *
 * Two workers (W1, W2) with separate in-process caches and separate clocks
 * share one locked store file. Each runs up to ANALYSES_PER_WORKER live
 * analyses of SPANS calls. The explorer interleaves: admission, normal and
 * cap-reached completion, a timeout whose adapter reports late (inside the
 * settle grace), a timeout whose adapter never reports, those unreported calls
 * running only after midnight, a second settle of a spent reservation, a month
 * roll between calls or during an admission check, and one transient store read
 * failure and one write failure.
 *
 * Proves, for these bounds, on every state within MAX_DEPTH steps (longer
 * runs are not explored; run-models logs how many states were left):
 *   B1 calls billed against a month never exceed stopCalls;
 *   B2 the durable record for a month is never below what was billed in it,
 *      where calls are billed to the month they ran in (a reservation made in
 *      September and settled in October bills October) and a September store
 *      record counts its open reservations (inFlightCalls) toward October;
 *   B3 a durable month counter only decreases by a settle refund of at most
 *      (reserved - actual) in the month the settle ran in, so no worker wipes
 *      a peer;
 *   B4 a worker that saw a store fault admits nothing afterwards;
 *   B5 a second settle throws TypeError and changes nothing; no counter is
 *      negative.
 *
 * Hung calls that run after midnight are billed to both months here, since
 * nobody can tell which month the provider billed: an upper bound.
 *
 * Does not prove: that analyze() reserves before calling Jev and settles in
 * finally (poteto-lint no-split-typesafe-budget and the analyze tests do), a
 * reservation wider than SPANS (analyze() passes maxCalls to cover retries), a
 * lost or rolled-back store, a store dated after the clock (all three are in
 * tests/media-lens-typesafe-budget-atomic.test.js), a stale lock left by a
 * crashed process, fsync durability, or real provider
 * billing. The baseline system is a hand-written replica of the 1830401 /
 * c8b1922 budget (check-then-record, roll writes the in-memory record, 100ms
 * timeout grace); the historical code was checked by running the new tests
 * against c8b1922, not by this model.
 */
import { mutateBudgetStore, readBudgetStore, TYPESAFE_BUDGET_STORE_VERSION } from '../worker/typesafe-budget-store.js';

export const SPANS = 2;
export const STOP_CALLS = 3;
export const ANALYSES_PER_WORKER = 2;
export const MAX_DEPTH = 8;
export const WORKERS = Object.freeze(['W1', 'W2']);
const STORE = '/model/typesafe-budget.json';
const SEPT = Date.UTC(2026, 8, 30, 23, 59, 59);
const OCT = Date.UTC(2026, 9, 1, 0, 0, 1);
const monthOf = (ms) => (ms >= OCT ? '2026-10' : '2026-09');

export const BUGS = Object.freeze({
  concurrent_overshoot: 'PR #139 / #150: check-then-record lets overlapping analyses together pass the stop',
  timeout_billing_loss: 'PR #139 / #153 / #182: calls billed after a timeout grace never reach the durable record',
  month_roll_peer_wipe: 'PR #188: a worker rolling into the new month writes its empty record over a peer'
});

// fs.durable() is per-month simulation history: the last calls value written
// for each month. The single store file only ever holds the active month.
function createModelFs() {
  const files = new Map();
  const faults = { read: false, write: false };
  const durable = new Map();
  let firedFor = null;
  const fail = (code) => Object.assign(new Error(code), { code });
  const io = {
    readFileSync(path) {
      if (path === STORE && faults.read) {
        faults.read = false;
        firedFor = io.actor;
        throw fail('EIO');
      }
      if (!files.has(path)) throw fail('ENOENT');
      return files.get(path);
    },
    writeFileSync(path, data, opts = {}) {
      if (faults.write) {
        faults.write = false;
        firedFor = io.actor;
        throw fail('ENOSPC');
      }
      if (opts.flag === 'wx' && files.has(path)) throw fail('EEXIST');
      files.set(path, String(data));
    },
    renameSync(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
      if (to === STORE) {
        const rec = JSON.parse(files.get(to));
        durable.set(rec.month, rec.calls);
      }
    },
    openSync(path) {
      if (files.has(path)) throw fail('EEXIST');
      files.set(path, '');
      return path;
    },
    closeSync() {},
    unlinkSync(path) {
      if (!files.has(path)) throw fail('ENOENT');
      files.delete(path);
    },
    mkdirSync() {},
    actor: null
  };
  return {
    io,
    faults,
    durable: () => Object.fromEntries(durable),
    // B2 view: a store still on September carries its open reservations into
    // October (typesafe-budget monthBase), so they count as October's floor.
    effectiveDurable() {
      const out = Object.fromEntries(durable);
      const raw = files.get(STORE);
      if (raw) {
        const rec = JSON.parse(raw);
        if (rec.month === '2026-09') out['2026-10'] = Math.max(out['2026-10'] || 0, rec.inFlightCalls || 0);
      }
      return out;
    },
    takeFired() {
      const w = firedFor;
      firedFor = null;
      return w;
    },
    signature: () => JSON.stringify({ store: files.get(STORE) || null, faults })
  };
}

function emptyRecord(month) {
  return { version: TYPESAFE_BUDGET_STORE_VERSION, month, calls: 0, estimatedTokens: 0, warnEmitted: false };
}

/** Replica of the 1830401 / c8b1922 createTypesafeBudget decision logic. */
export function createBaselineBudget({ stopCalls, storePath, io, now }) {
  const currentMonth = monthOf(now());
  let storeUnavailable = false;
  let persisted = null;
  try {
    persisted = readBudgetStore(storePath, io);
  } catch {
    storeUnavailable = true;
  }
  let month = currentMonth;
  let calls = persisted && persisted.month === currentMonth ? persisted.calls : 0;
  const sync = (record) => {
    if (record.month === month) calls = Math.max(calls, record.calls);
    else {
      month = record.month;
      calls = record.calls;
    }
  };
  const refresh = () => {
    try {
      const record = readBudgetStore(storePath, io);
      const active = monthOf(now());
      if (record && record.month === active) sync(record);
      else if (active !== month) {
        month = active;
        calls = 0;
      }
    } catch {
      storeUnavailable = true;
    }
  };
  const roll = () => {
    const current = monthOf(now());
    if (current !== month) {
      month = current;
      calls = 0;
      try {
        mutateBudgetStore(storePath, () => ({ ...emptyRecord(month), calls }), io);
      } catch {}
    }
  };
  return {
    isStoreUnavailable() {
      if (!storeUnavailable) refresh();
      return storeUnavailable;
    },
    isStopped() {
      if (storeUnavailable) return true;
      refresh();
      if (storeUnavailable) return true;
      roll();
      return calls >= stopCalls;
    },
    wouldExceed(n) {
      if (storeUnavailable) return true;
      refresh();
      if (storeUnavailable) return true;
      roll();
      return calls + n > stopCalls;
    },
    recordCalls(n) {
      const active = monthOf(now());
      try {
        const record = mutateBudgetStore(
          storePath,
          (current) => {
            const base = current && current.month === active ? current : emptyRecord(active);
            return { ...base, month: active, calls: base.calls + n, estimatedTokens: base.estimatedTokens + n };
          },
          io
        );
        sync(record);
      } catch {
        roll();
        calls += n;
        storeUnavailable = true;
      }
    },
    signature: () => JSON.stringify({ storeUnavailable, month, calls })
  };
}

function baselineDriver(budget) {
  return {
    admit() {
      if (budget.isStoreUnavailable()) return { admitted: false, reason: 'store_unavailable' };
      if (budget.isStopped()) return { admitted: false, reason: 'budget_stopped' };
      if (budget.wouldExceed(SPANS)) return { admitted: false, reason: 'would_exceed' };
      return { admitted: true, token: null };
    },
    // c8b1922 server.js records what the graph reports; a report after the
    // 100ms timeout grace (late) or never (hang) leaves the graph at 0 calls.
    finish(_token, { kind, actual }) {
      const reported = kind === 'complete' ? actual : 0;
      if (reported > 0) budget.recordCalls(reported);
    },
    doubleSettle: null,
    signature: budget.signature
  };
}

function realDriver(budget) {
  return {
    admit() {
      const r = budget.reserveCalls(SPANS, { tokensPerCall: 1 });
      return r.admitted ? { admitted: true, token: r.reservation, month: r.month } : r;
    },
    finish(token, { kind, actual }) {
      budget.settleReservation(token, kind === 'hang' ? SPANS : actual, { callsUnknown: kind === 'hang' });
    },
    doubleSettle(token) {
      try {
        budget.settleReservation(token, 0);
        return 'accepted';
      } catch (err) {
        return err instanceof TypeError ? 'rejected' : `threw ${err?.constructor?.name}`;
      }
    },
    // The real budget exposes no I/O-free view of its cache; state identity
    // falls back to the store contents plus each worker's own action history.
    signature: () => ''
  };
}

export function systems({ createTypesafeBudget }) {
  const out = {
    'baseline-1830401': {
      describe: 'check-then-record, roll persists the in-memory record, 100ms timeout grace',
      baseline: true,
      build: ({ io, now }) => baselineDriver(createBaselineBudget({ stopCalls: STOP_CALLS, storePath: STORE, io, now }))
    }
  };
  if (typeof createTypesafeBudget === 'function') {
    out.real = {
      describe: 'createTypesafeBudget reserveCalls -> settleReservation (real code, real store module)',
      baseline: false,
      build: ({ io, now }) =>
        realDriver(createTypesafeBudget({ estimatedUsdPerCall: 1, estimatedTokensPerCall: 1, warnUsd: 1000, stopUsd: STOP_CALLS, storePath: STORE, io, now }))
    };
  }
  return out;
}

function newWorld(system) {
  const fs = createModelFs();
  const workers = WORKERS.map((name) => {
    // flipAfterReads > 0: the clock crosses into October after that many
    // reads, i.e. in the middle of one admission check.
    const clock = { ms: SEPT, flipAfterReads: 0 };
    const now = () => {
      const t = clock.ms;
      if (clock.flipAfterReads > 0) {
        clock.flipAfterReads -= 1;
        if (clock.flipAfterReads === 0) clock.ms = OCT;
      }
      return t;
    };
    fs.io.actor = name;
    const driver = system.build({ io: fs.io, now });
    return { name, clock, driver, phase: 'IDLE', starts: 0, token: null, month: null, settled: false, doubleTried: false, tainted: false, hungInSept: 0, history: [] };
  });
  fs.takeFired();
  const billed = {};
  const faultsUsed = { read: false, write: false };

  const world = {
    actions() {
      const list = [];
      workers.forEach((w, i) => {
        if ((w.phase === 'IDLE' || w.phase === 'DONE' || w.phase === 'REFUSED') && w.starts < ANALYSES_PER_WORKER) {
          list.push({ type: 'start', i });
          if (w.clock.ms === SEPT) list.push({ type: 'start_rolling', i, after: 1 }, { type: 'start_rolling', i, after: 2 });
        }
        if (w.phase === 'RESERVED') {
          list.push({ type: 'complete', i, actual: SPANS }, { type: 'complete', i, actual: 1 }, { type: 'late', i, actual: 1 }, { type: 'hang', i });
        }
        if (w.settled && !w.doubleTried && w.driver.doubleSettle) list.push({ type: 'double_settle', i });
        if (w.clock.ms === SEPT) list.push({ type: 'roll', i });
        if (w.clock.ms === OCT && w.hungInSept > 0) list.push({ type: 'hung_calls_run', i });
      });
      if (!faultsUsed.read) list.push({ type: 'fail_read' });
      if (!faultsUsed.write) list.push({ type: 'fail_write' });
      return list;
    },
    apply(action) {
      const before = { durable: fs.durable(), effective: fs.effectiveDurable(), store: fs.signature() };
      const w = workers[action.i];
      const step = { action, outcome: null, worker: w?.name, refundLimit: 0, admittedWhileTainted: false, doubleSettle: null, crossMonth: false };
      if (w) fs.io.actor = w.name;
      if (action.type === 'start' || action.type === 'start_rolling') {
        if (action.type === 'start_rolling') w.clock.flipAfterReads = action.after;
        const wasTainted = w.tainted;
        const outcome = w.driver.admit();
        if (action.type === 'start_rolling') {
          w.clock.flipAfterReads = 0;
          w.clock.ms = OCT;
        }
        w.starts += 1;
        step.outcome = outcome.admitted ? 'admitted' : outcome.reason;
        if (outcome.admitted) {
          w.phase = 'RESERVED';
          w.token = outcome.token;
          // The real budget names the month it reserved against; the baseline
          // records against whatever month its clock shows, which is the
          // post-admission clock (calls cannot finish before admission ends).
          w.month = outcome.month || monthOf(w.clock.ms);
          w.settled = false;
          w.doubleTried = false;
          step.admittedWhileTainted = wasTainted;
        } else {
          w.phase = 'REFUSED';
        }
      } else if (action.type === 'complete' || action.type === 'late' || action.type === 'hang') {
        const actual = action.type === 'hang' ? SPANS : action.actual;
        // Calls are billed to the month they ran in: the worker's clock at
        // completion, not the month the reservation was made in.
        const execMonth = monthOf(w.clock.ms);
        billed[execMonth] = (billed[execMonth] || 0) + actual;
        step.crossMonth = execMonth !== w.month;
        step.refundLimit = SPANS - actual;
        step.settleMonth = execMonth;
        w.driver.finish(w.token, { kind: action.type, actual });
        if (action.type === 'hang' && w.clock.ms === SEPT) w.hungInSept += SPANS;
        w.phase = 'DONE';
        w.settled = true;
        step.outcome = action.type === 'complete' ? (actual === SPANS ? 'complete_full' : 'complete_partial') : action.type;
        if (step.crossMonth) step.outcome = `${step.outcome}_cross_month`;
      } else if (action.type === 'double_settle') {
        w.doubleTried = true;
        step.doubleSettle = w.driver.doubleSettle(w.token);
        step.outcome = step.doubleSettle === 'rejected' ? 'double_settle_rejected' : 'double_settle_accepted';
      } else if (action.type === 'hung_calls_run') {
        billed['2026-10'] = (billed['2026-10'] || 0) + w.hungInSept;
        w.hungInSept = 0;
      } else if (action.type === 'roll') {
        w.clock.ms = OCT;
      } else if (action.type === 'fail_read') {
        fs.faults.read = true;
        faultsUsed.read = true;
      } else if (action.type === 'fail_write') {
        fs.faults.write = true;
        faultsUsed.write = true;
      }
      const fired = fs.takeFired();
      if (fired) workers.find((x) => x.name === fired).tainted = true;
      if (w) w.history.push(`${action.type}:${step.outcome}`);
      step.before = before;
      step.after = { durable: fs.durable(), effective: fs.effectiveDurable(), store: fs.signature() };
      step.billed = { ...billed };
      return step;
    },
    signature() {
      return JSON.stringify({
        fs: fs.signature(),
        durable: fs.durable(),
        billed,
        faultsUsed,
        workers: workers.map((w) => [w.clock.ms, w.phase, w.starts, w.month, w.settled, w.doubleTried, w.tainted, w.hungInSept, w.history.join('|'), w.driver.signature()])
      });
    }
  };
  return world;
}

export function checkStep(system, step) {
  const found = [];
  const { action, before, after, billed } = step;
  for (const [month, calls] of Object.entries(billed)) {
    if (calls > STOP_CALLS) {
      found.push({ invariant: 'B1_BILLED_WITHIN_STOP', bug: system.baseline ? 'concurrent_overshoot' : null, detail: `${calls} calls billed in ${month}, stop ${STOP_CALLS}` });
    }
    const durable = after.effective[month] || 0;
    if (durable < calls) {
      const timeout = action.type === 'late' || action.type === 'hang' || action.type === 'hung_calls_run';
      found.push({
        invariant: 'B2_DURABLE_COVERS_BILLED',
        bug: system.baseline && timeout ? 'timeout_billing_loss' : null,
        detail: `${month}: durable ${durable} < billed ${calls} after ${action.type}`
      });
    }
  }
  for (const [month, prior] of Object.entries(before.durable)) {
    const next = after.durable[month] ?? prior;
    if (next >= prior) continue;
    const isRefund = ['complete', 'late', 'hang'].includes(action.type) && step.settleMonth === month && prior - next <= step.refundLimit;
    if (!isRefund) {
      found.push({
        invariant: 'B3_NO_PEER_WIPE',
        bug: system.baseline ? 'month_roll_peer_wipe' : null,
        detail: `${month}: durable ${prior} -> ${next} on ${action.type}${step.worker ? `(${step.worker})` : ''}`
      });
    }
  }
  if (step.admittedWhileTainted) {
    found.push({ invariant: 'B4_FAIL_CLOSED_AFTER_STORE_FAULT', bug: null, detail: `${step.worker} admitted after a store fault` });
  }
  if (action.type === 'double_settle' && (step.doubleSettle !== 'rejected' || before.store !== after.store)) {
    found.push({ invariant: 'B5_SINGLE_USE_SETTLE', bug: null, detail: `second settle ${step.doubleSettle}; store ${before.store} -> ${after.store}` });
  }
  if (Object.values(after.durable).some((c) => c < 0)) {
    found.push({ invariant: 'B5_SINGLE_USE_SETTLE', bug: null, detail: `negative durable counter ${JSON.stringify(after.durable)}` });
  }
  return found;
}

export function explore(system) {
  const fmt = (a) => `${a.type}${a.i === undefined ? '' : `(${WORKERS[a.i]}${a.actual === undefined ? '' : `,${a.actual}`}${a.after === undefined ? '' : `,flip@read${a.after}`})`}`;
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
        coverage.add(step.outcome || action.type);
        const nextTrace = [...trace, action];
        const found = checkStep(system, step);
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
  return { unexplored: frontier.length, states: seen.size, transitions, violations: [...violations.values()], coverage: [...coverage].sort() };
}
