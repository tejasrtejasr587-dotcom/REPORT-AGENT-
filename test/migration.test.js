'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { computeLegacyEntryId, migrateLegacyLog } = require('../src/core/migration');
const { createRedactor } = require('../src/core/redactor');
const { getTelemetryPaths, readEntries } = require('../src/core/telemetry');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('legacy migration backs up log.txt, preserves original untouched, redacts telemetry, and assigns deterministic sha256 IDs', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 1000);

  try {
    const vibelogDir = path.join(ws, '.vibelog');
    await fs.mkdir(vibelogDir, { recursive: true });
    const legacyContent = [
      'ts=2026-11-20T09:30:00+05:30 ide=vscode model=null rating=worked score=80 tags=init',
      '[prompt]',
      'Configure API key sk-proj-1234567890abcdef123456 safely',
      '[output]',
      'Added env loader',
      '=====',
      'ts=2026-11-21T11:00:00+05:30 rating=failed',
      '[prompt]',
      'Retry build',
      '[output]',
      'Compile failed',
      '=====',
      '',
    ].join('\r\n');

    const { logPath } = getTelemetryPaths(ws);
    await fs.writeFile(logPath, legacyContent, 'utf8');

    const res = await migrateLegacyLog(ws, { redactor, clock });
    assert.equal(res.foundLegacyLog, true);
    assert.equal(res.migratedCount, 2);
    assert.equal(res.skippedCount, 0);
    assert.equal(res.secretScan.hasFindings, true);
    assert.equal(res.proposeGitignore, true);
    assert.ok(res.backupDir);

    // Original log.txt must be byte-for-byte untouched!
    assert.equal(await fs.readFile(logPath, 'utf8'), legacyContent);
    // Backup copy matches original log.txt
    assert.equal(await fs.readFile(path.join(res.backupDir, 'log.txt'), 'utf8'), legacyContent);

    // Deterministic sha256(raw_block + ":" + ordinal) IDs
    const normalized = legacyContent.replace(/\r\n/g, '\n');
    const blocks = normalized
      .split(/^=====\s*$/m)
      .map((b) => b.replace(/^\n+|\n+$/g, ''))
      .filter(Boolean);
    const expectedId0 = crypto.createHash('sha256').update(`${blocks[0]}:0`, 'utf8').digest('hex');
    const expectedId1 = crypto.createHash('sha256').update(`${blocks[1]}:1`, 'utf8').digest('hex');

    assert.equal(computeLegacyEntryId(blocks[0], 0), expectedId0);
    assert.equal(res.migratedIds[0], expectedId0);
    assert.equal(res.migratedIds[1], expectedId1);

    const entries = await readEntries(ws);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].event_type, 'migration');
    assert.equal(entries[0].prompt.includes('sk-proj-'), false);
    assert.ok(entries[0].prompt.includes('[REDACTED:API_KEY]'));
    assert.equal(entries[1].ide, null);
    assert.equal(entries[1].model, null);

    // Re-running migration is idempotent (skips already migrated entries)
    const secondRun = await migrateLegacyLog(ws, { redactor, clock });
    assert.equal(secondRun.migratedCount, 0);
    assert.equal(secondRun.skippedCount, 2);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('legacy migration skips proposing .gitignore when .vibelog/ is already ignored', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  try {
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(path.join(ws, '.gitignore'), 'node_modules/\n.vibelog/\n', 'utf8');
    await fs.writeFile(
      path.join(ws, '.vibelog', 'log.txt'),
      'ts=2026-11-20T09:30:00+05:30\n[prompt]\nBearer secret-token-1234567890\n=====\n',
      'utf8'
    );

    const res = await migrateLegacyLog(ws, { redactor });
    assert.equal(res.secretScan.hasFindings, true);
    assert.equal(res.proposeGitignore, false);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});
