'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('../src/core/analyzer');
const {
  formatLessonForApproval,
  suggestLessonFromPattern,
} = require('../src/core/compounder');
const { DEFAULT_CONFIG, resolveConfig } = require('../src/core/config');
const { ERROR_CODES, getErrorMessage } = require('../src/core/errorMessages');
const { exportReportBundle, generateSummaryText } = require('../src/core/export');
const { CONFIDENCE, INTENTS, SUGGESTION_POOL, parseIntent } = require('../src/core/intentParser');
const { createRedactor } = require('../src/core/redactor');
const { generateSeedEntries } = require('../src/core/seed');
const {
  appendEntry,
  appendNoteUpdate,
  getTelemetryPaths,
  readEntries,
} = require('../src/core/telemetry');
const {
  CASUAL_HIDDEN_FEATURES,
  LEVELS,
  getMilestoneMessage,
  getUserLevel,
} = require('../src/core/userLevel');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

// =========================================================================
// Suite 1: intentParser.js (18 tests)
// =========================================================================

test('intentParser handles null, undefined, empty string, and non-strings safely', () => {
  for (const bad of [null, undefined, '', '   ', 42, {}]) {
    const res = parseIntent(bad);
    assert.equal(res.intent, INTENTS.UNKNOWN);
    assert.equal(res.confidence, CONFIDENCE.LOW);
    assert.equal(res.suggestions.length, 3);
  }
});

test('intentParser treats numeric-only strings as UNKNOWN with 3 suggestions', () => {
  const res = parseIntent('123456');
  assert.equal(res.intent, INTENTS.UNKNOWN);
  assert.equal(res.confidence, CONFIDENCE.LOW);
  assert.equal(res.suggestions.length, 3);
});

test('intentParser parses session start variations cleanly', () => {
  assert.equal(parseIntent('start').intent, INTENTS.SESSION_START);
  assert.equal(parseIntent('Start New Session').intent, INTENTS.SESSION_START);
  assert.equal(parseIntent('begin session').confidence, CONFIDENCE.HIGH);
});

test('intentParser parses session worked outcomes cleanly', () => {
  const res = parseIntent('done it worked');
  assert.equal(res.intent, INTENTS.SESSION_END_WORKED);
  assert.equal(res.confidence, CONFIDENCE.HIGH);
  assert.equal(res.params.outcome, 'worked');
  assert.equal(parseIntent('worked').intent, INTENTS.SESSION_END_WORKED);
});

test('intentParser prioritizes partly worked before generic worked', () => {
  for (const phrase of ['done it partly worked', 'partly worked', 'partly']) {
    const res = parseIntent(phrase);
    assert.equal(res.intent, INTENTS.SESSION_END_PARTLY);
    assert.equal(res.params.outcome, 'partly');
  }
});

test('intentParser preserves apostrophes and detects failed outcomes', () => {
  const res = parseIntent("it didn't work");
  assert.equal(res.intent, INTENTS.SESSION_END_FAILED);
  assert.equal(res.params.outcome, 'failed');
  assert.ok(res.normalized.includes("didn't"));
  assert.equal(parseIntent('done it failed').intent, INTENTS.SESSION_END_FAILED);
});

test('intentParser extracts raw note preserving file paths, colons, line numbers, and punctuation', () => {
  const res = parseIntent('  note src/app.js:42 Fix TS2322 guard & null-check!  ');
  assert.equal(res.intent, INTENTS.SESSION_ADD_NOTE);
  assert.equal(res.confidence, CONFIDENCE.HIGH);
  assert.equal(res.params.note, 'src/app.js:42 Fix TS2322 guard & null-check!');
});

test('intentParser extracts log/add prefixes >= 3 chars and ignores short < 3 char notes', () => {
  const logRes = parseIntent('log verified retry logic in lock-file');
  assert.equal(logRes.intent, INTENTS.SESSION_ADD_NOTE);
  assert.equal(logRes.params.note, 'verified retry logic in lock-file');

  const addRes = parseIntent('add unit test for src/core/export.js');
  assert.equal(addRes.intent, INTENTS.SESSION_ADD_NOTE);
  assert.equal(addRes.params.note, 'unit test for src/core/export.js');

  assert.equal(parseIntent('note hi').intent, INTENTS.UNKNOWN);
});

