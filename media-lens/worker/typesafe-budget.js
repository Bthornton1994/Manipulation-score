// ESTIMATED TypeSafe (Jev) spend tracker with optional durable month counter.
// Figures are planning estimates only unless the operator has verified
// provider billing. Never records article or span text.
//
// Live callers spend only through reserveCalls -> settleReservation: the
// reservation is checked against the stop and written under the store lock
// in one step, so overlapping analyses in one or many processes cannot
// together pass the stop (#139, #150). Month rollover never writes, so a
// process that rolls first cannot wipe a peer's spend (#188). Reservations
// still open when the month turns stay charged to the new month, because
// their provider calls may run after midnight.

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

function previousMonthKey(month) {
  const [year, mon] = month.split('-').map(Number);
  return mon === 1 ? `${year - 1}-12` : `${year}-${String(mon - 1).padStart(2, '0')}`;
}

function withInFlight(record, inFlightCalls) {
  const { inFlightCalls: _drop, ...rest } = record;
  return inFlightCalls > 0 ? { ...rest, inFlightCalls } : rest;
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

  // Only the previous month carries its open reservations: an analysis
  // outlives its timeout by seconds, and a crashed worker's unsettled
  // reservation must not consume every later month.
  function monthBase(record, activeMonth) {
    if (record && record.month === activeMonth) return record;
    const carry = record && record.month === previousMonthKey(activeMonth) ? record.inFlightCalls || 0 : 0;
    return withInFlight({ ...emptyRecord(activeMonth), calls: carry, estimatedTokens: carry * estimatedTokensPerCall }, carry);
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
    const base = monthBase(record, activeMonth);
    if (storeUnavailable) {
      if (view.month !== activeMonth) view = monthBase(view, activeMonth);
      view = withInFlight(
        {
          ...view,
          calls: Math.max(view.calls, base.calls),
          estimatedTokens: Math.max(view.estimatedTokens, base.estimatedTokens),
          warnEmitted: view.warnEmitted || base.warnEmitted
        },
        Math.max(view.inFlightCalls || 0, base.inFlightCalls || 0)
      );
      return;
    }
    view = { ...base };
  }

  function refresh() {
    let activeMonth;
    try {
      activeMonth = activeMonthKey();
      if (!storePath) {
        if (view.month > activeMonth) throw new ClockRegression();
        if (view.month < activeMonth) view = monthBase(view, activeMonth);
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

  function largestReservation(baseCalls, minCalls, maxCalls) {
    let k = minCalls;
    const guess = Math.floor(stopUsd / estimatedUsdPerCall) - baseCalls;
    if (Number.isSafeInteger(guess) && guess > k) k = Math.min(maxCalls, guess);
    while (k > minCalls && estimatedUsdForCallCount(baseCalls + k) > stopUsd) k -= 1;
    while (k < maxCalls && estimatedUsdForCallCount(baseCalls + k + 1) <= stopUsd) k += 1;
    return k;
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
      const base = monthBase(view, activeMonth);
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
        baseSeen = monthBase(current, activeMonth);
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

    // Reserves at least minCalls and up to maxCalls (retries included), as many
    // as fit under the stop. The caller must not let the provider see more
    // attempts than reservedCalls.
    reserveCalls(minCalls, { maxCalls = minCalls, tokensPerCall = estimatedTokensPerCall } = {}) {
      requireCount('reserveCalls minCalls', minCalls);
      requireCount('reserveCalls maxCalls', maxCalls);
      if (maxCalls < minCalls) throw new RangeError('typesafe budget reserveCalls maxCalls must be >= minCalls');
      requireCount('reserveCalls tokensPerCall', tokensPerCall);
      if (storeUnavailable) return { admitted: false, reason: 'store_unavailable' };
      let outcome;
      try {
        outcome = commit((base, month) => {
          if (estimatedUsdForCallCount(base.calls) >= stopUsd) return { next: null, reason: 'budget_stopped', month };
          if (estimatedUsdForCallCount(base.calls + minCalls) > stopUsd) return { next: null, reason: 'would_exceed', month };
          const reserved = largestReservation(base.calls, minCalls, maxCalls);
          return {
            next: withInFlight(
              {
                ...base,
                month,
                calls: base.calls + reserved,
                estimatedTokens: base.estimatedTokens + reserved * tokensPerCall
              },
              (base.inFlightCalls || 0) + reserved
            ),
            reason: null,
            month,
            reserved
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
      reservations.set(reservation, { month: outcome.month, reservedCalls: outcome.reserved, tokensPerCall, settled: false });
      return { admitted: true, reservation, reservedCalls: outcome.reserved, month: outcome.month };
    },

    settleReservation(reservation, actualCalls) {
      const held = reservation !== null && typeof reservation === 'object' ? reservations.get(reservation) : undefined;
      if (!held) throw new TypeError('typesafe budget settleReservation requires a reservation issued by this budget');
      if (held.settled) throw new TypeError('typesafe budget reservation was already settled');
      requireCount('settleReservation actualCalls', actualCalls);
      held.settled = true;
      const delta = actualCalls - held.reservedCalls;
      // The reservation is released only where it is still counted: in its
      // own month or carried into the next. Anywhere else (an older
      // reservation, a missing store) the actual calls are charged in full.
      const step = (base, month) => {
        if (held.month > month) throw new ClockRegression();
        const open = base.inFlightCalls || 0;
        const counted = held.month === month || held.month === previousMonthKey(month) ? Math.min(held.reservedCalls, open) : 0;
        if (counted === 0 && actualCalls === 0) return { next: null, shouldWarn: false };
        const calls = base.calls - counted + actualCalls;
        const estimatedTokens = Math.max(0, base.estimatedTokens + (actualCalls - counted) * held.tokensPerCall);
        const { record, shouldWarn } = withWarn(base, withInFlight({ ...base, month, calls, estimatedTokens }, open - counted));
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
      if (view.month < activeMonth) view = monthBase(view, activeMonth);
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
      if (view.month < activeMonth) view = monthBase(view, activeMonth);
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
