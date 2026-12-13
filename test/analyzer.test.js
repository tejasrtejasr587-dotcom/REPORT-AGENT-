'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeEntries,
  classifySessionFailure,
  jaccardSimilarity,
  scoreEntry,
  tokenizeForRetry,
} = require('../src/core/analyzer');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { generateSeedEntries } = require('../src/core/seed');

test('hand-calculated scoring formula and exact clamp_adjustment breakdown', () => {
  // Custom high base so positive clamp (< 0) exercises upper bound 100
  const customScoring = { ...DEFAULT_CONFIG.scoring, worked: 90 };
  const upperClamped = scoreEntry(
    { rating: 'worked', diagnostics: { errors_fixed: 8, errors_added: 0 } },
    customScoring,
    0
  );
  // 90 + min(20, 16) = 106 -> clamped to 100, clamp_adjustment = -6
  assert.equal(upperClamped.score, 100);
  assert.equal(upperClamped.score_breakdown.raw_score, 106);
  assert.equal(upperClamped.score_breakdown.clamp_adjustment, -6);
  assert.equal(
    upperClamped.score_breakdown.base +
      upperClamped.score_breakdown.retries_delta +
      upperClamped.score_breakdown.errors_fixed_delta +
      upperClamped.score_breakdown.errors_added_delta +
      upperClamped.score_breakdown.clamp_adjustment,
    upperClamped.score
  );

  // Lower bound clamp: failed(20) - 2*5(10) + 0 - min(30, 12*3=36 -> 30) = -20 -> clamped to 0 (+20)
  const lowerClamped = scoreEntry(
    { rating: 'failed', diagnostics: { errors_fixed: 0, errors_added: 12 } },
    DEFAULT_CONFIG.scoring,
    2
  );
  assert.equal(lowerClamped.score, 0);
  assert.equal(lowerClamped.score_breakdown.raw_score, -20);
  assert.equal(lowerClamped.score_breakdown.clamp_adjustment, 20);
  assert.equal(
    lowerClamped.score_breakdown.base +
      lowerClamped.score_breakdown.retries_delta +
      lowerClamped.score_breakdown.errors_fixed_delta +
      lowerClamped.score_breakdown.errors_added_delta +
      lowerClamped.score_breakdown.clamp_adjustment,
    0
  );
});

