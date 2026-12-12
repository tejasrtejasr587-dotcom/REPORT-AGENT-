'use strict';

/**
 * Progressive-disclosure experience tiers and milestone celebration helpers.
 * Pure CommonJS with zero `vscode` imports.
 */

const LEVELS = Object.freeze({
  CASUAL: 'casual',
  REGULAR: 'regular',
  POWER: 'power',
});

const UNLOCK_THRESHOLDS = Object.freeze([
  {
    count: 0,
    feature: 'basic_tracking',
    message: 'Session tracking ready! Type "start" to begin and "done it worked" when finished.',
  },
  {
    count: 5,
    feature: 'coach_questions',
    message: 'Milestone (5 sessions): Coach analysis unlocked! Ask "why did my score drop" or "top 3 problems".',
  },
  {
    count: 10,
    feature: 'weekly_trends',
    message: 'Level Up — Regular (10 sessions): Weekly summary and trend comparisons unlocked! Try "how am I doing".',
  },
  {
    count: 15,
    feature: 'lesson_suggestions',
    message: 'Milestone (15 sessions): Smart lesson suggestions unlocked! VibeLog will surface repeating habits to improve.',
  },
  {
    count: 25,
    feature: 'score_tuning',
    message: 'Level Up — Power (25 sessions): Custom score weight tuning unlocked! Type "help config" to inspect options.',
  },
  {
    count: 50,
    feature: 'mcp_logging',
    message: 'Milestone (50 sessions): Automatic AI agent logging via MCP unlocked! Type "help mcp" to set it up.',
  },
]);

const CASUAL_HIDDEN_FEATURES = Object.freeze([
  'help config',
  'help mcp',
  'score weight tuning',
  'mcp agent logging',
  'vibelog.configureMcp',
]);

function normalizeSessionCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

/**
 * Computes the user's progressive experience level, unlocked feature keys,
 * and distance to the next unlock milestone.
 *
 * @param {number} [sessionCount=0]
 * @returns {{
 *   level: string,
 *   count: number,
 *   unlockedFeatures: string[],
 *   nextThreshold: number | null,
 *   entriesToNext: number,
 * }}
 */
function getUserLevel(sessionCount = 0) {
  const count = normalizeSessionCount(sessionCount);
  let level = LEVELS.CASUAL;
  if (count >= 25) {
    level = LEVELS.POWER;
  } else if (count >= 10) {
    level = LEVELS.REGULAR;
  }

  const unlockedFeatures = UNLOCK_THRESHOLDS
    .filter((t) => count >= t.count)
    .map((t) => t.feature);

  const next = UNLOCK_THRESHOLDS.find((t) => t.count > count) || null;

  return {
    level,
    count,
    unlockedFeatures,
    nextThreshold: next ? next.count : null,
    entriesToNext: next ? next.count - count : 0,
  };
}

/**
 * Returns an unlock celebration message when advancing from `previousCount` to
 * `currentCount` crosses a threshold (`5`, `10`, `15`, `25`, `50`), else `null`.
 *
 * @param {number} previousCount
 * @param {number} currentCount
 * @returns {string | null}
 */
function getMilestoneMessage(previousCount, currentCount) {
  const prev = normalizeSessionCount(previousCount);
  const curr = normalizeSessionCount(currentCount);
  if (curr <= prev) {
    return null;
  }

  let crossed = null;
  for (const item of UNLOCK_THRESHOLDS) {
    if (item.count > 0 && prev < item.count && curr >= item.count) {
      crossed = item;
    }
  }
  return crossed ? crossed.message : null;
}

module.exports = {
  CASUAL_HIDDEN_FEATURES,
  LEVELS,
  UNLOCK_THRESHOLDS,
  getMilestoneMessage,
  getUserLevel,
};
