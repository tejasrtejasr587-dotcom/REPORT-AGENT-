'use strict';

const { DEFAULT_CONFIG } = require('./config');
const { applyBuiltInRedaction } = require('./redactor');
const { parseIsoWithOffset } = require('./time');

const DEFAULT_WORKED = 80;

function meanOf(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return null;
  const sum = nums.reduce((acc, n) => acc + n, 0);
  return Number((sum / nums.length).toFixed(1));
}

function getPromptLengthBucket(chars) {
  if (chars < 30) return 'too_short';
  if (chars <= 119) return 'medium';
  if (chars <= 400) return 'sweet_spot';
  return 'very_long';
}

/**
 * Detects recurring prompting and workflow friction habits across telemetry entries,
 * mistask gaps, and Knowledge Graph God Nodes.
 */
function detectPromptAntipatterns({
  entries = [],
  gapReport = null,
  graph = null,
  config = DEFAULT_CONFIG,
} = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const sampleCount = safeEntries.length;
  const vagueThreshold = config?.detectors?.vaguePromptChars ?? 30;
  const workedBase = config?.scoring?.worked ?? DEFAULT_WORKED;

  const vagueEntries = safeEntries.filter(
    (e) => (e.prompt_chars || String(e.prompt || '').length) < vagueThreshold && e.flags?.vague
  );
  const retryEntries = safeEntries.filter((e) => Boolean(e.flags?.retry));
  const godNodePaths = new Set(
    Array.isArray(graph?.godNodes) ? graph.godNodes.map((g) => g.path).filter(Boolean) : []
  );
  const godNodeRiskEntries = safeEntries.filter(
    (e) =>
      godNodePaths.has(e.active_file) &&
      ((e.diagnostics?.errors_added || 0) > 0 || e.rating === 'failed')
  );
  const crossChatGaps = Array.isArray(gapReport?.gaps)
    ? gapReport.gaps.filter((g) => g.rootCauseCategory === 'CONTEXT_DROP_ACROSS_CHATS')
    : [];

  const habits = [];

  if (vagueEntries.length > 0) {
    const avgScore = meanOf(vagueEntries.map((e) => e.score).filter((s) => typeof s === 'number'));
    const ids = vagueEntries.slice(0, 6).map((e) => e.entry_id).filter(Boolean);
    habits.push({
      habitId: 'habit-short-vague-prompts',
      label: `Short prompts under ${vagueThreshold} chars missing file scope`,
      frequency: vagueEntries.length,
      avgScoreImpact: avgScore !== null ? Number((avgScore - workedBase).toFixed(1)) : -15,
      evidenceEntryIds: ids,
      suggestedLesson: {
        id: 'lesson-suggestion-vague_prompt',
        patternType: 'vague_prompt',
        title: 'Include target file, constraint, and check in every prompt',
        body: `Short prompts under ${vagueThreshold} chars averaged ${avgScore ?? 'lower'} score across ${vagueEntries.length} session(s).`,
        count: vagueEntries.length,
        sessionCount: sampleCount,
        exampleEntryIds: ids,
      },
    });
  }

  if (retryEntries.length > 0) {
    const avgScore = meanOf(retryEntries.map((e) => e.score).filter((s) => typeof s === 'number'));
    const ids = retryEntries.slice(0, 6).map((e) => e.entry_id).filter(Boolean);
    habits.push({
      habitId: 'habit-retry-without-diagnostics',
      label: 'Retrying similar prompts within 30m without diagnostic output',
      frequency: retryEntries.length,
      avgScoreImpact: avgScore !== null ? Number((avgScore - workedBase).toFixed(1)) : -20,
      evidenceEntryIds: ids,
      suggestedLesson: {
        id: 'lesson-suggestion-retry_chain',
        patternType: 'retry_chain',
        title: 'Paste exact error code or failing test before retrying',
        body: `Observed ${retryEntries.length} repeat prompt(s) costing ~${Math.abs(avgScore !== null ? avgScore - workedBase : 20).toFixed(0)} pts.`,
        count: retryEntries.length,
        sessionCount: sampleCount,
        exampleEntryIds: ids,
      },
    });
  }

  if (crossChatGaps.length > 0) {
    const ids = crossChatGaps.slice(0, 6).map((g) => g.entryId).filter(Boolean);
    habits.push({
      habitId: 'habit-cross-chat-context-drop',
      label: 'Starting a fresh chat thread without carrying prior file constraints',
      frequency: crossChatGaps.length,
      avgScoreImpact: -25,
      evidenceEntryIds: ids,
      suggestedLesson: {
        id: 'lesson-suggestion-cross_chat_context',
        patternType: 'cross_chat_context',
        title: 'Carry forward module invariants when starting a new chat',
        body: `${crossChatGaps.length} cross-chat regression(s) dropped constraints stated in earlier sessions.`,
        count: crossChatGaps.length,
        sessionCount: sampleCount,
        exampleEntryIds: ids,
      },
    });
  }

  if (godNodeRiskEntries.length > 0) {
    const ids = godNodeRiskEntries.slice(0, 6).map((e) => e.entry_id).filter(Boolean);
    habits.push({
      habitId: 'habit-god-node-edits',
      label: 'Editing high-blast God Node hubs before checking dependents',
      frequency: godNodeRiskEntries.length,
      avgScoreImpact: -18,
      evidenceEntryIds: ids,
      suggestedLesson: {
        id: 'lesson-suggestion-god_node_guard',
        patternType: 'god_node_guard',
        title: 'Check Blast Radius and dependent tests on God Node edits',
        body: `${godNodeRiskEntries.length} session(s) introduced errors in high-connectivity hub files.`,
        count: godNodeRiskEntries.length,
        sessionCount: sampleCount,
        exampleEntryIds: ids,
      },
    });
  }

  habits.sort((a, b) => b.frequency - a.frequency || a.habitId.localeCompare(b.habitId));
  return habits;
}

