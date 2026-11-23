// ESTIMATED TypeSafe (Jev) spend tracker with optional durable month counter.
// Figures are planning estimates only unless the operator has verified
// provider billing. Never records article or span text.
//
// Live callers spend only through reserveCalls -> settleReservation: the
// reservation is checked against the stop and written under the store lock
// in one step, so overlapping analyses in one or many processes cannot
// together pass the stop (#139, #150). Month rollover never writes, so a
// process that rolls first cannot wipe a peer's spend (#188).

import {
  DEFAULT_TYPESAFE_BUDGET_STORE_FILE,
  mutateBudgetStore,
  readBudgetStore,
  TYPESAFE_BUDGET_STORE_VERSION
} from './typesafe-budget-store.js';

export const DEFAULT_TYPESAFE_BUDGET = Object.freeze({
  estimatedUsdPerCall: 0.002,
  estimatedTokensPerCall: 1500,
  warnUsd: 20,
  stopUsd: 30
});

export function utcMonthKey(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function emptyRecord(month) {
  return {
    version: TYPESAFE_BUDGET_STORE_VERSION,
    month,
    calls: 0,
    estimatedTokens: 0,
    warnEmitted: false
  };
}

function requireFinite(name, value, { min, exclusiveMin = false }) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (exclusiveMin ? value <= min : value < min)) {
    throw new RangeError(`typesafe budget ${name} must be a finite number ${exclusiveMin ? '>' : '>='} ${min}`);
  }
}

function requireCount(name, value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`typesafe budget ${name} must be a non-negative safe integer`);
  }
}

class ClockRegression extends Error {}

