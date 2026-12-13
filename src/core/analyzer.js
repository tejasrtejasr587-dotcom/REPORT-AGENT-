'use strict';

const { DEFAULT_CONFIG } = require('./config');
const { parseIsoWithOffset } = require('./time');

const HISTOGRAM_LABELS = [
  '<= -5',
  '-4',
  '-3',
  '-2',
  '-1',
  '0',
  '+1',
  '+2',
  '+3',
  '+4',
  '>= +5',
];

const FAILURE_CLASSIFIERS = Object.freeze([
  {
    code: 'GIT_TLS_OR_PUSH',
    label: 'Git TLS / Push / Remote Auth Failure',
    regex:
      /(\bschannel\b|SEC_E_UNTRUSTED_ROOT|git\s+push\s+failed|remote\s+rejected|authentication\s+failed|failed\s+to\s+push\s+some\s+refs|could\s+not\s+read\s+from\s+remote|ssl\s+certificate\s+problem)/i,
  },
  {
    code: 'TEST_FAILURE',
    label: 'Test Suite Failure',
    regex:
      /(pytest[^\n]*failed|npm\s+test[^\n]*fail|\bfail\s+[1-9]\d*\b|AssertionError|\bAssertion\s+failed\b)/i,
  },
  {
    code: 'BUILD_OR_SYNTAX',
    label: 'Build / Syntax / Missing Module Error',
    regex:
      /(\bSyntaxError\b|\bBuild\s+failed\b|\btsc\b[^\n]*error|\bModuleNotFoundError\b|Cannot\s+find\s+module|ERR_MODULE_NOT_FOUND)/i,
  },
  {
    code: 'RUNTIME_OR_PERMISSION',
    label: 'Runtime / File Permission / Lock Error',
    regex:
      /(\bEPERM\b|\bEBUSY\b|\bENOENT\b|\bEACCES\b|\bTypeError\b|\bReferenceError\b|\bRangeError\b)/,
  },
]);

/**
 * Deterministically classifies a low-scoring or failed session from its redacted
 * output, summary, or notes when structured editor diagnostics are absent.
 *
 * @param {Record<string, any>} entry
 * @returns {{ code: string, label: string, matched: string } | null}
 */
function classifySessionFailure(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }
  const notesText = Array.isArray(entry.notes)
    ? entry.notes.map((n) => (typeof n?.text === 'string' ? n.text : '')).join('\n')
    : '';
  const text = [
    typeof entry.output === 'string' ? entry.output : '',
    typeof entry.summary === 'string' ? entry.summary : '',
    notesText,
  ]
    .filter(Boolean)
    .join('\n');
  if (!text.trim()) {
    return null;
  }
  for (const rule of FAILURE_CLASSIFIERS) {
    const match = rule.regex.exec(text);
    if (match) {
      return {
        code: rule.code,
        label: rule.label,
        matched: match[0],
      };
    }
  }
  return null;
}