/**
 * Learns prompt length sweet spots, specificity impact, and peak IDE/hour windows offline.
 */
function learnUserBehaviors({
  entries = [],
  organizedChats = null,
  gapReport = null,
  graph = null,
  config = DEFAULT_CONFIG,
} = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const buckets = {
    too_short: [],
    medium: [],
    sweet_spot: [],
    very_long: [],
  };
  const explicitFileScores = [];
  const noFileScores = [];
  const ideHourMap = new Map();

  for (const e of safeEntries) {
    const chars = e.prompt_chars || (typeof e.prompt === 'string' ? e.prompt.length : 0);
    const hasScore = typeof e.score === 'number' && Number.isFinite(e.score);
    if (hasScore) {
      buckets[getPromptLengthBucket(chars)].push(e.score);
      if (e.active_file || (e.prompt && /\.[a-z]{1,4}\b/i.test(e.prompt))) {
        explicitFileScores.push(e.score);
      } else {
        noFileScores.push(e.score);
      }

      const parsedTime = parseIsoWithOffset(e.timestamp || e.event_timestamp || '');
      const ide = e.ide || 'unknown';
      const hour = parsedTime ? parsedTime.hour : null;
      if (hour !== null) {
        const key = `${ide}::${hour}`;
        if (!ideHourMap.has(key)) ideHourMap.set(key, { ide, hour, scores: [] });
        ideHourMap.get(key).scores.push(e.score);
      }
    }
  }

  const bucketMeans = {
    too_short: meanOf(buckets.too_short),
    medium: meanOf(buckets.medium),
    sweet_spot: meanOf(buckets.sweet_spot),
    very_long: meanOf(buckets.very_long),
  };

  let optimalMinChars = 120;
  let optimalMaxChars = 400;
  let bestMean = bucketMeans.sweet_spot;
  if (bucketMeans.medium !== null && (bestMean === null || bucketMeans.medium > bestMean)) {
    bestMean = bucketMeans.medium;
    optimalMinChars = 30;
    optimalMaxChars = 119;
  } else if (bucketMeans.very_long !== null && (bestMean === null || bucketMeans.very_long > bestMean)) {
    bestMean = bucketMeans.very_long;
    optimalMinChars = 180;
    optimalMaxChars = 600;
  }

  let peakWindow = { bestIde: null, bestHourLocal: null, meanScore: null };
  let bestSlotScore = -1;
  for (const slot of ideHourMap.values()) {
    const avg = meanOf(slot.scores);
    if (avg !== null && avg > bestSlotScore) {
      bestSlotScore = avg;
      peakWindow = {
        bestIde: slot.ide === 'unknown' ? null : slot.ide,
        bestHourLocal: slot.hour,
        meanScore: avg,
      };
    }
  }

  const frictionHabits = detectPromptAntipatterns({
    entries: safeEntries,
    gapReport,
    graph,
    config,
  });

  const avgWithFile = meanOf(explicitFileScores);
  const avgNoFile = meanOf(noFileScores);
  const recommendations = recommendWorkflowHabits({
    promptSweetSpot: {
      optimalMinChars,
      optimalMaxChars,
      avgScoreInSweetSpot: bestMean,
      avgScoreTooShort: bucketMeans.too_short,
    },
    specificityDelta:
      avgWithFile !== null && avgNoFile !== null
        ? Number((avgWithFile - avgNoFile).toFixed(1))
        : null,
    frictionHabits,
    organizedChats,
    peakProductivity: peakWindow,
  });

  const sufficientData = safeEntries.length >= 3;
  const workWithUserRules = buildBehaviorAgentsRules({
    promptSweetSpot: { optimalMinChars, optimalMaxChars, avgScoreInSweetSpot: bestMean },
    frictionHabits,
    recommendations,
    peakProductivity: peakWindow,
  });

  return {
    sampleCount: safeEntries.length,
    sufficientData,
    promptSweetSpot: {
      optimalMinChars,
      optimalMaxChars,
      avgScoreInSweetSpot: bestMean,
      avgScoreTooShort: bucketMeans.too_short,
      bucketMeans,
    },
    specificityImpact: {
      avgWithExplicitFile: avgWithFile,
      avgWithoutExplicitFile: avgNoFile,
    },
    peakProductivity: peakWindow,
    frictionHabits,
    recommendations,
    workWithUserRules,
  };
}

