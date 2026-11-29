'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeEntries } = require('../src/core/analyzer');
const { SUPPORTED_QUESTIONS, askCoach, resolveAttributedFile } = require('../src/core/coach');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { generateSeedEntries } = require('../src/core/seed');

/**
 * Independently recomputes every numeric claim strictly from raw analyzed
 * entries filtered by `claim.cited_entry_ids` (and asserts equality within 1e-9).
 */
function assertClaimMatchesIndependentRecomputation(claim, analyzedEntries, config = DEFAULT_CONFIG) {
  assert.ok(Array.isArray(claim.cited_entry_ids), `Claim ${claim.id} missing cited_entry_ids`);
  assert.ok(claim.cited_entry_ids.length > 0, `Claim ${claim.id} has empty cited_entry_ids`);

  const entryById = new Map(analyzedEntries.map((e) => [e.entry_id, e]));
  const cited = claim.cited_entry_ids.map((id) => {
    const found = entryById.get(id);
    assert.ok(found, `Cited entry_id ${id} not found in replayed entries`);
    return found;
  });

  if (claim.metric === 'mean_score') {
    const scores = cited.map((e) => {
      assert.equal(typeof e.score, 'number', `Cited entry ${e.entry_id} missing numeric score`);
      return e.score;
    });
    const recomputed = scores.reduce((a, b) => a + b, 0) / scores.length;
    assert.ok(
      Math.abs(recomputed - claim.value) < 1e-9,
      `Claim ${claim.id}: recomputed ${recomputed} !== ${claim.value}`
    );
    return;
  }

  if (claim.metric === 'delta_mean_score' || claim.metric === 'before_after_delta') {
    assert.ok(claim.groups, `Claim ${claim.id} missing before/after groups`);
    const beforeScores = claim.groups.before_entry_ids.map((id) => entryById.get(id).score);
    const afterScores = claim.groups.after_entry_ids.map((id) => entryById.get(id).score);
    const beforeMean = beforeScores.reduce((a, b) => a + b, 0) / beforeScores.length;
    const afterMean = afterScores.reduce((a, b) => a + b, 0) / afterScores.length;
    const recomputed = afterMean - beforeMean;
    assert.ok(
      Math.abs(recomputed - claim.value) < 1e-9,
      `Claim ${claim.id}: recomputed delta ${recomputed} !== ${claim.value}`
    );
    return;
  }

  if (claim.metric.startsWith('waterfall_delta_')) {
    assert.ok(claim.groups, `Claim ${claim.id} missing before/after groups`);
    const fieldMap = {
      waterfall_delta_base: 'base',
      waterfall_delta_retries: 'retries_delta',
      waterfall_delta_errors_fixed: 'errors_fixed_delta',
      waterfall_delta_errors_added: 'errors_added_delta',
      waterfall_delta_clamp: 'clamp_adjustment',
    };
    const field = fieldMap[claim.metric];
    assert.ok(field, `Unknown waterfall metric ${claim.metric}`);
    const beforeVals = claim.groups.before_entry_ids.map(
      (id) => entryById.get(id).score_breakdown[field]
    );
    const afterVals = claim.groups.after_entry_ids.map(
      (id) => entryById.get(id).score_breakdown[field]
    );
    const recomputed =
      afterVals.reduce((a, b) => a + b, 0) / afterVals.length -
      beforeVals.reduce((a, b) => a + b, 0) / beforeVals.length;
    assert.ok(
      Math.abs(recomputed - claim.value) < 1e-9,
      `Claim ${claim.id}: recomputed waterfall ${recomputed} !== ${claim.value}`
    );
    return;
  }

  if (claim.metric === 'pareto_points_lost') {
    let recomputed = 0;
    for (const e of cited) {
      const pointsLost = Math.max(0, config.scoring.worked - e.score);
      const codes = Array.from(
        new Set((e.diagnostics?.error_codes_added || []).filter((c) => typeof c === 'string' && c.trim()))
      );
      const tags = Array.from(
        new Set((e.tags || []).filter((t) => typeof t === 'string' && t.trim()))
      );
      const cats = codes.length > 0 ? codes : tags.length > 0 ? tags : ['Uncategorized'];
      assert.ok(
        cats.includes(claim.category),
        `Cited entry ${e.entry_id} does not belong to category ${claim.category}`
      );
      recomputed += pointsLost / cats.length;
    }
    assert.ok(
      Math.abs(recomputed - claim.value) < 1e-9,
      `Claim ${claim.id}: recomputed Pareto ${recomputed} !== ${claim.value}`
    );
    return;
  }

  if (claim.metric === 'file_retry_count') {
    for (const e of cited) {
      assert.equal(e.flags.retry, true, `Cited entry ${e.entry_id} is not flagged retry`);
      assert.equal(resolveAttributedFile(e), claim.file);
    }
    assert.equal(cited.length, claim.value);
    return;
  }

  if (claim.metric === 'total_points_lost') {
    const recomputed = cited.reduce(
      (sum, e) => sum + Math.max(0, config.scoring.worked - e.score),
      0
    );
    assert.ok(Math.abs(recomputed - claim.value) < 1e-9);
    return;
  }

  assert.fail(`Unhandled claim metric in test recomputation: ${claim.metric}`);
}

