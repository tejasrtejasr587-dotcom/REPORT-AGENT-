'use strict';

const { analyzeEntries, classifySessionFailure } = require('./analyzer');
const { DEFAULT_CONFIG } = require('./config');
const { parseIsoWithOffset } = require('./time');

const SUPPORTED_QUESTIONS = Object.freeze([
  'Why did my score drop?',
  'Top 3 recurring problems?',
  'Best and worst time and IDE?',
  'Did LESSONS.md correlate with higher scores?',
  'Which files cause the most retries?',
]);

function classifyQuestion(question) {
  if (typeof question !== 'string') {
    return null;
  }
  const q = question.trim().toLowerCase();
  if (!q) {
    return null;
  }
  if (
    q.includes('drop') ||
    q.includes('decline') ||
    q.includes('regression') ||
    q.includes('why did my score')
  ) {
    return 'score_drop';
  }
  if (
    q.includes('top 3') ||
    q.includes('recurring') ||
    q.includes('problem') ||
    q.includes('pareto')
  ) {
    return 'top_problems';
  }
  if (
    q.includes('best') ||
    q.includes('worst') ||
    q.includes('time') ||
    q.includes('hour') ||
    q.includes('ide')
  ) {
    return 'best_worst_time_ide';
  }
  if (q.includes('lessons') || q.includes('correlate')) {
    return 'lessons_correlation';
  }
  if (q.includes('file') && (q.includes('retr') || q.includes('cause'))) {
    return 'files_most_retries';
  }
  return null;
}

