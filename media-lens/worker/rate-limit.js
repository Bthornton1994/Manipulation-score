/**
 * Fixed (not sliding) windows. Every limiter fails closed: a zero budget
 * admits nothing, a keyed map that is full of live keys rejects new keys
 * instead of growing, and a malformed limit throws at construction instead
 * of silently disabling the bound.
 *
 * @typedef {() => number} Clock
 */

/**
 * @param {string} name
 * @param {unknown} value
 * @returns {number}
 */
function requireBudget(name, value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer (0 admits nothing); got ${typeof value === 'number' ? value : typeof value}`);
  }
  return value;
}

/**
 * @param {unknown} windowMs
 * @returns {number}
 */
function requireWindow(windowMs) {
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError(`windowMs must be a finite number above 0; got ${typeof windowMs === 'number' ? windowMs : typeof windowMs}`);
  }
  return windowMs;
}

/**
 * @param {unknown} now
 * @returns {Clock}
 */
function requireClock(now) {
  if (typeof now !== 'function') throw new TypeError('now must be a function returning milliseconds');
  return /** @type {Clock} */ (now);
}

/**
 * @param {number} max
 * @param {number} windowMs
 * @param {Clock} now
 */
function fixedWindowCounter(max, windowMs, now) {
  let windowStart = now();
  let count = 0;
  /** @param {number} t */
  const roll = (t) => {
    if (t - windowStart >= windowMs) {
      windowStart = t;
      count = 0;
    }
  };
  return {
    /** @param {number} t */
    canConsume(t) {
      roll(t);
      return max > 0 && count < max;
    },
    /** @param {number} t */
    commit(t) {
      roll(t);
      count += 1;
    },
    /** @param {number} t */
    count(t) {
      roll(t);
      return count;
    }
  };
}

/**
 * @param {number} max
 * @param {number} windowMs
 * @param {number} maxKeys
 */
function keyedFixedWindowCounter(max, windowMs, maxKeys) {
  /** @type {Map<string, { windowStart: number, count: number }>} */
  const slots = new Map();
  const live = (slot, t) => slot !== undefined && t - slot.windowStart < windowMs;
  const prune = (t) => {
    for (const [key, slot] of slots) if (!live(slot, t)) slots.delete(key);
  };
  return {
    /** @param {readonly string[]} keys @param {number} t */
    canConsumeAll(keys, t) {
      if (max <= 0) return false;
      prune(t);
      const unique = [...new Set(keys)];
      const fresh = unique.filter((key) => !slots.has(key)).length;
      if (slots.size + fresh > maxKeys) return false;
      return unique.every((key) => (slots.get(key)?.count ?? 0) < max);
    },
    /** @param {readonly string[]} keys @param {number} t */
    commitAll(keys, t) {
      for (const key of new Set(keys)) {
        const slot = slots.get(key);
        if (live(slot, t)) slot.count += 1;
        else slots.set(key, { windowStart: t, count: 1 });
      }
    },
    /** @param {number} t */
    counts(t) {
      prune(t);
      return Object.fromEntries([...slots].map(([key, slot]) => [key, slot.count]));
    }
  };
}

export function createFixedWindowLimiter(maxPerWindow, windowMs = 60000, { now = Date.now } = {}) {
  const clock = requireClock(now);
  const counter = fixedWindowCounter(requireBudget('maxPerWindow', maxPerWindow), requireWindow(windowMs), clock);
  return function checkAndIncrement() {
    const t = clock();
    if (!counter.canConsume(t)) return false;
    counter.commit(t);
    return true;
  };
}

export function createKeyedFixedWindowLimiter(maxPerWindow, windowMs = 60000, { maxKeys = 1024, now = Date.now } = {}) {
  const clock = requireClock(now);
  const counter = keyedFixedWindowCounter(requireBudget('maxPerWindow', maxPerWindow), requireWindow(windowMs), requireBudget('maxKeys', maxKeys));
  return function tryConsume(key) {
    const t = clock();
    if (!counter.canConsumeAll([key], t)) return false;
    counter.commitAll([key], t);
    return true;
  };
}

export function createConcurrencyGate(maxConcurrent) {
  const max = requireBudget('maxConcurrent', maxConcurrent);
  let inFlight = 0;
  return {
    tryEnter() {
      if (max <= 0 || inFlight >= max) return false;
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

/** @type {WeakSet<object>} */
const issuedSlots = new WeakSet();

/**
 * True only for a slot object issued by runWithFetchSlot whose fetch callback
 * has not settled yet. A look-alike `{ held: true }` is rejected.
 *
 * @param {unknown} slot
 * @returns {boolean}
 */
export function isHeldFetchSlot(slot) {
  return typeof slot === 'object' && slot !== null && issuedSlots.has(slot) && /** @type {LiveUrlFetchSlot} */ (slot).held === true;
}

/**
 * @typedef {'global_rate_limit' | 'host_rate_limit' | 'concurrency_limit'} LiveUrlDenialReason
 * @typedef {{ admitted: true, releaseFetchSlot: () => void }} LiveUrlAdmitted
 *   releaseFetchSlot frees this admission's fetch slot once; later calls do nothing.
 * @typedef {{ admitted: false, reason: LiveUrlDenialReason }} LiveUrlDenied
 * @typedef {LiveUrlAdmitted | LiveUrlDenied} LiveUrlAdmission
 * @typedef {{ readonly held: boolean }} LiveUrlFetchSlot
 * @typedef {{ global: number, hosts: Record<string, number>, inFlight: number }} LiveUrlAdmissionCounters
 *
 * @typedef {object} LiveUrlAdmissionController
 * @property {(hostKeys: readonly string[]) => LiveUrlAdmission} tryAdmit
 *   Step-level primitive for the formal model. Checks the global window,
 *   every host key and the fetch-concurrency slot at one clock reading.
 *   A denial changes no counter. An admission commits all of them together.
 * @property {<T>(hostKeys: readonly string[], fetchFn: (slot: LiveUrlFetchSlot) => T | Promise<T>) =>
 *   Promise<{ admitted: true, value: T } | LiveUrlDenied>} runWithFetchSlot
 *   The only entry point for request handlers. Admits, runs fetchFn while the
 *   slot is held, and frees the slot when fetchFn settles, returns or throws.
 *   Callers never hold a release handle, so nothing can run between
 *   admission and the guard, and analysis cannot run inside the slot unless
 *   it is placed inside fetchFn.
 * @property {() => LiveUrlAdmissionCounters} inspect
 */

/**
 * The only way to spend live-URL budget. Call it after the URL is authorized
 * (mode, kill switch, enable flag, parse, allowlist).
 *
 * @param {{ maxGlobal: number, maxPerHost: number, maxConcurrent: number,
 *   windowMs?: number, maxHostKeys?: number, now?: Clock }} limits
 * @returns {LiveUrlAdmissionController}
 */
export function createLiveUrlAdmissionController({
  maxGlobal,
  maxPerHost,
  maxConcurrent,
  windowMs = 60000,
  maxHostKeys = 1024,
  now = Date.now
}) {
  const clock = requireClock(now);
  const window = requireWindow(windowMs);
  const global = fixedWindowCounter(requireBudget('maxGlobal', maxGlobal), window, clock);
  const hosts = keyedFixedWindowCounter(requireBudget('maxPerHost', maxPerHost), window, requireBudget('maxHostKeys', maxHostKeys));
  const concurrency = requireBudget('maxConcurrent', maxConcurrent);
  let inFlight = 0;

  /** @param {readonly string[]} hostKeys @returns {LiveUrlAdmission} */
  function tryAdmit(hostKeys) {
    if (!Array.isArray(hostKeys) || hostKeys.length === 0 || hostKeys.some((key) => typeof key !== 'string' || key === '')) {
      throw new TypeError('tryAdmit(hostKeys) needs rateLimitHostKeys(host): a non-empty array of non-empty strings');
    }
    const t = clock();
    if (!global.canConsume(t)) return { admitted: false, reason: 'global_rate_limit' };
    if (!hosts.canConsumeAll(hostKeys, t)) return { admitted: false, reason: 'host_rate_limit' };
    if (concurrency <= 0 || inFlight >= concurrency) return { admitted: false, reason: 'concurrency_limit' };

    global.commit(t);
    hosts.commitAll(hostKeys, t);
    inFlight += 1;
    let held = true;
    return {
      admitted: true,
      releaseFetchSlot() {
        if (!held) return;
        held = false;
        inFlight -= 1;
      }
    };
  }

  return {
    tryAdmit,
    async runWithFetchSlot(hostKeys, fetchFn) {
      if (typeof fetchFn !== 'function') throw new TypeError('runWithFetchSlot(hostKeys, fetchFn) needs a fetch callback');
      const admission = tryAdmit(hostKeys);
      if (!admission.admitted) return admission;
      let held = true;
      const slot = Object.freeze({
        get held() {
          return held;
        }
      });
      issuedSlots.add(slot);
      try {
        return { admitted: true, value: await fetchFn(slot) };
      } finally {
        held = false;
        admission.releaseFetchSlot();
      }
    },
    inspect() {
      const t = clock();
      return { global: global.count(t), hosts: hosts.counts(t), inFlight };
    }
  };
}
