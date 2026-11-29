'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_STALE_MS = 10_000;
const DEFAULT_MAX_WAIT_MS = 10_000;
const DEFAULT_BASE_DELAY_MS = 20;
const DEFAULT_MAX_DELAY_MS = 120;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLockPayload(raw) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.token === 'string' &&
      typeof parsed.createdAtMs === 'number' &&
      Number.isFinite(parsed.createdAtMs)
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

async function readLockSnapshot(lockPath) {
  try {
    const [stat, raw] = await Promise.all([
      fs.stat(lockPath),
      fs.readFile(lockPath, 'utf8').catch(() => ''),
    ]);
    const payload = parseLockPayload(raw);
    return { stat, payload };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function computeLockAgeMs(snapshot, nowMs) {
  if (!snapshot) {
    return 0;
  }
  if (snapshot.payload) {
    return nowMs - snapshot.payload.createdAtMs;
  }
  return nowMs - snapshot.stat.mtimeMs;
}

function hashTokenKey(expectedToken) {
  const raw = expectedToken || 'empty';
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Claims an exclusive per-token stale-break guard so only ONE racing process
 * may inspect/rename an expired `.write.lock` for `expectedToken`, preventing
 * lagging contenders from moving a newly acquired live lock.
 */
async function tryClaimBreakGuard(breakPath, staleMs, nowMsFn) {
  try {
    const handle = await fs.open(breakPath, 'wx');
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAtMs: nowMsFn() }), 'utf8');
    await handle.close();
    return true;
  } catch (err) {
    if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES')) {
      throw err;
    }
    // Recover an abandoned break guard only if it is itself stale
    const snap = await readLockSnapshot(breakPath).catch(() => null);
    if (snap && computeLockAgeMs(snap, nowMsFn()) > staleMs) {
      const staleBreak = `${breakPath}.stale.${process.pid}.${crypto.randomUUID()}`;
      await fs.rename(breakPath, staleBreak).catch(() => {});
      await fs.unlink(staleBreak).catch(() => {});
    }
    return false;
  }
}

/**
 * Atomically recovers an expired lockfile without risking unlinking or moving
 * a newly acquired lock from another racing process:
 *  1. Claim exclusive `.write.lock.break.<tokenHash>` via `fs.open(..., 'wx')`
 *  2. Re-verify `.write.lock` still holds the exact expired `expectedToken`
 *  3. Atomically rename `.write.lock` -> `.write.lock.stale.<pid>.<uuid>` and unlink
 *  4. Return `breakPath` so the caller cleans it up only after holding/releasing the new lock.
 */
async function tryRecoverStaleLock(lockPath, snapshot, staleMs, nowMsFn) {
  const expectedToken = snapshot.payload ? snapshot.payload.token : null;
  if (computeLockAgeMs(snapshot, nowMsFn()) <= staleMs) {
    return null;
  }

  const breakPath = `${lockPath}.break.${hashTokenKey(expectedToken)}`;
  const claimed = await tryClaimBreakGuard(breakPath, staleMs, nowMsFn);
  if (!claimed) {
    return null;
  }

  try {
    const latest = await readLockSnapshot(lockPath);
    if (!latest) {
      await fs.unlink(breakPath).catch(() => {});
      return null;
    }
    const latestToken = latest.payload ? latest.payload.token : null;
    if (latestToken !== expectedToken || computeLockAgeMs(latest, nowMsFn()) <= staleMs) {
      await fs.unlink(breakPath).catch(() => {});
      return null;
    }

    const staleTmpPath = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
    try {
      await fs.rename(lockPath, staleTmpPath);
    } catch (err) {
      await fs.unlink(breakPath).catch(() => {});
      if (
        err &&
        (err.code === 'ENOENT' ||
          err.code === 'EPERM' ||
          err.code === 'EACCES' ||
          err.code === 'EBUSY')
      ) {
        return null;
      }
      throw err;
    }

    const movedSnapshot = await readLockSnapshot(staleTmpPath);
    if (movedSnapshot) {
      const movedToken = movedSnapshot.payload ? movedSnapshot.payload.token : null;
      const movedAge = computeLockAgeMs(movedSnapshot, nowMsFn());
      if (movedToken && movedAge <= staleMs && movedToken !== expectedToken) {
        // Restore ONLY if lockPath does not exist (never overwrite a live lock)
        try {
          const restoreFd = await fs.open(lockPath, 'wx');
          await restoreFd.writeFile(JSON.stringify(movedSnapshot.payload), 'utf8');
          await restoreFd.close();
        } catch {
          // Another process already holds lockPath
        }
        await fs.unlink(staleTmpPath).catch(() => {});
        await fs.unlink(breakPath).catch(() => {});
        return null;
      }
      await fs.unlink(staleTmpPath).catch(() => {});
    }

    return breakPath;
  } catch (err) {
    await fs.unlink(breakPath).catch(() => {});
    throw err;
  }
}