test('intentParser matches status queries', () => {
  assert.equal(parseIntent('status').intent, INTENTS.SESSION_STATUS);
  assert.equal(parseIntent('current session').intent, INTENTS.SESSION_STATUS);
  assert.equal(parseIntent('am i tracking').intent, INTENTS.SESSION_STATUS);
});

test('intentParser matches Coach why-score-drop question', () => {
  assert.equal(parseIntent('why did my score drop?').intent, INTENTS.COACH_WHY_DROP);
  assert.equal(parseIntent('why did score drop').intent, INTENTS.COACH_WHY_DROP);
});

test('intentParser matches Coach recurring problems and best/worst time', () => {
  assert.equal(parseIntent('top 3 recurring problems?').intent, INTENTS.COACH_RECURRING);
  assert.equal(parseIntent('best and worst time and IDE?').intent, INTENTS.COACH_BEST_WORST_TIME);
});

test('intentParser matches Coach retry files question', () => {
  assert.equal(parseIntent('which files cause the most retries?').intent, INTENTS.COACH_RETRY_FILES);
  assert.equal(parseIntent('retry files').intent, INTENTS.COACH_RETRY_FILES);
});

test('intentParser prioritizes LESSONS_SHOW ahead of COACH_LESSONS_CORRELATION', () => {
  for (const phrase of ['show lessons', 'my lessons', 'what did i learn']) {
    const res = parseIntent(phrase);
    assert.equal(res.intent, INTENTS.LESSONS_SHOW, `Expected LESSONS_SHOW for "${phrase}"`);
    assert.equal(res.confidence, CONFIDENCE.HIGH);
  }
});

test('intentParser still resolves lessons correlation phrases to COACH_LESSONS_CORRELATION', () => {
  assert.equal(
    parseIntent('did LESSONS.md correlate with higher scores?').intent,
    INTENTS.COACH_LESSONS_CORRELATION
  );
  assert.equal(parseIntent('lessons').intent, INTENTS.COACH_LESSONS_CORRELATION);
});

test('intentParser matches dashboard, export, demo, and summary intents', () => {
  assert.equal(parseIntent('show charts').intent, INTENTS.DASHBOARD_OPEN);
  assert.equal(parseIntent('export').intent, INTENTS.EXPORT_RUN);
  assert.equal(parseIntent('load demo').intent, INTENTS.DEMO_LOAD);
  assert.equal(parseIntent('how am I doing?').intent, INTENTS.STATS_SUMMARY);
});

test('intentParser distinguishes help config, help mcp, and general help', () => {
  assert.equal(parseIntent('help config').intent, INTENTS.HELP_CONFIG);
  assert.equal(parseIntent('help mcp').intent, INTENTS.HELP_MCP);
  assert.equal(parseIntent('help').intent, INTENTS.HELP_SHOW);
  assert.equal(parseIntent('?').intent, INTENTS.HELP_SHOW);
});

test('intentParser enforces symbol & single-char rule and strips unknown emoji', () => {
  assert.equal(parseIntent('✓').intent, INTENTS.SESSION_END_WORKED);
  assert.equal(parseIntent('✗').intent, INTENTS.SESSION_END_FAILED);
  assert.equal(parseIntent('~').intent, INTENTS.SESSION_END_PARTLY);
  assert.equal(parseIntent('x').intent, INTENTS.UNKNOWN);
  assert.equal(parseIntent('w').intent, INTENTS.UNKNOWN);
  assert.equal(parseIntent('🚀 start 🔥').intent, INTENTS.SESSION_START);
});

test('intentParser truncates > 500-char inputs and ranks top 3 UNKNOWN suggestions by word overlap', () => {
  const longText = `start ${'a'.repeat(600)}`;
  const longRes = parseIntent(longText);
  assert.equal(longRes.params.truncated, true);
  assert.equal(longRes.raw.length, 500);
  assert.equal(longRes.intent, INTENTS.SESSION_START);

  const exactScore = parseIntent('my score');
  assert.equal(exactScore.intent, INTENTS.STATS_SUMMARY);

  // Verify hyphens stay intact while stray ASCII symbols like backticks/pipes are stripped
  const hyphenated = parseIntent('sub-task `foo`|bar');
  assert.equal(hyphenated.intent, INTENTS.UNKNOWN);
  assert.equal(hyphenated.normalized, 'sub-task foo bar');

  const dropOverlap = parseIntent('my score keeps dropping why');
  assert.equal(dropOverlap.intent, INTENTS.UNKNOWN);
  assert.equal(dropOverlap.suggestions.length, 3);
  assert.equal(dropOverlap.suggestions[0], 'why did score drop');
  for (const s of dropOverlap.suggestions) {
    assert.ok(SUGGESTION_POOL.includes(s));
  }
});

