// Persists only month, call counts, token estimate and warn flag: never article
// text, span text, URLs or credentials. Writers hold an O_EXCL lock file and
// write through a per-write temp file renamed over the store.

import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_TYPESAFE_BUDGET_STORE_FILE = '/var/lib/media-lens/typesafe-budget.json';
export const TYPESAFE_BUDGET_STORE_VERSION = 1;
export const BUDGET_STORE_LOCK_SUFFIX = '.lock';

const ALLOWED_KEYS = new Set(['version', 'month', 'calls', 'estimatedTokens', 'warnEmitted', 'inFlightCalls', 'carriedCalls']);
const CALENDAR_MONTH = /^(19[7-9]\d|[2-9]\d{3})-(0[1-9]|1[0-2])$/;

function defaultIo() {
  return {
    readFileSync,
    writeFileSync,
    mkdirSync,
    renameSync,
    openSync,
    closeSync,
    unlinkSync
  };
}

function resolveIo(io = {}) {
  const defaults = defaultIo();
  return {
    readFileSync: typeof io.readFileSync === 'function' ? io.readFileSync : defaults.readFileSync,
    writeFileSync: typeof io.writeFileSync === 'function' ? io.writeFileSync : defaults.writeFileSync,
    mkdirSync: typeof io.mkdirSync === 'function' ? io.mkdirSync : defaults.mkdirSync,
    renameSync: typeof io.renameSync === 'function' ? io.renameSync : defaults.renameSync,
    openSync: typeof io.openSync === 'function' ? io.openSync : defaults.openSync,
    closeSync: typeof io.closeSync === 'function' ? io.closeSync : defaults.closeSync,
    unlinkSync: typeof io.unlinkSync === 'function' ? io.unlinkSync : defaults.unlinkSync
  };
}

function lockPathFor(storePath) {
  return `${storePath}${BUDGET_STORE_LOCK_SUFFIX}`;
}

function sleepMs(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

export function acquireBudgetStoreLock(storePath, io = {}, { maxAttempts = 200, baseDelayMs = 2 } = {}) {
  const resolvedIo = resolveIo(io);
  const lockPath = lockPathFor(storePath);
  resolvedIo.mkdirSync(dirname(storePath), { recursive: true });
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const fd = resolvedIo.openSync(lockPath, 'wx', 0o600);
      return {
        fd,
        release() {
          try {
            resolvedIo.closeSync(fd);
          } finally {
            try {
              resolvedIo.unlinkSync(lockPath);
            } catch {}
          }
        }
      };
    } catch (err) {
      if (err?.code === 'EEXIST') {
        sleepMs(baseDelayMs + Math.min(attempt, 40));
        continue;
      }
      throw err;
    }
  }
  throw new Error('typesafe budget store lock timeout');
}

export function sanitizeBudgetStoreRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  if (raw.version !== TYPESAFE_BUDGET_STORE_VERSION) return null;
  if (typeof raw.month !== 'string' || !CALENDAR_MONTH.test(raw.month)) return null;
  if (!Number.isSafeInteger(raw.calls) || raw.calls < 0) return null;
  if (!Number.isSafeInteger(raw.estimatedTokens) || raw.estimatedTokens < 0) return null;
  if (typeof raw.warnEmitted !== 'boolean') return null;
  const inFlightCalls = raw.inFlightCalls === undefined ? 0 : raw.inFlightCalls;
  if (!Number.isSafeInteger(inFlightCalls) || inFlightCalls < 0 || inFlightCalls > raw.calls) return null;
  const carriedCalls = raw.carriedCalls === undefined ? 0 : raw.carriedCalls;
  if (!Number.isSafeInteger(carriedCalls) || carriedCalls < 0 || carriedCalls > inFlightCalls) return null;
  const record = {
    version: TYPESAFE_BUDGET_STORE_VERSION,
    month: raw.month,
    calls: raw.calls,
    estimatedTokens: raw.estimatedTokens,
    warnEmitted: raw.warnEmitted
  };
  if (inFlightCalls > 0) record.inFlightCalls = inFlightCalls;
  if (carriedCalls > 0) record.carriedCalls = carriedCalls;
  return record;
}

export function readBudgetStore(storePath, io = {}) {
  if (typeof storePath !== 'string' || storePath.length === 0) return null;
  const resolvedIo = resolveIo(io);
  try {
    const raw = JSON.parse(resolvedIo.readFileSync(storePath, 'utf8'));
    const record = sanitizeBudgetStoreRecord(raw);
    if (!record) {
      throw Object.assign(new Error('invalid typesafe budget store record'), { code: 'BUDGET_STORE_INVALID' });
    }
    return record;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    if (err?.code === 'BUDGET_STORE_INVALID') throw err;
    throw Object.assign(new Error('typesafe budget store unreadable'), {
      code: 'BUDGET_STORE_UNAVAILABLE',
      cause: err
    });
  }
}

export function writeBudgetStore(storePath, record, io = {}) {
  if (typeof storePath !== 'string' || storePath.length === 0) return;
  const resolvedIo = resolveIo(io);
  const payload = sanitizeBudgetStoreRecord(record);
  if (!payload) {
    throw new Error('refusing to write invalid typesafe budget store record');
  }
  resolvedIo.mkdirSync(dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    resolvedIo.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    resolvedIo.renameSync(tmpPath, storePath);
  } catch (err) {
    try {
      resolvedIo.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Read-modify-write under an exclusive lock. When mutator returns null, the
 * current record is returned and no write occurs.
 */
export function mutateBudgetStore(storePath, mutator, io = {}) {
  if (typeof storePath !== 'string' || storePath.length === 0) {
    throw new Error('mutateBudgetStore requires a store path');
  }
  const resolvedIo = resolveIo(io);
  const lock = acquireBudgetStoreLock(storePath, resolvedIo);
  try {
    const current = readBudgetStore(storePath, resolvedIo);
    const next = mutator(current);
    if (next == null) return current;
    writeBudgetStore(storePath, next, resolvedIo);
    return next;
  } finally {
    lock.release();
  }
}
