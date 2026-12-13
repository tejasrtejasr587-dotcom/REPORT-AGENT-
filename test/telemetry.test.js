'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRedactor } = require('../src/core/redactor');
const {
  appendAttachmentUpdate,
  appendEnrichmentUpdate,
  appendEntry,
  appendRatingUpdate,
  getTelemetryPaths,
  readEntries,
  readRawTelemetryRecords,
  replayTelemetryRecords,
} = require('../src/core/telemetry');
const { formatIsoLocal, parseIsoWithOffset } = require('../src/core/time');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('time module formats ISO 8601 local offset and preserves recorded offset when parsing', () => {
  const iso = formatIsoLocal(Date.parse('2026-11-28T16:45:00Z'), 330);
  assert.equal(iso, '2026-11-28T22:15:00+05:30');

  const parsed = parseIsoWithOffset('2026-11-28T23:30:00-07:00');
  assert.deepEqual(parsed, {
    dateKey: '2026-11-28',
    hour: 23,
    minute: 30,
    second: 0,
    offset: '-07:00',
    epochMs: Date.parse('2026-11-28T23:30:00-07:00'),
  });
});

test('appendEntry + compact rating/attachment deltas write authoritative jsonl and append-only log.txt mirror', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 60_000);

  try {
    const created = await appendEntry(
      ws,
      {
        entry_id: 'entry-1',
        event_type: 'session_end',
        ide: 'unknown-editor',
        model: '',
        workspace_name: 'demo-repo',
        active_file: 'src/app.js',
        language: 'javascript',
        prompt: 'Fix auth token sk-proj-1234567890abcdef123456 leak',
        output: 'Patched successfully',
        tags: ['auth'],
      },
      { redactor, clock }
    );

    assert.equal(created.ide, null);
    assert.equal(created.model, null);
    assert.equal(created.prompt.includes('sk-proj-'), false);
    assert.ok(created.prompt.includes('[REDACTED:API_KEY]'));

    await appendRatingUpdate(
      ws,
      {
        entry_id: 'entry-1',
        rating: 'worked',
        score: 80,
        score_breakdown: { base: 80, clamp_adjustment: 0, final_score: 80 },
        tags: ['auth', 'verified'],
      },
      { redactor, clock }
    );

    await appendAttachmentUpdate(
      ws,
      {
        entry_id: 'entry-1',
        screenshot_paths: ['.vibelog/media/entry-1_1.png'],
      },
      { clock }
    );

    const { telemetryPath, logPath } = getTelemetryPaths(ws);
    const rawRecords = await readRawTelemetryRecords(telemetryPath);
    assert.equal(rawRecords.length, 3);

    // Verify compact delta records do NOT duplicate prompt, output, diagnostics, or original timestamp
    const ratingDelta = rawRecords[1];
    assert.equal(ratingDelta.event_type, 'rating');
    assert.equal(ratingDelta.prompt, undefined);
    assert.equal(ratingDelta.output, undefined);
    assert.equal(ratingDelta.diagnostics, undefined);
    assert.equal(ratingDelta.timestamp, undefined);
    assert.equal(ratingDelta.event_timestamp, '2026-11-28T22:16:00+05:30');

    const attachDelta = rawRecords[2];
    assert.equal(attachDelta.event_type, 'attachment');
    assert.equal(attachDelta.prompt, undefined);
    assert.equal(attachDelta.output, undefined);
    assert.equal(attachDelta.timestamp, undefined);
    assert.deepEqual(attachDelta.screenshot_paths, ['.vibelog/media/entry-1_1.png']);

    // Verify replay preserves original timestamp, prompt, output while merging deltas
    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    const e = entries[0];
    assert.equal(e.timestamp, '2026-11-28T22:15:00+05:30');
    assert.equal(e.updated_at, '2026-11-28T22:17:00+05:30');
    assert.equal(e.prompt, 'Fix auth token [REDACTED:API_KEY] leak');
    assert.equal(e.output, 'Patched successfully');
    assert.equal(e.rating, 'worked');
    assert.equal(e.score, 80);
    assert.deepEqual(e.tags, ['auth', 'verified']);
    assert.deepEqual(e.screenshot_paths, ['.vibelog/media/entry-1_1.png']);

    // Verify log.txt mirror has ONE [ENTRY ...] block and TWO [UPDATE ...] blocks
    const logText = await fs.readFile(logPath, 'utf8');
    assert.equal((logText.match(/\[ENTRY /g) || []).length, 1);
    assert.equal((logText.match(/\[UPDATE entry_id=entry-1 /g) || []).length, 2);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('fail-closed redaction aborts write before creating telemetry.jsonl or log.txt', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor({
    customPatterns: ['^(a+)+$'],
    workerTimeoutMs: 50,
  });
  try {
    await assert.rejects(
      () =>
        appendEntry(
          ws,
          {
            entry_id: 'entry-fail',
            prompt: `${'a'.repeat(32)}!`,
            output: 'never persisted',
          },
          { redactor }
        ),
      (err) => err.code === 'VIBELOG_REDACTION_FAILED'
    );

    const { telemetryPath, logPath } = getTelemetryPaths(ws);
    await assert.rejects(() => fs.access(telemetryPath), { code: 'ENOENT' });
    await assert.rejects(() => fs.access(logPath), { code: 'ENOENT' });
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('replayTelemetryRecords applies latest event per entry_id without clobbering original blobs', () => {
  const replayed = replayTelemetryRecords([
    {
      schema_version: 1,
      entry_id: 'e-1',
      event_type: 'session_start',
      timestamp: '2026-11-28T10:00:00+05:30',
      prompt: 'Original prompt',
      output: null,
      ide: 'antigravity',
      model: 'claude-sonnet',
    },
    {
      schema_version: 1,
      entry_id: 'e-1',
      event_type: 'session_end',
      timestamp: '2026-11-28T10:05:00+05:30',
      duration_sec: 300,
      output: 'Done',
    },
    {
      schema_version: 1,
      entry_id: 'e-1',
      event_type: 'rating',
      event_timestamp: '2026-11-28T10:10:00+05:30',
      rating: 'partly',
      score: 52,
    },
    {
      schema_version: 1,
      entry_id: 'e-1',
      event_type: 'attachment',
      event_timestamp: '2026-11-28T10:12:00+05:30',
      screenshot_paths: ['.vibelog/media/e-1_1.png'],
    },
  ]);

  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].started_at, '2026-11-28T10:00:00+05:30');
  assert.equal(replayed[0].timestamp, '2026-11-28T10:05:00+05:30');
  assert.equal(replayed[0].prompt, 'Original prompt');
  assert.equal(replayed[0].output, 'Done');
  assert.equal(replayed[0].rating, 'partly');
  assert.equal(replayed[0].score, 52);
  assert.equal(replayed[0].ide, 'antigravity');
  assert.deepEqual(replayed[0].screenshot_paths, ['.vibelog/media/e-1_1.png']);
});

test('session_start -> session_end via appendEntry preserves prompt and started_at and appends UPDATE block', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 120_000);

  try {
    await appendEntry(
      ws,
      {
        entry_id: 'sess-1',
        event_type: 'session_start',
        ide: 'vscode',
        prompt: 'Refactor lockfile cleanup',
        git: { branch: 'main', head_before: 'abc111', dirty_baseline: false },
      },
      { redactor, clock }
    );

    await appendEntry(
      ws,
      {
        entry_id: 'sess-1',
        event_type: 'session_end',
        output: 'Completed safely',
        duration_sec: 120,
        git: { head_after: 'def222', files_touched: ['src/core/lock.js'] },
      },
      { redactor, clock }
    );

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].prompt, 'Refactor lockfile cleanup');
    assert.equal(entries[0].output, 'Completed safely');
    assert.equal(entries[0].started_at, '2026-11-28T22:15:00+05:30');
    assert.equal(entries[0].timestamp, '2026-11-28T22:17:00+05:30');
    assert.equal(entries[0].git.head_before, 'abc111');
    assert.equal(entries[0].git.head_after, 'def222');

    const logText = await fs.readFile(getTelemetryPaths(ws).logPath, 'utf8');
    assert.equal((logText.match(/\[ENTRY /g) || []).length, 1);
    assert.equal((logText.match(/\[UPDATE entry_id=sess-1 /g) || []).length, 1);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('malformed/truncated JSONL lines log a warning and are skipped without crashing replay', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 60_000);
  try {
    await appendEntry(
      ws,
      { entry_id: 'good-1', event_type: 'session_end', prompt: 'First ok', rating: 'worked', score: 80 },
      { redactor, clock }
    );

    const { telemetryPath } = getTelemetryPaths(ws);
    // Simulate crash mid-write leaving a truncated JSON line without trailing newline
    await fs.appendFile(telemetryPath, '{"schema_version":1,"entry_id":"broken', 'utf8');

    await appendEntry(
      ws,
      { entry_id: 'good-2', event_type: 'session_end', prompt: 'Second ok', rating: 'partly', score: 50 },
      { redactor, clock }
    );

    const warnings = [];
    const { entries } = await readEntries(ws, {
      includeWarnings: true,
      onWarning: (msg) => warnings.push(msg),
    });

    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('Skipping malformed/truncated JSONL line 2'));
    assert.deepEqual(
      entries.map((e) => e.entry_id),
      ['good-1', 'good-2']
    );
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('appendEnrichmentUpdate merges git, diagnostics, and active_plugins without overwriting prompt/rating and skips duplicate writes', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-12-13T11:00:00+05:30', 30_000);
  try {
    await appendEntry(
      ws,
      {
        entry_id: 'mcp-1',
        event_type: 'session_end',
        capture_source: 'mcp',
        prompt: 'Audit git branch and fix plugin stats',
        output: 'Logged via MCP tool',
        rating: 'worked',
        score: 82,
      },
      { redactor, clock }
    );

    const delta = await appendEnrichmentUpdate(
      ws,
      'mcp-1',
      {
        active_file: 'src/core/telemetry.js',
        language: 'javascript',
        git: {
          branch: 'main',
          files_touched: ['src/core/telemetry.js', 'src/core/pluginAnalyzer.js'],
          lines_added: 24,
          lines_removed: 4,
        },
        diagnostics: {
          before: [{ relativePath: 'src/core/telemetry.js', code: 'E1', severity: 0, source: 'eslint', message: 'Leak sk-proj-1234567890abcdef123456' }],
          after: [],
          errors_fixed: 1,
          errors_added: 0,
          error_codes_added: [],
          diagnostic_sources_fixed: { eslint: 1 },
          diagnostic_sources_added: {},
        },
        plugins: {
          active_plugins: ['dbaeumer.vscode-eslint', 'eamodio.gitlens'],
        },
      },
      { redactor, clock }
    );
    assert.equal(delta.event_type, 'enrichment');
    assert.equal(delta.diagnostics.before[0].message.includes('sk-proj-'), false);

    // Duplicate enrichment without force is skipped cleanly
    const second = await appendEnrichmentUpdate(
      ws,
      'mcp-1',
      { git: { branch: 'other' } },
      { redactor, clock }
    );
    assert.equal(second.skipped, true);
    assert.equal(second.reason, 'already_enriched');

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].prompt, 'Audit git branch and fix plugin stats');
    assert.equal(entries[0].rating, 'worked');
    assert.equal(entries[0].score, 82);
    assert.equal(entries[0].active_file, 'src/core/telemetry.js');
    assert.equal(entries[0].git.branch, 'main');
    assert.deepEqual(entries[0].git.files_touched, ['src/core/telemetry.js', 'src/core/pluginAnalyzer.js']);
    assert.deepEqual(entries[0].diagnostics.diagnostic_sources_fixed, { eslint: 1 });
    assert.ok(entries[0].plugins.activated_in_session.includes('dbaeumer.vscode-eslint'));
    assert.ok(entries[0].plugins.active_plugins.includes('eamodio.gitlens'));

    const rawRecords = await readRawTelemetryRecords(getTelemetryPaths(ws).telemetryPath);
    assert.equal(rawRecords.length, 2);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});