test('retry detection: Jaccard(empty, empty)=0, 2000-char prefix, 30-min window, chain propagation, and vague flag-only', () => {
  assert.equal(jaccardSimilarity(tokenizeForRetry(''), tokenizeForRetry('')), 0);

  const longPrefix = `${'alpha beta gamma delta '.repeat(120)}`.slice(0, 2000);
  const entries = [
    // Empty prompts within 5 min must NOT trigger retry
    {
      entry_id: 'e1',
      timestamp: '2026-11-28T10:00:00+05:30',
      prompt: '',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
    {
      entry_id: 'e2',
      timestamp: '2026-11-28T10:05:00+05:30',
      prompt: '',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
    // Long prompt #1
    {
      entry_id: 'e3',
      timestamp: '2026-11-28T10:20:00+05:30',
      prompt: `${longPrefix} suffix_one`,
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
    // Retry #1 (within 10 min, identical first 2000 chars) -> retries_count=1 -> 50 - 5 = 45
    {
      entry_id: 'e4',
      timestamp: '2026-11-28T10:30:00+05:30',
      prompt: `${longPrefix} completely different text past 2000 chars`,
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
    // Consecutive retry #2 (within 15 min) -> retries_count=2, same chain_id -> 50 - 10 = 40
    {
      entry_id: 'e5',
      timestamp: '2026-11-28T10:45:00+05:30',
      prompt: `${longPrefix} another tail`,
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
    // Same prompt 31 min later -> outside 30-min window -> NOT retry -> score=50
    {
      entry_id: 'e6',
      timestamp: '2026-11-28T11:16:00+05:30',
      prompt: `${longPrefix} after window`,
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
  ];

  const res = analyzeEntries(entries, DEFAULT_CONFIG);
  const byId = Object.fromEntries(res.entries.map((e) => [e.entry_id, e]));

  assert.equal(byId.e1.flags.vague, true);
  assert.equal(byId.e1.score, 80); // Vague flag has ZERO score penalty
  assert.equal(byId.e2.flags.retry, false); // Jaccard(empty, empty) = 0

  assert.equal(byId.e3.flags.retry, false);
  assert.equal(byId.e4.flags.retry, true);
  assert.equal(byId.e4.score, 45);
  assert.equal(byId.e4.retry_chain_id, 'chain_e3');

  assert.equal(byId.e5.flags.retry, true);
  assert.equal(byId.e5.score, 40);
  assert.equal(byId.e5.score_breakdown.retries_count, 2);
  assert.equal(byId.e5.retry_chain_id, 'chain_e3');

  assert.equal(byId.e6.flags.retry, false);
  assert.equal(byId.e6.score, 50);
});

test('rolling 7-day comparison returns "n/a" when prior mean is 0, gates regression alert, and verifies waterfall invariant', () => {
  // Prior window (Nov 15..21): 5 entries all score=0 (failed 20 - 10*3=30 -> clamped 0)
  // Latest window (Nov 22..28): 5 entries all score=80
  const zeroPriorEntries = [];
  for (let i = 0; i < 5; i += 1) {
    zeroPriorEntries.push({
      entry_id: `p-${i}`,
      timestamp: `2026-11-${15 + i}T10:00:00+05:30`,
      prompt: 'Fix complex compiler issue across modules',
      rating: 'failed',
      diagnostics: { errors_fixed: 0, errors_added: 10, error_codes_added: ['E1'] },
    });
  }
  for (let i = 0; i < 5; i += 1) {
    zeroPriorEntries.push({
      entry_id: `l-${i}`,
      timestamp: `2026-11-${22 + i}T10:00:00+05:30`,
      prompt: 'Cleanly implement feature and pass tests',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    });
  }

  const zeroRes = analyzeEntries(zeroPriorEntries, DEFAULT_CONFIG, {
    referenceDateKey: '2026-11-28',
  });
  assert.equal(zeroRes.rolling.priorMean, 0);
  assert.equal(zeroRes.rolling.latestMean, 80);
  assert.equal(zeroRes.rolling.pctChange, 'n/a');
  assert.equal(zeroRes.regressionAlert.triggered, false);

  // Verify exact waterfall invariant with clamping on both windows
  const wf = zeroRes.waterfall;
  const barSum = wf.bars.reduce((acc, b) => acc + b.delta, 0);
  assert.ok(Math.abs(wf.beforeMean + barSum - wf.afterMean) < 1e-9);

  // Regression alert gating: 5 prior @ 80, 5 latest @ 68 (drop = 12 >= 10) -> triggers
  const dropEntries = [];
  for (let i = 0; i < 5; i += 1) {
    dropEntries.push({
      entry_id: `rp-${i}`,
      timestamp: `2026-11-${15 + i}T10:00:00+05:30`,
      prompt: 'Prior steady work prompt over thirty characters',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    });
    dropEntries.push({
      entry_id: `rl-${i}`,
      timestamp: `2026-11-${22 + i}T10:00:00+05:30`,
      prompt: 'Latest regression prompt over thirty characters',
      rating: 'worked', // 80 - 4*3 = 68
      diagnostics: { errors_fixed: 0, errors_added: 4, error_codes_added: ['TS999'] },
    });
  }
  const dropRes = analyzeEntries(dropEntries, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  assert.equal(dropRes.rolling.priorMean, 80);
  assert.equal(dropRes.rolling.latestMean, 68);
  assert.equal(dropRes.rolling.pctChange, -15);
  assert.equal(dropRes.regressionAlert.triggered, true);
});

test('Pareto impact splits points_lost evenly across error_codes_added, tags fallback, else Uncategorized', () => {
  const entries = [
    // score 50 -> points_lost = 30 -> split across ['E1', 'E2'] => 15 each
    {
      entry_id: 'a1',
      timestamp: '2026-11-28T10:00:00+05:30',
      prompt: 'Prompt long enough to not be vague here',
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: ['E1', 'E2'] },
      tags: ['ignored-when-codes-exist'],
    },
    // score 50 -> points_lost = 30 -> no codes -> split across ['ui', 'css'] => 15 each
    {
      entry_id: 'a2',
      timestamp: '2026-11-28T12:00:00+05:30',
      prompt: 'Prompt long enough to not be vague here too',
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
      tags: ['ui', 'css'],
    },
    // score 20 -> points_lost = 60 -> no codes, no tags => 'Uncategorized' = 60
    {
      entry_id: 'a3',
      timestamp: '2026-11-28T14:00:00+05:30',
      prompt: 'Prompt long enough to not be vague here three',
      rating: 'failed',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
      tags: [],
    },
  ];

  const res = analyzeEntries(entries, DEFAULT_CONFIG);
  assert.equal(res.pareto.totalPointsLost, 120);
  assert.equal(res.pareto.items[0].category, 'Uncategorized');
  assert.equal(res.pareto.items[0].impact, 60);
  assert.equal(res.pareto.items[0].cumulativePct, 50);
  assert.deepEqual(
    res.pareto.items.slice(1).map((x) => [x.category, x.impact]),
    [
      ['css', 15],
      ['E1', 15],
      ['E2', 15],
      ['ui', 15],
    ]
  );
});

test('hour-of-day x IDE heatmap uses recorded ISO offset and maps null IDE to Unknown', () => {
  const entries = [
    {
      entry_id: 'tz1',
      timestamp: '2026-11-28T23:45:00-07:00',
      ide: null,
      prompt: 'Prompt long enough for non-vague test case',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
  ];

  const res = analyzeEntries(entries, DEFAULT_CONFIG);
  const unknownRow = res.hourIdeHeatmap.cells[2]; // ['vscode', 'antigravity', 'Unknown']
  assert.equal(unknownRow[23].count, 1);
  assert.equal(unknownRow[23].meanScore, 80);
});

test('seeded 30-entry / 14-day dataset verifies empty-day gaps, LESSONS.md correlation gate, and waterfall sum invariant', () => {
  const seed = generateSeedEntries();
  assert.equal(seed.length, 30);

  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  assert.equal(analysis.summary.totalEntries, 30);
  assert.equal(analysis.summary.scoredEntries, 30);
  assert.equal(analysis.dailySeries.length, 14);

  // Empty gap days Nov 18 (index 3) and Nov 24 (index 9) must stay null
  assert.equal(analysis.dailySeries[3].dateKey, '2026-11-18');
  assert.equal(analysis.dailySeries[3].mean, null);
  assert.equal(analysis.dailySeries[9].dateKey, '2026-11-24');
  assert.equal(analysis.dailySeries[9].mean, null);

  // Correlational Before vs. After LESSONS.md
  assert.equal(analysis.beforeAfterLessons.correlational, true);
  assert.equal(analysis.beforeAfterLessons.eligible, true);
  assert.equal(analysis.beforeAfterLessons.beforeCount, 14);
  assert.equal(analysis.beforeAfterLessons.afterCount, 16);
  assert.ok(analysis.beforeAfterLessons.delta > 0);

  // Waterfall exact invariant within 1e-9
  const wf = analysis.waterfall;
  const sumBars = wf.bars.reduce((acc, b) => acc + b.delta, 0);
  assert.ok(Math.abs(wf.beforeMean + sumBars - wf.afterMean) < 1e-9);

  // Verify independent hand calculation of overall mean across all 30 entries
  const manualOverallMean =
    analysis.entries.reduce((sum, e) => sum + e.score, 0) / analysis.entries.length;
  assert.ok(Math.abs(analysis.summary.overallMeanScore - manualOverallMean) < 1e-9);
});

test('classifySessionFailure maps Git TLS/test/syntax/runtime errors out of Uncategorized in Pareto', () => {
  assert.equal(
    classifySessionFailure({
      output: 'schannel: SEC_E_UNTRUSTED_ROOT while pushing to origin',
    }).code,
    'GIT_TLS_OR_PUSH'
  );
  assert.equal(classifySessionFailure({ summary: 'npm test failed: 2 failed' }).code, 'TEST_FAILURE');
  assert.equal(classifySessionFailure({ output: 'SyntaxError: Unexpected token' }).code, 'BUILD_OR_SYNTAX');
  assert.equal(classifySessionFailure({ output: 'EPERM: operation not permitted' }).code, 'RUNTIME_OR_PERMISSION');

  const analysis = analyzeEntries(
    [
      {
        entry_id: 'f-git',
        timestamp: '2026-12-12T10:00:00+05:30',
        prompt: 'Push changes cleanly to origin main',
        rating: 'failed',
        output: 'fatal: schannel: SEC_E_UNTRUSTED_ROOT',
        diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
        tags: [],
      },
      {
        entry_id: 'f-plain',
        timestamp: '2026-12-12T11:00:00+05:30',
        prompt: 'Another attempt with generic result',
        rating: 'failed',
        output: '',
        diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
        tags: [],
      },
    ],
    DEFAULT_CONFIG
  );
  const categories = analysis.pareto.items.map((x) => x.category);
  assert.ok(categories.includes('GIT_TLS_OR_PUSH'));
  assert.ok(categories.includes('Uncategorized'));
});