// =========================================================================
// Suite 2: userLevel.js (8 tests)
// =========================================================================

test('userLevel maps 0..9 sessions to CASUAL', () => {
  const l0 = getUserLevel(0);
  const l9 = getUserLevel(9);
  assert.equal(l0.level, LEVELS.CASUAL);
  assert.equal(l0.nextThreshold, 5);
  assert.equal(l0.entriesToNext, 5);
  assert.equal(l9.level, LEVELS.CASUAL);
  assert.equal(l9.nextThreshold, 10);
  assert.equal(l9.entriesToNext, 1);
});

test('userLevel maps 10..24 sessions to REGULAR', () => {
  const l10 = getUserLevel(10);
  const l24 = getUserLevel(24);
  assert.equal(l10.level, LEVELS.REGULAR);
  assert.equal(l24.level, LEVELS.REGULAR);
  assert.ok(l10.unlockedFeatures.includes('weekly_trends'));
});

test('userLevel maps 25+ sessions to POWER and clears nextThreshold at 50+', () => {
  const l25 = getUserLevel(25);
  const l55 = getUserLevel(55);
  assert.equal(l25.level, LEVELS.POWER);
  assert.equal(l25.nextThreshold, 50);
  assert.equal(l55.level, LEVELS.POWER);
  assert.equal(l55.nextThreshold, null);
  assert.equal(l55.entriesToNext, 0);
});

test('userLevel normalizes negative and non-numeric counts safely', () => {
  assert.equal(getUserLevel(-5).count, 0);
  assert.equal(getUserLevel(Number.NaN).level, LEVELS.CASUAL);
});

test('getMilestoneMessage returns unlock messages at 5, 10, 15, 25, and 50', () => {
  assert.ok(getMilestoneMessage(4, 5).includes('Coach'));
  assert.ok(getMilestoneMessage(9, 10).includes('Weekly summary'));
  assert.ok(getMilestoneMessage(14, 15).includes('lesson'));
  assert.ok(getMilestoneMessage(24, 25).includes('help config'));
  assert.ok(getMilestoneMessage(49, 50).includes('help mcp'));
});

test('getMilestoneMessage returns null when no threshold is crossed', () => {
  assert.equal(getMilestoneMessage(0, 4), null);
  assert.equal(getMilestoneMessage(5, 6), null);
  assert.equal(getMilestoneMessage(10, 10), null);
  assert.equal(getMilestoneMessage(20, 10), null);
});

test('getMilestoneMessage returns highest milestone when jumping across multiple boundaries', () => {
  const msg = getMilestoneMessage(0, 30);
  assert.ok(msg.includes('help config'));
});

test('CASUAL_HIDDEN_FEATURES exposes advanced config and MCP items to hide', () => {
  assert.ok(Array.isArray(CASUAL_HIDDEN_FEATURES));
  assert.ok(CASUAL_HIDDEN_FEATURES.includes('help config'));
  assert.ok(CASUAL_HIDDEN_FEATURES.includes('help mcp'));
});

// =========================================================================
// Suite 3: errorMessages.js (7 tests)
// =========================================================================

test('errorMessages exports all 18 expected ERROR_CODES', () => {
  assert.equal(Object.keys(ERROR_CODES).length, 18);
});

test('all 18 error catalog entries have title under 60 chars', () => {
  for (const code of Object.values(ERROR_CODES)) {
    const msg = getErrorMessage(code);
    assert.ok(msg.title.length > 0 && msg.title.length < 60, `${code} title too long: ${msg.title}`);
  }
});

test('all 18 error catalog entries provide at least 2 recovery steps', () => {
  for (const code of Object.values(ERROR_CODES)) {
    const msg = getErrorMessage(code);
    assert.ok(Array.isArray(msg.steps) && msg.steps.length >= 2, `${code} needs >= 2 steps`);
  }
});