function recommendWorkflowHabits({
  promptSweetSpot,
  specificityDelta,
  frictionHabits = [],
  organizedChats = null,
  peakProductivity = null,
}) {
  const recs = [];
  if (promptSweetSpot?.avgScoreInSweetSpot !== null) {
    recs.push(
      `Aim prompts between ${promptSweetSpot.optimalMinChars}–${promptSweetSpot.optimalMaxChars} chars (historically averaging ${promptSweetSpot.avgScoreInSweetSpot} pts).`
    );
  }
  if (specificityDelta !== null && specificityDelta > 2) {
    recs.push(
      `Naming target files explicitly boosts outcomes by +${specificityDelta} pts on average.`
    );
  }
  for (const h of frictionHabits.slice(0, 3)) {
    recs.push(`${h.suggestedLesson.title} (${h.frequency} observed occurrence(s)).`);
  }
  if (organizedChats && organizedChats.stuckCount > 0) {
    recs.push(
      `${organizedChats.stuckCount} multi-chat thread(s) stalled in retries; review Mistake Lab for Given/Expected/Got pinpoints.`
    );
  }
  if (peakProductivity?.bestHourLocal !== null && peakProductivity?.bestIde) {
    recs.push(
      `Strongest historical flow observed around ${String(peakProductivity.bestHourLocal).padStart(2, '0')}:00 local time in ${peakProductivity.bestIde}.`
    );
  }
  if (recs.length === 0) {
    recs.push('Log 3+ sessions or import past chats to calibrate your prompt sweet spot and coding habit profile.');
  }
  return recs;
}

/**
 * Generates "How to Work With This User" rules shaped cleanly for `compounder.js`
 * managed AGENTS.md block preview & approval.
 */
function buildBehaviorAgentsRules(profile = {}) {
  const rules = [];
  const sweet = profile.promptSweetSpot || { optimalMinChars: 120, optimalMaxChars: 400 };
  rules.push({
    id: 'behavior-target-scope',
    title: 'How to Work With This User: Confirm Target Files & Constraints First',
    evidence: `Best session scores correlate with explicit ${sweet.optimalMinChars}-${sweet.optimalMaxChars} char prompts naming files cleanly.`,
    guidance:
      'Before multi-file edits, state target files, invariants (CommonJS, strict CSP, trust checks), and verify tests on exit.',
  });

  for (const h of (profile.frictionHabits || []).slice(0, 3)) {
    rules.push({
      id: h.habitId,
      title: h.suggestedLesson.title,
      evidence: applyBuiltInRedaction(h.suggestedLesson.body).text,
      guidance: applyBuiltInRedaction(h.label).text,
    });
  }
  return rules;
}

function formatBehaviorProfileMarkdown(profile) {
  if (!profile) {
    return '# AI User Behavior Profile\n\nNo behavior profile computed yet.\n';
  }
  const s = profile.promptSweetSpot || {};
  const lines = [
    '# AI User Behavior Profile',
    '',
    `- **Analyzed Sessions:** ${profile.sampleCount || 0}`,
    `- **Prompt Sweet Spot:** ${s.optimalMinChars || 120}–${s.optimalMaxChars || 400} chars (avg score: ${s.avgScoreInSweetSpot ?? 'n/a'})`,
    profile.peakProductivity?.bestHourLocal !== null
      ? `- **Peak Window:** ${String(profile.peakProductivity.bestHourLocal).padStart(2, '0')}:00 local (${profile.peakProductivity.bestIde || 'IDE'}, avg ${profile.peakProductivity.meanScore})`
      : '- **Peak Window:** Insufficient scored sessions',
    '',
    '## Top Recommendations',
    '',
    ...(profile.recommendations || []).map((r) => `- ${applyBuiltInRedaction(r).text}`),
    '',
  ];

  if (Array.isArray(profile.frictionHabits) && profile.frictionHabits.length > 0) {
    lines.push('## Detected Friction Habits', '');
    for (const h of profile.frictionHabits) {
      lines.push(
        `- **${applyBuiltInRedaction(h.label).text}** (${h.frequency}x, impact ${h.avgScoreImpact} pts)`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  buildBehaviorAgentsRules,
  detectPromptAntipatterns,
  formatBehaviorProfileMarkdown,
  learnUserBehaviors,
  recommendWorkflowHabits,
};
