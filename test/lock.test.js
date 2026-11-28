'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { acquireWriteLock, withWriteLock } = require('../src/core/lock');
const { createTempWorkspace, removeTempDir } = require('./helpers');

test('withWriteLock serializes concurrent async writers without interleaving', async () => {
  const ws = await createTempWorkspace();
  try {
    const lockPath = path.join(ws, '.vibelog', '.write.lock');
    const targetFile = path.join(ws, '.vibelog', 'concurrent.txt');

    await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        withWriteLock(lockPath, async () => {
          const prev = await fs.readFile(targetFile, 'utf8').catch(() => '');
          await new Promise((r) => setTimeout(r, (idx % 3) * 5));
          await fs.writeFile(targetFile, `${prev}writer-${idx}\n`, 'utf8');
        })
      )
    );

    const lines = (await fs.readFile(targetFile, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 16);
    assert.equal(new Set(lines).size, 16);
  } finally {
    await removeTempDir(ws);
  }
});

test('acquireWriteLock times out when lock is fresh and held past maxWaitMs', async () => {
  const ws = await createTempWorkspace();
  try {
    const lockPath = path.join(ws, '.vibelog', '.write.lock');
    const lock = await acquireWriteLock(lockPath);
    try {
      await assert.rejects(
        () => acquireWriteLock(lockPath, { maxWaitMs: 120, baseDelayMs: 15, staleMs: 10_000 }),
        (err) => err.code === 'VIBELOG_LOCK_TIMEOUT'
      );
    } finally {
      await lock.release();
    }
  } finally {
    await removeTempDir(ws);
  }
});

test('stale-lock recovery: multiple concurrent contenders break expired lock safely without deleting winner lock', async () => {
  const ws = await createTempWorkspace();
  try {
    const vibelogDir = path.join(ws, '.vibelog');
    const lockPath = path.join(vibelogDir, '.write.lock');
    const outputFile = path.join(vibelogDir, 'race.log');
    await fs.mkdir(vibelogDir, { recursive: true });

    // Seed an expired stale lock (> 10 seconds old)
    const stalePayload = JSON.stringify({
      token: 'dead-owner-token',
      pid: 999999,
      createdAtMs: Date.now() - 25_000,
    });
    await fs.writeFile(lockPath, stalePayload, 'utf8');
    const oldTime = new Date(Date.now() - 25_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    // Also test cross-thread contention via worker_threads racing concurrently on the stale lock
    const workerCode = `
      const { parentPort, workerData } = require('node:worker_threads');
      const fs = require('node:fs/promises');
      const { withWriteLock } = require(workerData.lockModulePath);

      (async () => {
        await withWriteLock(
          workerData.lockPath,
          async () => {
            const before = await fs.readFile(workerData.outputFile, 'utf8').catch(() => '');
            await new Promise((r) => setTimeout(r, 40));
            await fs.writeFile(workerData.outputFile, before + 'thread-' + workerData.id + '\\n', 'utf8');
          },
          { staleMs: 10_000, maxWaitMs: 4000, baseDelayMs: 10 }
        );
        parentPort.postMessage({ ok: true });
      })().catch((err) => {
        parentPort.postMessage({ ok: false, error: err.message });
      });
    `;

    const lockModulePath = path.join(__dirname, '..', 'src', 'core', 'lock.js');
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, id) =>
        new Promise((resolve, reject) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { id, lockModulePath, lockPath, outputFile },
          });
          w.on('message', resolve);
          w.on('error', reject);
        })
      )
    );

    for (const r of results) {
      assert.equal(r.ok, true, r.error);
    }

    const lines = (await fs.readFile(outputFile, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 6);
    assert.equal(new Set(lines).size, 6);

    // No leftover lock or .stale.* temp files
    const remaining = await fs.readdir(vibelogDir);
    assert.deepEqual(remaining.sort(), ['race.log']);
  } finally {
    await removeTempDir(ws);
  }
});

test('slow lock owner whose stale lock was broken cannot unlink the new owner live lock', async () => {
  const ws = await createTempWorkspace();
  try {
    const lockPath = path.join(ws, '.vibelog', '.write.lock');
    let fakeNow = 100_000;
    const oldLock = await acquireWriteLock(lockPath, { nowMs: () => fakeNow });

    // Advance clock > 10s so another contender breaks oldLock
    fakeNow = 120_000;
    const newLock = await acquireWriteLock(lockPath, {
      staleMs: 10_000,
      nowMs: () => fakeNow,
    });

    // Slow old owner finishes and calls release(): must return false and leave newLock intact!
    const releasedOld = await oldLock.release();
    assert.equal(releasedOld, false);

    const currentPayload = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    assert.equal(currentPayload.token, newLock.token);

    const releasedNew = await newLock.release();
    assert.equal(releasedNew, true);
  } finally {
    await removeTempDir(ws);
  }
});