test('error catalog entries contain zero file paths or stack traces', () => {
  for (const code of Object.values(ERROR_CODES)) {
    const combined = `${getErrorMessage(code).title} ${getErrorMessage(code).body} ${getErrorMessage(code).steps.join(' ')}`;
    assert.equal(/[\\/]/.test(combined), false, `${code} contains slash/path: ${combined}`);
    assert.equal(/\bat\s+\w+\s*\(/.test(combined), false, `${code} contains stack trace`);
  }
});

test('error catalog entries contain zero banned technical jargon', () => {
  const banned = ['jsonl', 'multiset', 'jaccard', 'telemetry.jsonl', 'lockfile', 'schema_version'];
  for (const code of Object.values(ERROR_CODES)) {
    const combined = `${getErrorMessage(code).title} ${getErrorMessage(code).body} ${getErrorMessage(code).steps.join(' ')}`.toLowerCase();
    for (const term of banned) {
      assert.equal(combined.includes(term), false, `${code} leaked jargon: ${term}`);
    }
  }
});

test('all error catalog entries expose valid severity and boolean canRetry', () => {
  const validSeverities = new Set(['error', 'warning', 'info']);
  for (const code of Object.values(ERROR_CODES)) {
    const msg = getErrorMessage(code);
    assert.ok(validSeverities.has(msg.severity), `${code} invalid severity ${msg.severity}`);
    assert.equal(typeof msg.canRetry, 'boolean');
  }
});

test('getErrorMessage falls back safely on unknown, null, and undefined codes', () => {
  for (const unknown of ['NOT_A_REAL_CODE', null, undefined, '']) {
    const res = getErrorMessage(unknown);
    assert.ok(res.title.length > 0 && res.title.length < 60);
    assert.ok(res.steps.length >= 2);
  }
});

// =========================================================================
// Suite 4: compounder.js new helpers (5 tests)
// =========================================================================

test('suggestLessonFromPattern generates vague_prompt rule with action-verb title and length caps', () => {
  const res = suggestLessonFromPattern({
    type: 'vague_prompt',
    count: 4,
    sessionCount: 10,
    vagueThreshold: 30,
    exampleEntryIds: ['seed-01', 'seed-06'],
  });
  assert.ok(/^[A-Z][a-z]+\b/.test(res.title));
  assert.ok(res.title.length <= 60);
  assert.ok(res.body.length <= 200);
  assert.deepEqual(res.exampleEntryIds, ['seed-01', 'seed-06']);
});

test('suggestLessonFromPattern generates retry_chain rule referencing topFile cleanly', () => {
  const res = suggestLessonFromPattern({
    type: 'retry_chain',
    count: 2,
    sessionCount: 15,
    topFile: 'src/core/lock.js',
    exampleEntryIds: ['seed-19'],
  });
  assert.ok(/^[A-Z]/.test(res.title));
  assert.ok(res.title.length <= 60);
  assert.ok(res.body.length <= 200);
  assert.ok(res.body.includes('src/core/lock.js'));
});

test('suggestLessonFromPattern generates error_recurring rule within caps even on long error code', () => {
  const res = suggestLessonFromPattern({
    type: 'error_recurring',
    count: 8,
    sessionCount: 20,
    topErrorCode: 'VERY_LONG_TYPESCRIPT_COMPILER_DIAGNOSTIC_CODE_9999999',
    exampleEntryIds: ['seed-02'],
  });
  assert.ok(/^[A-Z]/.test(res.title));
  assert.ok(res.title.length <= 60);
  assert.ok(res.body.length <= 200);
});

test('suggestLessonFromPattern stays safe when sessionCount is 0 or omitted', () => {
  const zero = suggestLessonFromPattern({ type: 'retry_chain', count: 1, sessionCount: 0 });
  const empty = suggestLessonFromPattern();
  for (const r of [zero, empty]) {
    assert.ok(r.title.length > 0 && r.title.length <= 60);
    assert.ok(r.body.length > 0 && r.body.length <= 200);
    assert.equal(r.body.includes('NaN'), false);
    assert.equal(r.body.includes('Infinity'), false);
  }
});

test('formatLessonForApproval outputs clean plain text with zero Markdown # headers', () => {
  const lesson = suggestLessonFromPattern({
    type: 'vague_prompt',
    count: 3,
    sessionCount: 12,
    exampleEntryIds: ['seed-01'],
  });
  const text = formatLessonForApproval(lesson);
  assert.equal(text.includes('#'), false);
  assert.ok(text.includes(lesson.title));
  assert.ok(text.includes('seed-01'));
});

// =========================================================================
// Suite 5: export.js generateSummaryText (7 tests)
// =========================================================================

test('generateSummaryText includes all 7 required headings on seeded dataset', () => {
  const seed = generateSeedEntries();
  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  const txt = generateSummaryText(seed, analysis);

  for (const heading of [
    'VIBELOG SESSION SUMMARY',
    'THE SHORT VERSION',
    'WHAT YOU FIXED',
    'WHAT HURT YOUR SCORE',
    'YOUR PATTERNS',
    'ONE THING TO TRY',
    'LESSONS.MD STATUS',
  ]) {
    assert.ok(txt.includes(heading), `Missing heading: ${heading}`);
  }
});

test('generateSummaryText avoids Markdown syntax (#, **, *, backticks, tables, em-dash)', () => {
  const seed = generateSeedEntries();
  const txt = generateSummaryText(seed);
  assert.equal(txt.includes('#'), false);
  assert.equal(txt.includes('**'), false);
  assert.equal(txt.includes('*'), false);
  assert.equal(txt.includes('`'), false);
  assert.equal(txt.includes('| --- |'), false);
  assert.equal(txt.includes('\u2014'), false);
});

test('generateSummaryText avoids internal jargon and bogus charts/ subfolder', () => {
  const seed = generateSeedEntries();
  const txt = generateSummaryText(seed);
  const lower = txt.toLowerCase();
  for (const forbidden of ['jaccard', 'multiset', 'pareto', 'jsonl', 'telemetry.jsonl', 'charts/']) {
    assert.equal(lower.includes(forbidden), false, `Found forbidden term: ${forbidden}`);
  }
});

test('generateSummaryText includes exact flat export footer lines', () => {
  const seed = generateSeedEntries();
  const txt = generateSummaryText(seed);
  assert.ok(txt.includes('Full data: telemetry.json'));
  assert.ok(txt.includes('Charts:    this export folder (.svg and .png files)'));
});

test('generateSummaryText handles 0-entry empty logs without NaN or errors', () => {
  const txt = generateSummaryText([]);
  assert.ok(txt.includes('VIBELOG SESSION SUMMARY'));
  assert.ok(txt.includes('Sessions recorded: 0'));
  assert.equal(txt.includes('NaN'), false);
});

test('generateSummaryText strips Markdown characters if present inside noisy category tags', () => {
  const noisy = [
    {
      entry_id: 'noisy-1',
      timestamp: '2026-11-28T12:00:00+05:30',
      prompt: 'Fix *weird* `tag` regression',
      rating: 'failed',
      diagnostics: { errors_fixed: 0, errors_added: 1, error_codes_added: ['**#BAD_TAG`—**'] },
    },
  ];
  const txt = generateSummaryText(noisy);
  assert.equal(txt.includes('#'), false);
  assert.equal(txt.includes('*'), false);
  assert.equal(txt.includes('`'), false);
  assert.equal(txt.includes('\u2014'), false);
});

test('exportReportBundle writes summary.txt alongside bundle files', async () => {
  const ws = await createTempWorkspace();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 0);
  try {
    const seed = generateSeedEntries();
    const bundle = await exportReportBundle(ws, seed, DEFAULT_CONFIG, {
      clock,
      referenceDateKey: '2026-11-28',
    });
    assert.ok(bundle.writtenFiles.includes('summary.txt'));
    const written = await fs.readFile(path.join(bundle.bundleDir, 'summary.txt'), 'utf8');
    assert.ok(written.includes('VIBELOG SESSION SUMMARY'));
    assert.ok(written.includes('Full data: telemetry.json'));
  } finally {
    await removeTempDir(ws);
  }
});