function insufficientResponse(question, reason) {
  return {
    status: 'insufficient_data',
    question,
    answer: `Insufficient data: ${reason}`,
    claims: [],
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

function answerScoreDrop(question, analysis, config) {
  const minWindow = config.analytics.minWindowEntries;
  const r = analysis.rolling;

  if (r.priorCount < minWindow || r.latestCount < minWindow) {
    return insufficientResponse(
      question,
      `requires at least ${minWindow} scored entries in both prior (${r.priorCount}) and latest (${r.latestCount}) 7-day rolling windows.`
    );
  }

  const combinedIds = [...r.priorEntryIds, ...r.latestEntryIds];
  const claims = [
    {
      id: 'rolling_prior_mean',
      metric: 'mean_score',
      value: r.priorMean,
      unit: 'points',
      summary: `Prior window (${r.priorRange[0]}..${r.priorRange[1]}) mean: ${r.priorMean.toFixed(2)} across ${r.priorCount} entries.`,
      cited_entry_ids: [...r.priorEntryIds],
    },
    {
      id: 'rolling_latest_mean',
      metric: 'mean_score',
      value: r.latestMean,
      unit: 'points',
      summary: `Latest window (${r.latestRange[0]}..${r.latestRange[1]}) mean: ${r.latestMean.toFixed(2)} across ${r.latestCount} entries.`,
      cited_entry_ids: [...r.latestEntryIds],
    },
    {
      id: 'rolling_score_delta',
      metric: 'delta_mean_score',
      value: r.delta,
      unit: 'points',
      summary: `Rolling 7-day score change: ${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)} points.`,
      groups: {
        before_entry_ids: [...r.priorEntryIds],
        after_entry_ids: [...r.latestEntryIds],
      },
      cited_entry_ids: combinedIds,
    },
  ];

  const negativeDrivers = analysis.waterfall.bars.filter((b) => b.delta < -1e-9);
  for (const bar of negativeDrivers) {
    claims.push({
      id: `driver_${bar.key}`,
      metric: `waterfall_delta_${bar.key}`,
      value: bar.delta,
      unit: 'points',
      summary: `Waterfall driver ${bar.label} changed by ${bar.delta.toFixed(2)} points.`,
      groups: {
        before_entry_ids: [...r.priorEntryIds],
        after_entry_ids: [...r.latestEntryIds],
      },
      cited_entry_ids: combinedIds,
    });
  }

  if (r.delta >= 0) {
    return {
      status: 'answered',
      question,
      answer: `No score drop detected: rolling 7-day mean changed from ${r.priorMean.toFixed(2)} to ${r.latestMean.toFixed(2)} (${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)} pts). Cited: ${combinedIds.join(', ')}.`,
      claims,
      supportedQuestions: [...SUPPORTED_QUESTIONS],
    };
  }

  // Cite top Pareto driver inside the latest window using full-timeline scores
  const latestSet = new Set(r.latestEntryIds);
  const latestPareto = new Map();
  for (const e of analysis.entries) {
    if (!latestSet.has(e.entry_id) || e.score === null) continue;
    const pointsLost = Math.max(0, config.scoring.worked - e.score);
    if (pointsLost <= 0) continue;
    const codes = Array.from(
      new Set((e.diagnostics?.error_codes_added || []).filter((c) => typeof c === 'string' && c.trim()))
    );
    const tags = Array.from(
      new Set((e.tags || []).filter((t) => typeof t === 'string' && t.trim()))
    );
    const classifiedFailure =
      codes.length === 0 && tags.length === 0 ? classifySessionFailure(e) : null;
    const cats =
      codes.length > 0
        ? codes
        : tags.length > 0
          ? tags
          : classifiedFailure
            ? [classifiedFailure.code]
            : ['Uncategorized'];
    const share = pointsLost / cats.length;
    for (const cat of cats) {
      if (!latestPareto.has(cat)) {
        latestPareto.set(cat, { category: cat, impact: 0, entryIds: [] });
      }
      const b = latestPareto.get(cat);
      b.impact += share;
      b.entryIds.push(e.entry_id);
    }
  }
  const sortedLatestPareto = Array.from(latestPareto.values()).sort((a, b) => {
    if (Math.abs(b.impact - a.impact) > 1e-9) return b.impact - a.impact;
    return a.category.localeCompare(b.category);
  });
  if (sortedLatestPareto.length > 0) {
    const topLatest = sortedLatestPareto[0];
    claims.push({
      id: 'latest_top_problem',
      metric: 'pareto_points_lost',
      category: topLatest.category,
      value: topLatest.impact,
      unit: 'points',
      summary: `Top latest-window problem category '${topLatest.category}' cost ${topLatest.impact.toFixed(2)} points.`,
      cited_entry_ids: [...topLatest.entryIds],
    });
  }

  const driverNames =
    negativeDrivers.length > 0
      ? negativeDrivers.map((d) => `${d.label} (${d.delta.toFixed(2)})`).join(', ')
      : 'no negative component deltas';

  return {
    status: 'answered',
    question,
    answer: `Score dropped by ${Math.abs(r.delta).toFixed(2)} points (from ${r.priorMean.toFixed(2)} to ${r.latestMean.toFixed(2)}). Main negative drivers: ${driverNames}. Cited: ${combinedIds.join(', ')}.`,
    claims,
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

function answerTopProblems(question, analysis) {
  if (analysis.summary.scoredEntries === 0) {
    return insufficientResponse(question, 'no scored telemetry entries are recorded yet.');
  }

  const top3 = analysis.pareto.items.slice(0, 3);
  if (top3.length === 0) {
    const allScoredIds = analysis.entries
      .filter((e) => e.score !== null)
      .map((e) => e.entry_id);
    return {
      status: 'answered',
      question,
      answer: `No recurring point-loss problems detected: all ${allScoredIds.length} scored entries met or exceeded the worked baseline.`,
      claims: [
        {
          id: 'total_points_lost',
          metric: 'total_points_lost',
          value: 0,
          unit: 'points',
          summary: 'Total points lost across scored entries is 0.',
          cited_entry_ids: allScoredIds,
        },
      ],
      supportedQuestions: [...SUPPORTED_QUESTIONS],
    };
  }

  const claims = top3.map((item, idx) => ({
    id: `pareto_top_${idx + 1}`,
    metric: 'pareto_points_lost',
    category: item.category,
    value: item.impact,
    unit: 'points',
    summary: `#${idx + 1} ${item.category}: ${item.impact.toFixed(2)} points lost (${item.sharePct.toFixed(1)}% share) across ${item.entry_ids.length} entry/entries.`,
    cited_entry_ids: [...item.entry_ids],
  }));

  const summaryText = top3
    .map(
      (item, idx) =>
        `${idx + 1}. ${item.category} (${item.impact.toFixed(2)} pts lost, cited: ${item.entry_ids.join(', ')})`
    )
    .join('; ');

  return {
    status: 'answered',
    question,
    answer: `Top recurring problems by points lost: ${summaryText}.`,
    claims,
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

function answerBestWorstTimeAndIde(question, analysis) {
  const scoredEntries = analysis.entries.filter((e) => e.score !== null);
  if (scoredEntries.length < 2) {
    return insufficientResponse(
      question,
      `requires at least 2 scored entries to compare time/IDE buckets (found ${scoredEntries.length}).`
    );
  }

  // Group strictly over scored entries using recorded ISO offset
  const buckets = new Map();
  for (const e of scoredEntries) {
    const parsed = parseIsoWithOffset(e.timestamp || '');
    if (!parsed) continue;
    const ide = e.ide === 'vscode' || e.ide === 'antigravity' ? e.ide : 'Unknown';
    const hour = parsed.hour;
    const key = `${ide}::${hour}`;
    if (!buckets.has(key)) {
      buckets.set(key, { ide, hour, sum: 0, entryIds: [] });
    }
    const b = buckets.get(key);
    b.sum += e.score;
    b.entryIds.push(e.entry_id);
  }

  const cells = Array.from(buckets.values()).map((b) => ({
    ide: b.ide,
    hour: b.hour,
    meanScore: b.sum / b.entryIds.length,
    count: b.entryIds.length,
    entryIds: b.entryIds,
  }));

  if (cells.length === 0) {
    return insufficientResponse(question, 'no scored entries have valid ISO local timestamps.');
  }

  const sortedBest = [...cells].sort((a, b) => {
    if (Math.abs(b.meanScore - a.meanScore) > 1e-9) return b.meanScore - a.meanScore;
    if (b.count !== a.count) return b.count - a.count;
    if (a.ide !== b.ide) return a.ide.localeCompare(b.ide);
    return a.hour - b.hour;
  });

  const sortedWorst = [...cells].sort((a, b) => {
    if (Math.abs(a.meanScore - b.meanScore) > 1e-9) return a.meanScore - b.meanScore;
    if (b.count !== a.count) return b.count - a.count;
    if (a.ide !== b.ide) return a.ide.localeCompare(b.ide);
    return a.hour - b.hour;
  });

  const best = sortedBest[0];
  const worst = sortedWorst[0];

  const claims = [
    {
      id: 'best_time_ide',
      metric: 'mean_score',
      ide: best.ide,
      hour: best.hour,
      value: best.meanScore,
      unit: 'points',
      summary: `Best bucket: ${best.ide} at ${String(best.hour).padStart(2, '0')}:00 (mean=${best.meanScore.toFixed(2)}, n=${best.count}).`,
      cited_entry_ids: [...best.entryIds],
    },
    {
      id: 'worst_time_ide',
      metric: 'mean_score',
      ide: worst.ide,
      hour: worst.hour,
      value: worst.meanScore,
      unit: 'points',
      summary: `Worst bucket: ${worst.ide} at ${String(worst.hour).padStart(2, '0')}:00 (mean=${worst.meanScore.toFixed(2)}, n=${worst.count}).`,
      cited_entry_ids: [...worst.entryIds],
    },
  ];

  return {
    status: 'answered',
    question,
    answer: `Best time & IDE: ${best.ide} at ${String(best.hour).padStart(2, '0')}:00 (mean ${best.meanScore.toFixed(2)}, cited: ${best.entryIds.join(', ')}). Worst time & IDE: ${worst.ide} at ${String(worst.hour).padStart(2, '0')}:00 (mean ${worst.meanScore.toFixed(2)}, cited: ${worst.entryIds.join(', ')}).`,
    claims,
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

function answerLessonsCorrelation(question, analysis) {
  const ba = analysis.beforeAfterLessons;
  if (!ba.eligible) {
    return insufficientResponse(
      question,
      `requires at least ${ba.minEntriesPerSide} scored entries on both sides of a LESSONS.md change (before=${ba.beforeCount}, after=${ba.afterCount}).`
    );
  }

  const combinedIds = [...ba.beforeEntryIds, ...ba.afterEntryIds];
  const claims = [
    {
      id: 'before_lessons_mean',
      metric: 'mean_score',
      value: ba.beforeMean,
      unit: 'points',
      summary: `Before LESSONS.md mean: ${ba.beforeMean.toFixed(2)} across ${ba.beforeCount} entries.`,
      cited_entry_ids: [...ba.beforeEntryIds],
    },
    {
      id: 'after_lessons_mean',
      metric: 'mean_score',
      value: ba.afterMean,
      unit: 'points',
      summary: `After LESSONS.md mean: ${ba.afterMean.toFixed(2)} across ${ba.afterCount} entries.`,
      cited_entry_ids: [...ba.afterEntryIds],
    },
    {
      id: 'lessons_correlational_delta',
      metric: 'before_after_delta',
      value: ba.delta,
      unit: 'points',
      summary: `Correlational (not causal) change: ${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(2)} points.`,
      groups: {
        before_entry_ids: [...ba.beforeEntryIds],
        after_entry_ids: [...ba.afterEntryIds],
      },
      cited_entry_ids: combinedIds,
    },
  ];

  const direction = ba.delta > 0 ? 'higher' : ba.delta < 0 ? 'lower' : 'unchanged';
  return {
    status: 'answered',
    question,
    answer: `Correlational comparison (not causal): scores after LESSONS.md were ${direction} (${ba.beforeMean.toFixed(2)} before [n=${ba.beforeCount}] vs ${ba.afterMean.toFixed(2)} after [n=${ba.afterCount}], delta ${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(2)} pts). Cited: ${combinedIds.join(', ')}.`,
    claims,
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

function resolveAttributedFile(entry) {
  if (typeof entry.active_file === 'string' && entry.active_file.trim()) {
    return entry.active_file.trim();
  }
  if (Array.isArray(entry.git?.files_touched) && entry.git.files_touched.length > 0) {
    return entry.git.files_touched[0];
  }
  return null;
}

function answerFilesMostRetries(question, analysis) {
  const retryEntries = analysis.entries.filter((e) => e.flags && e.flags.retry === true);
  if (retryEntries.length === 0) {
    return insufficientResponse(question, 'no retry entries have been detected in the log.');
  }

  const byFile = new Map();
  for (const e of retryEntries) {
    const file = resolveAttributedFile(e);
    if (!file) continue;
    if (!byFile.has(file)) {
      byFile.set(file, { file, entryIds: [], chains: new Set() });
    }
    const bucket = byFile.get(file);
    bucket.entryIds.push(e.entry_id);
    if (e.retry_chain_id) {
      bucket.chains.add(e.retry_chain_id);
    }
  }

  const ranked = Array.from(byFile.values()).sort((a, b) => {
    if (b.entryIds.length !== a.entryIds.length) {
      return b.entryIds.length - a.entryIds.length;
    }
    return a.file.localeCompare(b.file);
  });

  if (ranked.length === 0) {
    return insufficientResponse(
      question,
      'retry entries exist, but none have an active_file or touched file path recorded.'
    );
  }

  const top = ranked.slice(0, 5);
  const claims = top.map((item, idx) => ({
    id: `file_retries_${idx + 1}`,
    metric: 'file_retry_count',
    file: item.file,
    value: item.entryIds.length,
    unit: 'retries',
    summary: `${item.file}: ${item.entryIds.length} retry entry/entries across ${item.chains.size || 1} chain(s).`,
    cited_entry_ids: [...item.entryIds],
  }));

  const textList = top
    .map((x) => `${x.file} (${x.entryIds.length} retries, cited: ${x.entryIds.join(', ')})`)
    .join('; ');

  return {
    status: 'answered',
    question,
    answer: `Files causing the most retries: ${textList}.`,
    claims,
    supportedQuestions: [...SUPPORTED_QUESTIONS],
  };
}

/**
 * Deterministic evidence-cited Coach ("Ask Your Logs").
 * Zero LLM calls; every numeric claim cites exact `entry_id`s or returns
 * "Insufficient data" when required thresholds are unmet.
 *
 * @param {string} question
 * @param {Array<Record<string, any>>} entries
 * @param {Record<string, any>} [config]
 * @param {{ referenceDateKey?: string | null, lessonChangeTimestamp?: string | null }} [options]
 */
function askCoach(question, entries = [], config = DEFAULT_CONFIG, options = {}) {
  const intent = classifyQuestion(question);
  if (!intent) {
    return {
      status: 'unsupported',
      question: typeof question === 'string' ? question : '',
      answer: `Unsupported question. Try one of the deterministic questions:\n- ${SUPPORTED_QUESTIONS.join('\n- ')}`,
      claims: [],
      supportedQuestions: [...SUPPORTED_QUESTIONS],
    };
  }

  const analysis = analyzeEntries(entries, config, options);

  switch (intent) {
    case 'score_drop':
      return answerScoreDrop(question, analysis, config);
    case 'top_problems':
      return answerTopProblems(question, analysis);
    case 'best_worst_time_ide':
      return answerBestWorstTimeAndIde(question, analysis);
    case 'lessons_correlation':
      return answerLessonsCorrelation(question, analysis);
    case 'files_most_retries':
      return answerFilesMostRetries(question, analysis);
    default:
      return insufficientResponse(question, 'no matching handler.');
  }
}

module.exports = {
  SUPPORTED_QUESTIONS,
  askCoach,
  classifyQuestion,
  resolveAttributedFile,
};