/**
 * Acquires an atomic write lock using `fs.open(lockPath, 'wx')`, bounded
 * backoff retries, and race-safe stale lock recovery (> 10s by default).
 *
 * @param {string} lockPath
 * @param {{
 *   staleMs?: number,
 *   maxWaitMs?: number,
 *   baseDelayMs?: number,
 *   maxDelayMs?: number,
 *   nowMs?: () => number,
 *   random?: () => number,
 * }} [options]
 */
async function acquireWriteLock(lockPath, options = {}) {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const nowMsFn = typeof options.nowMs === 'function' ? options.nowMs : () => Date.now();
  const randomFn = typeof options.random === 'function' ? options.random : () => Math.random();

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  const startMs = Date.now();
  let attempt = 0;
  const heldBreakGuards = [];

  try {
    while (true) {
      const token = crypto.randomUUID();
      const payload = JSON.stringify({
        token,
        pid: process.pid,
        createdAtMs: nowMsFn(),
      });

      let handle = null;
      try {
        handle = await fs.open(lockPath, 'wx');
        await handle.writeFile(payload, 'utf8');
        await handle.close();
        handle = null;

        const guardsToRelease = heldBreakGuards.splice(0, heldBreakGuards.length);

        return {
          lockPath,
          token,
          release: async () => {
            try {
              const current = await readLockSnapshot(lockPath);
              if (current && current.payload && current.payload.token !== token) {
                // Our lock expired and was superseded by another process; do NOT unlink their lock.
                return false;
              }
              await fs.unlink(lockPath).catch((err) => {
                if (err && err.code !== 'ENOENT') {
                  throw err;
                }
              });
              return true;
            } finally {
              for (const g of guardsToRelease) {
                await fs.unlink(g).catch(() => {});
              }
            }
          },
        };
      } catch (err) {
        if (handle) {
          await handle.close().catch(() => {});
          await fs.unlink(lockPath).catch(() => {});
        }

        if (!err || (err.code !== 'EEXIST' && err.code !== 'EPERM' && err.code !== 'EACCES')) {
          throw err;
        }

        const snapshot = await readLockSnapshot(lockPath).catch(() => null);
        if (snapshot && computeLockAgeMs(snapshot, nowMsFn()) > staleMs) {
          const breakPath = await tryRecoverStaleLock(lockPath, snapshot, staleMs, nowMsFn);
          if (breakPath) {
            heldBreakGuards.push(breakPath);
            continue;
          }
        }

        const elapsed = Date.now() - startMs;
        if (elapsed >= maxWaitMs) {
          const lockErr = new Error(
            `Timed out waiting for VibeLog write lock after ${maxWaitMs}ms (${lockPath})`
          );
          lockErr.code = 'VIBELOG_LOCK_TIMEOUT';
          throw lockErr;
        }

        const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.min(attempt, 6)));
        const jitter = Math.floor(randomFn() * Math.max(5, Math.floor(expDelay * 0.4)));
        const waitMs = Math.min(expDelay + jitter, Math.max(1, maxWaitMs - elapsed));
        attempt += 1;
        await sleep(waitMs);
      }
    }
  } catch (err) {
    for (const g of heldBreakGuards) {
      await fs.unlink(g).catch(() => {});
    }
    throw err;
  }
}

/**
 * Executes `fn` while holding the atomic write lock at `lockPath`.
 */
async function withWriteLock(lockPath, fn, options = {}) {
  const lock = await acquireWriteLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

module.exports = {
  DEFAULT_STALE_MS,
  acquireWriteLock,
  withWriteLock,
};