test('coach answers all 5 deterministic questions on seed dataset with exact independent claim recomputation', () => {
  const seed = generateSeedEntries();
  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });

  for (const question of SUPPORTED_QUESTIONS) {
    const res = askCoach(question, seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
    assert.equal(res.status, 'answered', `Expected answered for: ${question}`);
    assert.ok(res.claims.length > 0);
    for (const claim of res.claims) {
      assertClaimMatchesIndependentRecomputation(claim, analysis.entries, DEFAULT_CONFIG);
    }
  }

  // Verify correlational label explicitly included in LESSONS.md response
  const lessonsRes = askCoach('Did LESSONS.md correlate with higher scores?', seed, DEFAULT_CONFIG);
  assert.ok(lessonsRes.answer.toLowerCase().includes('correlational'));
});

test('coach explains genuine score drop with negative waterfall drivers and latest Pareto citations', () => {
  const entries = [];
  for (let i = 0; i < 5; i += 1) {
    entries.push({
      entry_id: `prior-${i}`,
      timestamp: `2026-11-${15 + i}T10:00:00+05:30`,
      ide: 'vscode',
      active_file: 'src/a.js',
      prompt: 'Clean baseline prompt above thirty chars here',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    });
    entries.push({
      entry_id: `latest-${i}`,
      timestamp: `2026-11-${22 + i}T10:00:00+05:30`,
      ide: 'vscode',
      active_file: 'src/a.js',
      prompt: 'Regression task prompt above thirty chars here',
      rating: 'partly',
      diagnostics: { errors_fixed: 0, errors_added: 2, error_codes_added: ['TS2322'] },
    });
  }

  const analysis = analyzeEntries(entries, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  const res = askCoach('Why did my score drop?', entries, DEFAULT_CONFIG, {
    referenceDateKey: '2026-11-28',
  });

  assert.equal(res.status, 'answered');
  assert.ok(res.answer.includes('Score dropped by 36.00 points'));
  assert.ok(res.claims.some((c) => c.id === 'driver_base'));
  assert.ok(res.claims.some((c) => c.id === 'driver_errors_added'));
  assert.ok(res.claims.some((c) => c.id === 'latest_top_problem' && c.category === 'TS2322'));

  for (const claim of res.claims) {
    assertClaimMatchesIndependentRecomputation(claim, analysis.entries, DEFAULT_CONFIG);
  }
});

test('coach returns Insufficient data when sample thresholds are unmet and lists supported questions on unsupported queries', () => {
  const tiny = [
    {
      entry_id: 'only-1',
      timestamp: '2026-11-28T10:00:00+05:30',
      prompt: 'Single prompt over thirty characters long',
      rating: 'worked',
      diagnostics: { errors_fixed: 0, errors_added: 0, error_codes_added: [] },
    },
  ];

  for (const q of [
    'Why did my score drop?',
    'Best and worst time and IDE?',
    'Did LESSONS.md correlate with higher scores?',
    'Which files cause the most retries?',
  ]) {
    const res = askCoach(q, tiny, DEFAULT_CONFIG);
    assert.equal(res.status, 'insufficient_data');
    assert.ok(res.answer.startsWith('Insufficient data:'));
    assert.equal(res.claims.length, 0);
  }

  const emptyProblems = askCoach('Top 3 recurring problems?', [], DEFAULT_CONFIG);
  assert.equal(emptyProblems.status, 'insufficient_data');
  assert.equal(emptyProblems.claims.length, 0);

  const unsupported = askCoach('Can you predict next month weather?', tiny, DEFAULT_CONFIG);
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.claims.length, 0);
  assert.deepEqual(unsupported.supportedQuestions, SUPPORTED_QUESTIONS);
});