export function createTypesafeBudget({
  estimatedUsdPerCall = DEFAULT_TYPESAFE_BUDGET.estimatedUsdPerCall,
  estimatedTokensPerCall = DEFAULT_TYPESAFE_BUDGET.estimatedTokensPerCall,
  warnUsd = DEFAULT_TYPESAFE_BUDGET.warnUsd,
  stopUsd = DEFAULT_TYPESAFE_BUDGET.stopUsd,
  storePath = null,
  io = {},
  now = () => Date.now()
} = {}) {
  requireFinite('estimatedUsdPerCall', estimatedUsdPerCall, { min: 0, exclusiveMin: true });
  requireCount('estimatedTokensPerCall', estimatedTokensPerCall);
  requireFinite('warnUsd', warnUsd, { min: 0 });
  requireFinite('stopUsd', stopUsd, { min: 0 });
  if (typeof now !== 'function') throw new TypeError('typesafe budget now must be a function');
  if (storePath != null && (typeof storePath !== 'string' || storePath.length === 0)) {
    throw new TypeError('typesafe budget storePath must be a non-empty string or null');
  }

  function activeMonthKey() {
    const ms = now();
    if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError('typesafe budget now() must return a finite number');
    return utcMonthKey(ms);
  }

  const reservations = new WeakMap();
  let storeUnavailable = false;
  // A store dated after this process's clock (a peer rolled first, or the
  // clock went back) refuses spend while it lasts but does not latch, so a
  // worker a few seconds behind at the month boundary recovers by itself.
  let clockBehind = false;
  let view = emptyRecord(activeMonthKey());

  function adoptRead(record, activeMonth) {
    if (record && record.month > activeMonth) throw new ClockRegression();
    if (view.month > activeMonth) throw new ClockRegression();
    const sameMonth = record && record.month === activeMonth ? record : null;
    if (storeUnavailable) {
      if (view.month !== activeMonth) view = emptyRecord(activeMonth);
      if (sameMonth) {
        view = {
          ...view,
          calls: Math.max(view.calls, sameMonth.calls),
          estimatedTokens: Math.max(view.estimatedTokens, sameMonth.estimatedTokens),
          warnEmitted: view.warnEmitted || sameMonth.warnEmitted
        };
      }
      return;
    }
    view = sameMonth ? { ...sameMonth } : emptyRecord(activeMonth);
  }

  function refresh() {
    let activeMonth;
    try {
      activeMonth = activeMonthKey();
      if (!storePath) {
        if (view.month > activeMonth) throw new ClockRegression();
        if (view.month < activeMonth) view = emptyRecord(activeMonth);
        clockBehind = false;
        return;
      }
      adoptRead(readBudgetStore(storePath, io), activeMonth);
      clockBehind = false;
    } catch (err) {
      if (err instanceof ClockRegression) clockBehind = true;
      else storeUnavailable = true;
    }
  }

  refresh();

  function estimatedUsdForCallCount(callCount) {
    return callCount * estimatedUsdPerCall;
  }

  function levelFor(callCount) {
    const usd = estimatedUsdForCallCount(callCount);
    if (usd >= stopUsd) return 'stopped';
    if (usd >= warnUsd) return 'warn';
    return 'ok';
  }

  function buildRecordResult(record, { recordedCalls, shouldWarn }) {
    return {
      month: record.month,
      calls: record.calls,
      estimatedTokens: record.estimatedTokens,
      estimatedUsd: estimatedUsdForCallCount(record.calls),
      basis: 'ESTIMATED',
      level: levelFor(record.calls),
      shouldWarn,
      calculationInputs: {
        estimatedUsdPerCall,
        estimatedTokensPerCall,
        warnUsd,
        stopUsd,
        recordedCalls
      }
    };
  }

  function withWarn(base, next) {
    const crosses = !base.warnEmitted && estimatedUsdForCallCount(next.calls) >= warnUsd;
    return { record: { ...next, warnEmitted: base.warnEmitted || crosses }, shouldWarn: crosses };
  }

  /**
   * Apply `step(base) -> { next, ...meta } | { next: null, ...meta }` atomically.
   * Durable: base is the on-disk record for the active month, read under the
   * lock, so stale in-process state is never written back. A store month
   * ahead of the clock fails closed without writing.
   */
  function commit(step) {
    const activeMonth = activeMonthKey();
    if (!storePath) {
      if (view.month > activeMonth) throw new ClockRegression();
      const base = view.month === activeMonth ? view : emptyRecord(activeMonth);
      const out = step(base, activeMonth);
      if (out.next) view = out.next;
      else if (view.month !== activeMonth) view = base;
      return { ...out, record: out.next || base };
    }
    let out = null;
    let baseSeen = null;
    const written = mutateBudgetStore(
      storePath,
      (current) => {
        if (current && current.month > activeMonth) throw new ClockRegression();
        baseSeen = current && current.month === activeMonth ? current : emptyRecord(activeMonth);
        out = step(baseSeen, activeMonth);
        return out.next;
      },
      io
    );
    const record = out.next ? written : baseSeen;
    adoptRead(record, activeMonth);
    return { ...out, record };
  }

  function sync() {
    if (!storeUnavailable) refresh();
  }

  return {
    getSnapshot() {
      refresh();
      return {
        month: view.month,
        calls: view.calls,
        estimatedTokens: view.estimatedTokens,
        estimatedUsd: estimatedUsdForCallCount(view.calls),
        basis: 'ESTIMATED',
        persisted: Boolean(storePath),
        storeUnavailable: storeUnavailable || clockBehind,
        calculationInputs: {
          estimatedUsdPerCall,
          estimatedTokensPerCall,
          warnUsd,
          stopUsd
        }
      };
    },
    // Fail-closed state for a persisted record that could not be read, was
    // invalid, could not be updated, or is dated after the clock. Reported
    // separately so callers do not claim spend reached the stop.
    isStoreUnavailable() {
      sync();
      return storeUnavailable || clockBehind;
    },
    isStopped() {
      sync();
      if (storeUnavailable || clockBehind) return true;
      return estimatedUsdForCallCount(view.calls) >= stopUsd;
    },
    wouldExceed(additionalCalls = 1) {
      sync();
      if (storeUnavailable || clockBehind) return true;
      const n = Number(additionalCalls);
      if (!Number.isFinite(n) || n < 0) return true;
      return estimatedUsdForCallCount(view.calls + n) > stopUsd;
    },

    reserveCalls(maxCalls, { tokensPerCall = estimatedTokensPerCall } = {}) {
      requireCount('reserveCalls maxCalls', maxCalls);
      requireCount('reserveCalls tokensPerCall', tokensPerCall);
      if (storeUnavailable) return { admitted: false, reason: 'store_unavailable' };
      let outcome;
      try {
        outcome = commit((base, month) => {
          if (estimatedUsdForCallCount(base.calls) >= stopUsd) return { next: null, reason: 'budget_stopped', month };
          if (estimatedUsdForCallCount(base.calls + maxCalls) > stopUsd) return { next: null, reason: 'would_exceed', month };
          return {
            next: {
              ...base,
              month,
              calls: base.calls + maxCalls,
              estimatedTokens: base.estimatedTokens + maxCalls * tokensPerCall
            },
            reason: null,
            month
          };
        });
      } catch (err) {
        if (err instanceof ClockRegression) clockBehind = true;
        else storeUnavailable = true;
        return { admitted: false, reason: 'store_unavailable' };
      }
      clockBehind = false;
      if (outcome.reason) return { admitted: false, reason: outcome.reason };
      const reservation = Object.freeze({});
      reservations.set(reservation, { month: outcome.month, reservedCalls: maxCalls, tokensPerCall, settled: false });
      return { admitted: true, reservation, reservedCalls: maxCalls, month: outcome.month };
    },

    settleReservation(reservation, actualCalls) {
      const held = reservation !== null && typeof reservation === 'object' ? reservations.get(reservation) : undefined;
      if (!held) throw new TypeError('typesafe budget settleReservation requires a reservation issued by this budget');
      if (held.settled) throw new TypeError('typesafe budget reservation was already settled');
      requireCount('settleReservation actualCalls', actualCalls);
      held.settled = true;
      const delta = actualCalls - held.reservedCalls;
      const step = (base, month) => {
        const sameMonth = month === held.month;
        const charge = sameMonth ? delta : Math.max(delta, 0);
        if (charge === 0 && !sameMonth) return { next: null, shouldWarn: false };
        const calls = Math.max(0, base.calls + charge);
        const estimatedTokens = Math.max(0, base.estimatedTokens + charge * held.tokensPerCall);
        const { record, shouldWarn } = withWarn(base, { ...base, month, calls, estimatedTokens });
        if (charge === 0 && !shouldWarn) return { next: null, shouldWarn: false };
        return { next: record, shouldWarn };
      };
      if (!storeUnavailable) {
        try {
          const out = commit(step);
          return buildRecordResult(out.record, { recordedCalls: actualCalls, shouldWarn: out.shouldWarn });
        } catch (err) {
          // A forgone refund is conservative; an unwritten overage is not.
          if (err instanceof ClockRegression && delta <= 0) clockBehind = true;
          else storeUnavailable = true;
        }
      }
      let activeMonth = view.month;
      try {
        activeMonth = activeMonthKey();
      } catch {}
      if (view.month < activeMonth) view = emptyRecord(activeMonth);
      const extra = Math.max(delta, 0);
      const base = view;
      const { record, shouldWarn } = withWarn(base, {
        ...base,
        calls: base.calls + extra,
        estimatedTokens: base.estimatedTokens + extra * held.tokensPerCall
      });
      view = record;
      return buildRecordResult(record, { recordedCalls: actualCalls, shouldWarn });
    },

    recordCalls(callCount, { tokensPerCall = estimatedTokensPerCall } = {}) {
      const n = Number(callCount);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error('typesafe budget recordCalls requires a non-negative integer');
      }
      const step = (base, month) => {
        const { record, shouldWarn } = withWarn(base, {
          ...base,
          month,
          calls: base.calls + n,
          estimatedTokens: base.estimatedTokens + n * tokensPerCall
        });
        return { next: record, shouldWarn };
      };
      if (!storeUnavailable) {
        try {
          const out = commit(step);
          return buildRecordResult(out.record, { recordedCalls: n, shouldWarn: out.shouldWarn });
        } catch {
          storeUnavailable = true;
        }
      }
      let activeMonth = view.month;
      try {
        activeMonth = activeMonthKey();
      } catch {}
      if (view.month < activeMonth) view = emptyRecord(activeMonth);
      const { record, shouldWarn } = withWarn(view, {
        ...view,
        calls: view.calls + n,
        estimatedTokens: view.estimatedTokens + n * tokensPerCall
      });
      view = record;
      return buildRecordResult(record, { recordedCalls: n, shouldWarn });
    }
  };
}

export { DEFAULT_TYPESAFE_BUDGET_STORE_FILE };