// =========================================================================
// Suite 6: telemetry.js appendNoteUpdate + config.js ux keys (4 tests)
// =========================================================================

test('appendNoteUpdate enforces fail-closed redaction before touching disk', async () => {
  const ws = await createTempWorkspace();
  const goodRedactor = createRedactor();
  const slowRedactor = createRedactor({ customPatterns: ['^(a+)+$'], workerTimeoutMs: 50 });
  const clock = createFixedClock('2026-11-29T10:00:00+05:30', 1000);

  try {
    await appendEntry(
      ws,
      {
        entry_id: 'note-sess-1',
        event_type: 'session_start',
        prompt: 'Investigate auth bug cleanly',
      },
      { redactor: goodRedactor, clock }
    );

    const delta = await appendNoteUpdate(
      ws,
      'note-sess-1',
      'Tested key sk-proj-1234567890abcdef123456 safely',
      { redactor: goodRedactor, clock }
    );
    assert.equal(delta.note_text.includes('sk-proj-'), false);
    assert.ok(delta.note_text.includes('[REDACTED:API_KEY]'));

    await assert.rejects(
      () => appendNoteUpdate(ws, 'note-sess-1', `${'a'.repeat(32)}!`, { redactor: slowRedactor, clock }),
      (err) => err.code === 'VIBELOG_REDACTION_FAILED'
    );

    const replayed = await readEntries(ws);
    assert.equal(replayed[0].notes.length, 1);
  } finally {
    await goodRedactor.dispose();
    await slowRedactor.dispose();
    await removeTempDir(ws);
  }
});

