'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createClock } = require('../src/core/time');

async function createTempWorkspace(prefix = 'vibelog-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return dir;
}

async function removeTempDir(dir) {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function createFixedClock(startIso = '2026-11-28T22:15:00+05:30', stepMs = 0) {
  let currentMs = Date.parse(startIso);
  return createClock({
    nowMs: () => {
      const v = currentMs;
      currentMs += stepMs;
      return v;
    },
    offsetEastMinutes: 330,
  });
}

module.exports = {
  createFixedClock,
  createTempWorkspace,
  removeTempDir,
};
