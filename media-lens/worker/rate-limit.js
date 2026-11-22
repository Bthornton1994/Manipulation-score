/**
 * Fixed (not sliding) windows. Every limiter fails closed: a zero or
 * negative budget admits nothing, and a keyed map that is full of live keys
 * rejects new keys instead of growing.
 *
 * @typedef {() => number} Clock
 */

/**
 * @param {number} max
 * @param {number} windowMs
 * @param {Clock} now
 */
function fixedWindowCounter(max, windowMs, now) {
  let windowStart = now();
  let count = 0;
  const roll = () => {
    if (now() - windowStart >= windowMs) {
      windowStart = now();
      count = 0;
    }
  };
  return {
    canConsume() {
      roll();
      return max > 0 && count < max;
    },
    commit() {
      roll();
      count += 1;
    },
    count() {
      roll();
      return count;
    }
  };
}

/**
 * @param {number} max
 * @param {number} windowMs
 * @param {number} maxKeys
 * @param {Clock} now
 */
function keyedFixedWindowCounter(max, windowMs, maxKeys, now) {
  /** @type {Map<string, { windowStart: number, count: number }>} */
  const slots = new Map();
  const live = (slot) => slot !== undefined && now() - slot.windowStart < windowMs;
  const prune = () => {
    for (const [key, slot] of slots) if (!live(slot)) slots.delete(key);
  };
  const countOf = (key) => {
    const slot = slots.get(key);
    return live(slot) ? slot.count : 0;
  };
  return {
    /** @param {readonly string[]} keys */
    canConsumeAll(keys) {
      if (max <= 0) return false;
      prune();
      const unique = [...new Set(keys)];
      const fresh = unique.filter((key) => !slots.has(key)).length;
      if (slots.size + fresh > maxKeys) return false;
      return unique.every((key) => countOf(key) < max);
    },
    /** @param {readonly string[]} keys */
    commitAll(keys) {
      for (const key of new Set(keys)) {
        const slot = slots.get(key);
        if (live(slot)) slot.count += 1;
        else slots.set(key, { windowStart: now(), count: 1 });
      }
    },
    counts() {
      prune();
      return Object.fromEntries([...slots].map(([key, slot]) => [key, slot.count]));
    }
  };
}

export function createFixedWindowLimiter(maxPerWindow, windowMs = 60000, { now = Date.now } = {}) {
  const counter = fixedWindowCounter(maxPerWindow, windowMs, now);
  return function checkAndIncrement() {
    if (!counter.canConsume()) return false;
    counter.commit();
    return true;
  };
}

export function createKeyedFixedWindowLimiter(maxPerWindow, windowMs = 60000, { maxKeys = 1024, now = Date.now } = {}) {
  const counter = keyedFixedWindowCounter(maxPerWindow, windowMs, maxKeys, now);
  return function tryConsume(key) {
    if (!counter.canConsumeAll([key])) return false;
    counter.commitAll([key]);
    return true;
  };
}

export function createConcurrencyGate(maxConcurrent) {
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

/**
 * @typedef {'global_rate_limit' | 'host_rate_limit' | 'concurrency_limit'} LiveUrlDenialReason
 * @typedef {{ admitted: true, releaseFetchSlot: () => void }} LiveUrlAdmitted
 *   releaseFetchSlot frees this admission's fetch slot once; later calls do nothing.
 * @typedef {{ admitted: false, reason: LiveUrlDenialReason }} LiveUrlDenied
 * @typedef {LiveUrlAdmitted | LiveUrlDenied} LiveUrlAdmission
 * @typedef {{ global: number, hosts: Record<string, number>, inFlight: number }} LiveUrlAdmissionCounters
 *
 * @typedef {object} LiveUrlAdmissionController
 * @property {(hostKeys: readonly string[]) => LiveUrlAdmission} tryAdmit
 *   Checks the global window, every host key and the fetch-concurrency slot.
 *   A denial changes no counter. An admission commits all of them together.
 * @property {() => LiveUrlAdmissionCounters} inspect
 */

/**
 * The only way to spend live-URL budget. Call it after the URL is authorized
 * (mode, kill switch, enable flag, parse, allowlist) and release the slot in
 * the `finally` around the fetch, before analysis starts.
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
  const global = fixedWindowCounter(maxGlobal, windowMs, now);
  const hosts = keyedFixedWindowCounter(maxPerHost, windowMs, maxHostKeys, now);
  let inFlight = 0;

  return {
    tryAdmit(hostKeys) {
      if (!Array.isArray(hostKeys) || hostKeys.length === 0 || hostKeys.some((key) => typeof key !== 'string' || key === '')) {
        throw new TypeError('tryAdmit(hostKeys) needs rateLimitHostKeys(host): a non-empty array of non-empty strings');
      }
      if (!global.canConsume()) return { admitted: false, reason: 'global_rate_limit' };
      if (!hosts.canConsumeAll(hostKeys)) return { admitted: false, reason: 'host_rate_limit' };
      if (maxConcurrent <= 0 || inFlight >= maxConcurrent) return { admitted: false, reason: 'concurrency_limit' };

      global.commit();
      hosts.commitAll(hostKeys);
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
    },
    inspect() {
      return { global: global.count(), hosts: hosts.counts(), inFlight };
    }
  };
}