test('appendNoteUpdate replays cleanly across session_start -> note -> session_end -> note and mirrors to log.txt', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-29T11:00:00+05:30', 60_000);

  try {
    await appendEntry(
      ws,
      {
        entry_id: 'note-sess-2',
        event_type: 'session_start',
        ide: 'antigravity',
        prompt: 'Refactor src/app.js:42 locking flow',
      },
      { redactor, clock }
    );
    await appendNoteUpdate(ws, 'note-sess-2', 'First check at src/app.js:42', { redactor, clock });
    await appendEntry(
      ws,
      {
        entry_id: 'note-sess-2',
        event_type: 'session_end',
        output: 'Completed refactor',
        rating: 'worked',
        score: 80,
      },
      { redactor, clock }
    );
    await appendNoteUpdate(ws, 'note-sess-2', 'Verified tests after completion', { redactor, clock });

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].prompt, 'Refactor src/app.js:42 locking flow');
    assert.equal(entries[0].output, 'Completed refactor');
    assert.equal(entries[0].rating, 'worked');
    assert.equal(entries[0].score, 80);
    assert.equal(entries[0].notes.length, 2);
    assert.equal(entries[0].notes[0].text, 'First check at src/app.js:42');
    assert.equal(entries[0].notes[1].text, 'Verified tests after completion');

    const logText = await fs.readFile(getTelemetryPaths(ws).logPath, 'utf8');
    assert.equal((logText.match(/\[UPDATE entry_id=note-sess-2 .*? event=note\]/g) || []).length, 2);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('appendNoteUpdate rejects unknown entry_id without corrupting telemetry', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  try {
    await assert.rejects(
      () => appendNoteUpdate(ws, 'missing-id', 'orphan note text', { redactor }),
      /unknown entry_id/
    );
    const entries = await readEntries(ws);
    assert.equal(entries.length, 0);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('config resolves ux defaults and validates ux bounds cleanly', () => {
  assert.deepEqual(DEFAULT_CONFIG.ux, {
    autoDetectCommit: false,
    idlePromptMinutes: 20,
    hudEnabled: true,
  });

  const valid = resolveConfig({
    isTrusted: true,
    userSettings: { ux: { autoDetectCommit: true, idlePromptMinutes: 45, hudEnabled: false } },
  });
  assert.equal(valid.warnings.length, 0);
  assert.deepEqual(valid.config.ux, {
    autoDetectCommit: true,
    idlePromptMinutes: 45,
    hudEnabled: false,
  });

  const invalid = resolveConfig({
    isTrusted: true,
    userSettings: { ux: { autoDetectCommit: 'yes', idlePromptMinutes: 2, hudEnabled: 1 } },
  });
  assert.ok(invalid.warnings.length >= 3);
  assert.deepEqual(invalid.config.ux, DEFAULT_CONFIG.ux);
});