function tokenizeForRetry(text, prefixChars = 2000) {
  if (typeof text !== 'string' || text.length === 0) {
    return new Set();
  }
  const slice = text.slice(0, prefixChars).toLowerCase();
  const matches = slice.match(/[a-z0-9_]+/g);
  return matches ? new Set(matches) : new Set();
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) {
    return 0;
  }
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of small) {
    if (large.has(tok)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function dateKeyToUtcDays(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function utcDaysToDateKey(days) {
  const dt = new Date(days * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysToDateKey(dateKey, deltaDays) {
  return utcDaysToDateKey(dateKeyToUtcDays(dateKey) + deltaDays);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function meanOf(nums) {
  if (!nums || nums.length === 0) {
    return null;
  }
  let sum = 0;
  for (const n of nums) {
    sum += n;
  }
  return sum / nums.length;
}

/**
 * Scores a single entry given its rating, retry count, and diagnostic counts.
 */
function scoreEntry(entry, scoringConfig, retriesCount = 0) {
  const rating = entry.rating;
  if (rating !== 'worked' && rating !== 'partly' && rating !== 'failed') {
    return { score: null, score_breakdown: null };
  }

  const base = scoringConfig[rating];
  const errorsFixed = Math.max(0, entry.diagnostics?.errors_fixed ?? 0);
  const errorsAdded = Math.max(0, entry.diagnostics?.errors_added ?? 0);

  const retriesDelta = -(scoringConfig.retryPenalty * retriesCount);
  const errorsFixedDelta = Math.min(
    scoringConfig.errorFixedCap,
    scoringConfig.errorFixedBonusPerError * errorsFixed
  );
  const errorsAddedDelta = -Math.min(
    scoringConfig.errorAddedCap,
    scoringConfig.errorAddedPenaltyPerError * errorsAdded
  );

  const rawScore = base + retriesDelta + errorsFixedDelta + errorsAddedDelta;
  const finalScore = clamp(rawScore, 0, 100);
  const clampAdjustment = finalScore - rawScore;

  return {
    score: finalScore,
    score_breakdown: {
      base,
      retries_count: retriesCount,
      retries_delta: retriesDelta,
      errors_fixed_count: errorsFixed,
      errors_fixed_delta: errorsFixedDelta,
      errors_added_count: errorsAdded,
      errors_added_delta: errorsAddedDelta,
      raw_score: rawScore,
      clamp_adjustment: clampAdjustment,
      final_score: finalScore,
    },
  };
}

function meanBreakdown(entries) {
  if (!entries || entries.length === 0) {
    return { base: 0, retries: 0, errors_fixed: 0, errors_added: 0, clamp: 0 };
  }
  let base = 0;
  let retries = 0;
  let errors_fixed = 0;
  let errors_added = 0;
  let clampAdj = 0;

  for (const e of entries) {
    const b = e.score_breakdown;
    base += b.base;
    retries += b.retries_delta;
    errors_fixed += b.errors_fixed_delta;
    errors_added += b.errors_added_delta;
    clampAdj += b.clamp_adjustment;
  }

  const n = entries.length;
  return {
    base: base / n,
    retries: retries / n,
    errors_fixed: errors_fixed / n,
    errors_added: errors_added / n,
    clamp: clampAdj / n,
  };
}

function buildWaterfall(beforeMean, afterMean, barsObj, mode) {
  const steps = [
    { key: 'base', label: 'Base', delta: barsObj.base },
    { key: 'retries', label: 'Retries', delta: barsObj.retries },
    { key: 'errors_fixed', label: 'Errors Fixed', delta: barsObj.errors_fixed },
    { key: 'errors_added', label: 'Errors Added', delta: barsObj.errors_added },
    { key: 'clamp', label: 'Clamp', delta: barsObj.clamp },
  ];
  let running = beforeMean;
  const enrichedSteps = steps.map((s) => {
    const start = running;
    running += s.delta;
    return {
      key: s.key,
      label: s.label,
      delta: s.delta,
      start,
      end: running,
    };
  });
  return {
    mode,
    beforeMean,
    afterMean,
    bars: enrichedSteps,
    netDelta: afterMean - beforeMean,
  };
}

function computeHistogramBinIndex(delta) {
  if (delta <= -5) return 0;
  if (delta >= 5) return 10;
  return delta + 5;
}

/**
 * Runs deterministic analytics across replayed telemetry entries.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {Record<string, any>} [configInput]
 * @param {{ referenceDateKey?: string | null, lessonChangeTimestamp?: string | null }} [options]
 */
function analyzeEntries(entries = [], configInput = DEFAULT_CONFIG, options = {}) {
  const cfg = {
    scoring: { ...DEFAULT_CONFIG.scoring, ...(configInput?.scoring || {}) },
    detectors: { ...DEFAULT_CONFIG.detectors, ...(configInput?.detectors || {}) },
    analytics: { ...DEFAULT_CONFIG.analytics, ...(configInput?.analytics || {}) },
  };

  // Sort chronologically by recorded epochMs, keeping stable original order on ties
  const indexed = entries.map((entry, originalIndex) => {
    const parsed = parseIsoWithOffset(entry.timestamp || entry.event_timestamp || '');
    return {
      entry,
      originalIndex,
      parsed,
      epochMs: parsed ? parsed.epochMs : Number.MAX_SAFE_INTEGER,
    };
  });
  indexed.sort((a, b) => {
    if (a.epochMs !== b.epochMs) return a.epochMs - b.epochMs;
    return a.originalIndex - b.originalIndex;
  });

  const retryWindowMs = cfg.detectors.retryWindowMinutes * 60_000;
  const enrichedEntries = [];

  for (let i = 0; i < indexed.length; i += 1) {
    const { entry, parsed } = indexed[i];
    const promptText = typeof entry.prompt === 'string' ? entry.prompt : '';
    const promptLen =
      typeof entry.prompt === 'string'
        ? entry.prompt.length
        : typeof entry.prompt_chars === 'number'
          ? entry.prompt_chars
          : 0;

    const isVague = promptLen < cfg.detectors.vaguePromptChars;

    let isRetry = false;
    let retriesCount = 0;
    let retryChainId = null;

    if (i > 0) {
      const prev = enrichedEntries[i - 1];
      const prevParsed = prev._parsed;
      if (parsed && prevParsed) {
        const deltaMs = parsed.epochMs - prevParsed.epochMs;
        if (deltaMs >= 0 && deltaMs <= retryWindowMs) {
          const currTokens = tokenizeForRetry(promptText, cfg.detectors.retryPrefixChars);
          const prevTokens = tokenizeForRetry(
            typeof prev.prompt === 'string' ? prev.prompt : '',
            cfg.detectors.retryPrefixChars
          );
          const sim = jaccardSimilarity(currTokens, prevTokens);
          if (sim >= cfg.detectors.retryJaccardThreshold) {
            isRetry = true;
            retriesCount = (prev._retriesCount || 0) + 1;
            retryChainId = prev.retry_chain_id || `chain_${prev.entry_id}`;
          }
        }
      }
    }

    const scored = scoreEntry(entry, cfg.scoring, retriesCount);

    enrichedEntries.push({
      ...entry,
      retry_chain_id: retryChainId,
      flags: {
        vague: isVague,
        retry: isRetry,
      },
      score: scored.score,
      score_breakdown: scored.score_breakdown,
      _parsed: parsed,
      _retriesCount: retriesCount,
    });
  }

  const scoredEntries = enrichedEntries.filter((e) => e.score !== null && e._parsed !== null);

  // Daily series (arithmetic mean per local calendar day; gaps on empty days)
  const dayScoresMap = new Map();
  const lessonMarkersMap = new Map();
  let minDateKey = null;
  let maxDateKey = null;

  for (const e of enrichedEntries) {
    if (!e._parsed) continue;
    const dk = e._parsed.dateKey;
    if (!minDateKey || dk < minDateKey) minDateKey = dk;
    if (!maxDateKey || dk > maxDateKey) maxDateKey = dk;

    if (e.lesson_version && !lessonMarkersMap.has(e.lesson_version)) {
      lessonMarkersMap.set(e.lesson_version, {
        version: e.lesson_version,
        dateKey: dk,
        timestamp: e.timestamp,
      });
    }

    if (e.score !== null) {
      if (!dayScoresMap.has(dk)) {
        dayScoresMap.set(dk, []);
      }
      dayScoresMap.get(dk).push(e);
    }
  }

  const dailySeries = [];
  if (minDateKey && maxDateKey) {
    const startDay = dateKeyToUtcDays(minDateKey);
    const endDay = dateKeyToUtcDays(maxDateKey);
    for (let d = startDay; d <= endDay; d += 1) {
      const dk = utcDaysToDateKey(d);
      const dayItems = dayScoresMap.get(dk) || [];
      if (dayItems.length === 0) {
        dailySeries.push({
          dateKey: dk,
          mean: null,
          ma7: null,
          count: 0,
          entry_ids: [],
        });
      } else {
        const dayMean = meanOf(dayItems.map((x) => x.score));
        const windowStart = d - (cfg.analytics.rollingWindowDays - 1);
        const maItems = [];
        for (let wd = windowStart; wd <= d; wd += 1) {
          const wItems = dayScoresMap.get(utcDaysToDateKey(wd));
          if (wItems) {
            for (const x of wItems) maItems.push(x.score);
          }
        }
        dailySeries.push({
          dateKey: dk,
          mean: dayMean,
          ma7: meanOf(maItems),
          count: dayItems.length,
          entry_ids: dayItems.map((x) => x.entry_id),
        });
      }
    }
  }

  const lessonMarkers = Array.from(lessonMarkersMap.values());

  // Rolling N-day window comparison: [T-(N-1)..T] vs [T-2N+1..T-N]
  const refDateKey = options.referenceDateKey || maxDateKey;
  const N = cfg.analytics.rollingWindowDays;
  let rolling = {
    windowDays: N,
    referenceDateKey: refDateKey || null,
    latestRange: null,
    priorRange: null,
    latestCount: 0,
    priorCount: 0,
    latestMean: null,
    priorMean: null,
    delta: null,
    pctChange: 'n/a',
    latestEntryIds: [],
    priorEntryIds: [],
  };
  let regressionAlert = {
    triggered: false,
    thresholdDrop: cfg.analytics.alertDropThreshold,
    minWindowEntries: cfg.analytics.minWindowEntries,
    drop: null,
    reason: 'Insufficient entries in rolling windows',
  };

  let latestWindowEntries = [];
  let priorWindowEntries = [];

  if (refDateKey) {
    const refDay = dateKeyToUtcDays(refDateKey);
    const latestStartDay = refDay - (N - 1);
    const priorStartDay = refDay - (2 * N - 1);
    const priorEndDay = refDay - N;

    latestWindowEntries = scoredEntries.filter((e) => {
      const ed = dateKeyToUtcDays(e._parsed.dateKey);
      return ed >= latestStartDay && ed <= refDay;
    });
    priorWindowEntries = scoredEntries.filter((e) => {
      const ed = dateKeyToUtcDays(e._parsed.dateKey);
      return ed >= priorStartDay && ed <= priorEndDay;
    });

    const latestMean = meanOf(latestWindowEntries.map((e) => e.score));
    const priorMean = meanOf(priorWindowEntries.map((e) => e.score));
    const delta = latestMean !== null && priorMean !== null ? latestMean - priorMean : null;

    let pctChange = 'n/a';
    if (latestMean !== null && priorMean !== null && priorMean !== 0) {
      pctChange = ((latestMean - priorMean) / priorMean) * 100;
    }

    rolling = {
      windowDays: N,
      referenceDateKey: refDateKey,
      latestRange: [utcDaysToDateKey(latestStartDay), refDateKey],
      priorRange: [utcDaysToDateKey(priorStartDay), utcDaysToDateKey(priorEndDay)],
      latestCount: latestWindowEntries.length,
      priorCount: priorWindowEntries.length,
      latestMean,
      priorMean,
      delta,
      pctChange,
      latestEntryIds: latestWindowEntries.map((e) => e.entry_id),
      priorEntryIds: priorWindowEntries.map((e) => e.entry_id),
    };

    const drop = priorMean !== null && latestMean !== null ? priorMean - latestMean : null;
    const hasMinEntries =
      latestWindowEntries.length >= cfg.analytics.minWindowEntries &&
      priorWindowEntries.length >= cfg.analytics.minWindowEntries;
    const triggered =
      hasMinEntries && drop !== null && drop >= cfg.analytics.alertDropThreshold;

    regressionAlert = {
      triggered,
      thresholdDrop: cfg.analytics.alertDropThreshold,
      minWindowEntries: cfg.analytics.minWindowEntries,
      drop,
      reason: !hasMinEntries
        ? `Requires >= ${cfg.analytics.minWindowEntries} scored entries per window (prior=${priorWindowEntries.length}, latest=${latestWindowEntries.length})`
        : triggered
          ? `Score dropped by ${drop.toFixed(2)} points across 7-day rolling windows`
          : `Score drop (${drop !== null ? drop.toFixed(2) : 'n/a'}) below alert threshold (${cfg.analytics.alertDropThreshold})`,
    };
  }

  // Waterfall (prior window -> latest window when both have scored entries, else 0 -> overall mean)
  let waterfall;
  if (priorWindowEntries.length > 0 && latestWindowEntries.length > 0) {
    const pMean = meanBreakdown(priorWindowEntries);
    const lMean = meanBreakdown(latestWindowEntries);
    waterfall = buildWaterfall(
      rolling.priorMean,
      rolling.latestMean,
      {
        base: lMean.base - pMean.base,
        retries: lMean.retries - pMean.retries,
        errors_fixed: lMean.errors_fixed - pMean.errors_fixed,
        errors_added: lMean.errors_added - pMean.errors_added,
        clamp: lMean.clamp - pMean.clamp,
      },
      'window_comparison'
    );
  } else if (scoredEntries.length > 0) {
    const overallMean = meanOf(scoredEntries.map((e) => e.score));
    const oMean = meanBreakdown(scoredEntries);
    waterfall = buildWaterfall(0, overallMean, oMean, 'overall_breakdown');
  } else {
    waterfall = buildWaterfall(
      0,
      0,
      { base: 0, retries: 0, errors_fixed: 0, errors_added: 0, clamp: 0 },
      'empty'
    );
  }

  const overallMeanScore = meanOf(scoredEntries.map((e) => e.score));
  const overallBreakdown =
    scoredEntries.length > 0
      ? buildWaterfall(0, overallMeanScore, meanBreakdown(scoredEntries), 'overall_breakdown')
      : buildWaterfall(
          0,
          0,
          { base: 0, retries: 0, errors_fixed: 0, errors_added: 0, clamp: 0 },
          'empty'
        );

  // Before vs. After LESSONS.md (correlational only, gated at >= 5 entries/side)
  let beforeLessonEntries = [];
  let afterLessonEntries = [];
  let splitVersion = null;
  let splitTimestamp = options.lessonChangeTimestamp || null;

  if (splitTimestamp) {
    const parsedSplit = parseIsoWithOffset(splitTimestamp);
    const splitEpoch = parsedSplit ? parsedSplit.epochMs : null;
    if (splitEpoch !== null) {
      beforeLessonEntries = scoredEntries.filter((e) => e._parsed.epochMs < splitEpoch);
      afterLessonEntries = scoredEntries.filter((e) => e._parsed.epochMs >= splitEpoch);
    }
  } else if (lessonMarkers.length > 0) {
    const activeMarker = lessonMarkers[lessonMarkers.length - 1];
    splitVersion = activeMarker.version;
    splitTimestamp = activeMarker.timestamp;
    const markerEpoch = parseIsoWithOffset(activeMarker.timestamp).epochMs;
    beforeLessonEntries = scoredEntries.filter(
      (e) => e.lesson_version !== splitVersion && e._parsed.epochMs < markerEpoch
    );
    afterLessonEntries = scoredEntries.filter(
      (e) => e.lesson_version === splitVersion || e._parsed.epochMs >= markerEpoch
    );
  }

  const minSide = cfg.analytics.minLessonsEntriesPerSide;
  const lessonsEligible =
    beforeLessonEntries.length >= minSide && afterLessonEntries.length >= minSide;
  const beforeLessonMean = meanOf(beforeLessonEntries.map((e) => e.score));
  const afterLessonMean = meanOf(afterLessonEntries.map((e) => e.score));

  const beforeAfterLessons = {
    correlational: true,
    label: 'Correlational comparison (not causal)',
    eligible: lessonsEligible,
    minEntriesPerSide: minSide,
    lessonVersion: splitVersion,
    lessonTimestamp: splitTimestamp,
    beforeCount: beforeLessonEntries.length,
    afterCount: afterLessonEntries.length,
    beforeMean: beforeLessonMean,
    afterMean: afterLessonMean,
    delta:
      lessonsEligible && beforeLessonMean !== null && afterLessonMean !== null
        ? afterLessonMean - beforeLessonMean
        : null,
    beforeEntryIds: beforeLessonEntries.map((e) => e.entry_id),
    afterEntryIds: afterLessonEntries.map((e) => e.entry_id),
  };

  // Problem Impact Pareto
  const paretoMap = new Map();
  let totalPointsLost = 0;

  for (const e of scoredEntries) {
    const pointsLost = Math.max(0, cfg.scoring.worked - e.score);
    if (pointsLost <= 0) continue;
    totalPointsLost += pointsLost;

    const distinctCodes = Array.from(
      new Set(
        (e.diagnostics?.error_codes_added || []).filter(
          (c) => typeof c === 'string' && c.trim().length > 0
        )
      )
    );
    const distinctTags = Array.from(
      new Set((e.tags || []).filter((t) => typeof t === 'string' && t.trim().length > 0))
    );
    const classifiedFailure =
      distinctCodes.length === 0 && distinctTags.length === 0 ? classifySessionFailure(e) : null;

    const categories =
      distinctCodes.length > 0
        ? distinctCodes
        : distinctTags.length > 0
          ? distinctTags
          : classifiedFailure
            ? [classifiedFailure.code]
            : ['Uncategorized'];

    const share = pointsLost / categories.length;
    for (const cat of categories) {
      if (!paretoMap.has(cat)) {
        paretoMap.set(cat, { category: cat, impact: 0, entryIds: new Set() });
      }
      const bucket = paretoMap.get(cat);
      bucket.impact += share;
      bucket.entryIds.add(e.entry_id);
    }
  }

  const paretoSorted = Array.from(paretoMap.values()).sort((a, b) => {
    if (Math.abs(b.impact - a.impact) > 1e-9) {
      return b.impact - a.impact;
    }
    return a.category.localeCompare(b.category);
  });

  let cumulativeImpact = 0;
  const paretoItems = paretoSorted.map((item) => {
    cumulativeImpact += item.impact;
    return {
      category: item.category,
      impact: item.impact,
      sharePct: totalPointsLost > 0 ? (item.impact / totalPointsLost) * 100 : 0,
      cumulativePct: totalPointsLost > 0 ? (cumulativeImpact / totalPointsLost) * 100 : 0,
      entry_ids: Array.from(item.entryIds),
    };
  });

  // Error Delta Histogram (centered at 0)
  const histogramBins = HISTOGRAM_LABELS.map((label, idx) => ({
    label,
    binIndex: idx,
    deltaValue: idx - 5,
    count: 0,
    entry_ids: [],
  }));
  for (const e of enrichedEntries) {
    const fixed = Math.max(0, e.diagnostics?.errors_fixed ?? 0);
    const added = Math.max(0, e.diagnostics?.errors_added ?? 0);
    const netDelta = added - fixed;
    const binIdx = computeHistogramBinIndex(netDelta);
    histogramBins[binIdx].count += 1;
    histogramBins[binIdx].entry_ids.push(e.entry_id);
  }

  // Hour-of-Day (0..23) x IDE Heatmap using recorded ISO local offset
  const ideKeys = ['vscode', 'antigravity', 'Unknown'];
  const heatmapMatrix = {};
  for (const ideKey of ideKeys) {
    heatmapMatrix[ideKey] = Array.from({ length: 24 }, (_, hour) => ({
      ide: ideKey,
      hour,
      count: 0,
      scoredCount: 0,
      meanScore: null,
      _scoreSum: 0,
      entry_ids: [],
    }));
  }

  for (const e of enrichedEntries) {
    if (!e._parsed) continue;
    const hour = e._parsed.hour;
    const ideKey = e.ide === 'vscode' || e.ide === 'antigravity' ? e.ide : 'Unknown';
    const cell = heatmapMatrix[ideKey][hour];
    cell.count += 1;
    cell.entry_ids.push(e.entry_id);
    if (e.score !== null) {
      cell.scoredCount += 1;
      cell._scoreSum += e.score;
      cell.meanScore = cell._scoreSum / cell.scoredCount;
    }
  }

  const heatmap = {
    ides: ideKeys,
    hours: Array.from({ length: 24 }, (_, h) => h),
    cells: ideKeys.map((ideKey) =>
      heatmapMatrix[ideKey].map(({ _scoreSum, ...rest }) => rest)
    ),
  };

  // Strip private internal fields before returning enriched entries
  const cleanEntries = enrichedEntries.map(({ _parsed, _retriesCount, ...rest }) => rest);

  return {
    summary: {
      totalEntries: cleanEntries.length,
      scoredEntries: scoredEntries.length,
      overallMeanScore,
      vagueCount: cleanEntries.filter((e) => e.flags.vague).length,
      retryCount: cleanEntries.filter((e) => e.flags.retry).length,
      totalErrorsFixed: cleanEntries.reduce((acc, e) => acc + (e.diagnostics?.errors_fixed ?? 0), 0),
      totalErrorsAdded: cleanEntries.reduce((acc, e) => acc + (e.diagnostics?.errors_added ?? 0), 0),
    },
    entries: cleanEntries,
    dailySeries,
    lessonMarkers,
    rolling,
    regressionAlert,
    waterfall,
    overallBreakdown,
    beforeAfterLessons,
    pareto: {
      totalPointsLost,
      items: paretoItems,
    },
    errorDeltaHistogram: {
      bins: histogramBins,
    },
    hourIdeHeatmap: heatmap,
  };
}

module.exports = {
  FAILURE_CLASSIFIERS,
  HISTOGRAM_LABELS,
  addDaysToDateKey,
  analyzeEntries,
  classifySessionFailure,
  dateKeyToUtcDays,
  jaccardSimilarity,
  scoreEntry,
  tokenizeForRetry,
  utcDaysToDateKey,
};
