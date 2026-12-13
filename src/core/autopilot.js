'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getGlobalStoreDir } = require('./config');
const { withWriteLock } = require('./lock');
const { createRedactor } = require('./redactor');
const { ALLOWED_THEMES, normalizeThemeId } = require('./themes');
const { createClock } = require('./time');

const VALID_PIPELINE_STAGES = Object.freeze([
  'capture',
  'redact',
  'analyze',
  'coach',
  'compound',
  'export',
]);

const VALID_STAGE_SET = new Set(VALID_PIPELINE_STAGES);
const VALID_TONES = new Set(['concise', 'detailed', 'coaching', 'direct', 'encouraging']);
const VALID_DETAILS = new Set(['compact', 'standard', 'comprehensive', 'brief', 'balanced', 'deep']);
const VALID_FOCUSES = new Set(['balanced', 'errors', 'velocity', 'learning', 'reliability', 'speed', 'quality']);

const DEFAULT_IGNORE_GLOBS = Object.freeze([
  'node_modules/**',
  '.git/**',
  'dist/**',
  'build/**',
  '.vibelog/**',
  'vibelog-data/**',
  '**/*.vsix',
  '**/*.png',
  '**/*.jpg',
  '**/*.jpeg',
  '**/*.gif',
  '**/*.zip',
  '**/*.lock',
  '**/*.exe',
  '**/*.dll',
  '**/*.log',
]);

const DEFAULT_AUTOPILOT_PROFILE = Object.freeze({
  version: 1,
  configured: false,
  updatedAt: null,
  order: Object.freeze(['capture', 'redact', 'analyze', 'coach', 'compound']),
  style: Object.freeze({
    tone: 'concise',
    detail: 'standard',
    theme: 'light-editorial',
    focus: 'balanced',
  }),
  rules: Object.freeze({
    autoStartOnSave: false,
    idleTimeoutMinutes: 15,
    autoEndOnCommit: true,
    autoRateWhenSilent: true,
    ignoreGlobs: DEFAULT_IGNORE_GLOBS,
    autoCompoundIntervalSessions: 5,
    autoCompoundPrompt: true,
  }),
});

function cloneDefaultProfile() {
  return {
    version: 1,
    configured: DEFAULT_AUTOPILOT_PROFILE.configured,
    updatedAt: DEFAULT_AUTOPILOT_PROFILE.updatedAt,
    order: [...DEFAULT_AUTOPILOT_PROFILE.order],
    style: { ...DEFAULT_AUTOPILOT_PROFILE.style },
    rules: {
      ...DEFAULT_AUTOPILOT_PROFILE.rules,
      ignoreGlobs: [...DEFAULT_AUTOPILOT_PROFILE.rules.ignoreGlobs],
    },
  };
}

function clampInt(val, min, max, fallback) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return fallback;
  }
  const rounded = Math.round(val);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * Validates and normalizes an Autopilot profile object (`order`, `style`, `rules`).
 */
function validateAutopilotProfile(rawInput) {
  const warnings = [];
  const profile = cloneDefaultProfile();

  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    warnings.push('Autopilot profile must be an object; using defaults.');
    return { profile, warnings };
  }

  if (typeof rawInput.configured === 'boolean') {
    profile.configured = rawInput.configured;
  } else if (rawInput.configured !== undefined) {
    warnings.push('configured must be boolean; using default false.');
  }

  if (typeof rawInput.updatedAt === 'string' && rawInput.updatedAt.trim()) {
    profile.updatedAt = rawInput.updatedAt.trim();
  }

  // Order / pipeline stages
  if (rawInput.order !== undefined) {
    if (!Array.isArray(rawInput.order)) {
      warnings.push('order must be an array of pipeline stage IDs; keeping default.');
    } else {
      const seen = new Set();
      const cleaned = [];
      for (const item of rawInput.order) {
        if (typeof item === 'string' && VALID_STAGE_SET.has(item)) {
          if (!seen.has(item)) {
            seen.add(item);
            cleaned.push(item);
          }
        } else {
          warnings.push(`Unknown autopilot stage ignored: ${String(item)}`);
        }
      }
      if (cleaned.length === 0) {
        warnings.push('order requires at least one valid pipeline stage; keeping default.');
      } else {
        profile.order = cleaned;
      }
    }
  }

  // Style
  if (rawInput.style && typeof rawInput.style === 'object' && !Array.isArray(rawInput.style)) {
    const s = rawInput.style;
    if (typeof s.tone === 'string' && VALID_TONES.has(s.tone)) {
      profile.style.tone = s.tone;
    } else if (s.tone !== undefined) {
      warnings.push(`Invalid style.tone (${String(s.tone)}); keeping default.`);
    }

    if (typeof s.detail === 'string' && VALID_DETAILS.has(s.detail)) {
      profile.style.detail = s.detail;
    } else if (s.detail !== undefined) {
      warnings.push(`Invalid style.detail (${String(s.detail)}); keeping default.`);
    }

    if (typeof s.focus === 'string' && VALID_FOCUSES.has(s.focus)) {
      profile.style.focus = s.focus;
    } else if (s.focus !== undefined) {
      warnings.push(`Invalid style.focus (${String(s.focus)}); keeping default.`);
    }

    if (typeof s.theme === 'string') {
      const normalized = normalizeThemeId(s.theme);
      if (ALLOWED_THEMES.has(normalized)) {
        profile.style.theme = normalized;
      } else {
        warnings.push(`Invalid style.theme (${s.theme}); keeping default.`);
      }
    }
  }

  // Rules
  if (rawInput.rules && typeof rawInput.rules === 'object' && !Array.isArray(rawInput.rules)) {
    const r = rawInput.rules;
    if (typeof r.autoStartOnSave === 'boolean') profile.rules.autoStartOnSave = r.autoStartOnSave;
    if (typeof r.autoEndOnCommit === 'boolean') profile.rules.autoEndOnCommit = r.autoEndOnCommit;
    if (typeof r.autoRateWhenSilent === 'boolean') {
      profile.rules.autoRateWhenSilent = r.autoRateWhenSilent;
    }
    if (typeof r.autoCompoundPrompt === 'boolean') {
      profile.rules.autoCompoundPrompt = r.autoCompoundPrompt;
    }
    if (r.idleTimeoutMinutes !== undefined) {
      profile.rules.idleTimeoutMinutes = clampInt(
        r.idleTimeoutMinutes,
        1,
        120,
        DEFAULT_AUTOPILOT_PROFILE.rules.idleTimeoutMinutes
      );
    }
    if (r.autoCompoundIntervalSessions !== undefined) {
      profile.rules.autoCompoundIntervalSessions = clampInt(
        r.autoCompoundIntervalSessions,
        1,
        50,
        DEFAULT_AUTOPILOT_PROFILE.rules.autoCompoundIntervalSessions
      );
    }
    if (r.ignoreGlobs !== undefined) {
      if (!Array.isArray(r.ignoreGlobs)) {
        warnings.push('rules.ignoreGlobs must be an array; keeping default.');
      } else {
        const safeGlobs = [];
        for (const item of r.ignoreGlobs.slice(0, 50)) {
          if (typeof item === 'string') {
            const trimmed = item.trim().slice(0, 160);
            if (trimmed.length > 0) {
              safeGlobs.push(trimmed.replace(/\\/g, '/'));
            }
          }
        }
        profile.rules.ignoreGlobs = safeGlobs;
      }
    }
  }

  return { profile, warnings };
}

function resolveProfilePath({ profilePath, homeDir } = {}) {
  if (typeof profilePath === 'string' && profilePath.trim()) {
    return path.resolve(profilePath.trim());
  }
  return path.join(getGlobalStoreDir(homeDir), 'autopilot-profile.json');
}

async function loadAutopilotProfile(options = {}) {
  const targetPath = resolveProfilePath(options);
  let rawText;
  try {
    rawText = await fs.readFile(targetPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        exists: false,
        profilePath: targetPath,
        profile: cloneDefaultProfile(),
        warnings: [],
      };
    }
    throw err;
  }

  try {
    const parsed = JSON.parse(rawText);
    const { profile, warnings } = validateAutopilotProfile(parsed);
    return {
      exists: true,
      profilePath: targetPath,
      profile,
      warnings,
    };
  } catch (err) {
    return {
      exists: true,
      profilePath: targetPath,
      profile: cloneDefaultProfile(),
      warnings: [`Malformed autopilot profile JSON (${err.message}); using defaults.`],
    };
  }
}

async function writeAtomicJson(targetPath, content) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-autopilot-${process.pid}-${crypto.randomUUID()}.json`);
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    await fs.rename(tmpPath, targetPath);
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Validates, fail-closed redacts, and atomically persists `~/.vibelog/autopilot-profile.json`.
 */
async function saveAutopilotProfile(profileInput, options = {}) {
  const {
    profilePath,
    homeDir,
    redactor = null,
    lockOptions = {},
    clock = createClock(),
  } = options;

  if (options.redactor !== undefined && options.redactor !== null && typeof options.redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to saveAutopilotProfile');
  }

  const targetPath = resolveProfilePath({ profilePath, homeDir });
  const { profile, warnings } = validateAutopilotProfile(profileInput);
  if (typeof profileInput?.configured !== 'boolean') {
    profile.configured = true;
  }
  profile.updatedAt = clock.nowIso();

  let ownedRedactor = null;
  const activeRedactor = redactor || (ownedRedactor = createRedactor());

  let serializedClean;
  try {
    const scrubbedGlobs = [];
    for (const g of profile.rules.ignoreGlobs) {
      const res = await activeRedactor.redactText(g);
      scrubbedGlobs.push(res.text);
    }
    profile.rules.ignoreGlobs = scrubbedGlobs;

    const rawJson = `${JSON.stringify(profile, null, 2)}\n`;
    const redactedWhole = await activeRedactor.redactText(rawJson);
    serializedClean = redactedWhole.text;
  } finally {
    if (ownedRedactor) {
      await ownedRedactor.dispose().catch(() => {});
    }
  }

  await withWriteLock(
    `${targetPath}.lock`,
    async () => {
      await writeAtomicJson(targetPath, serializedClean);
    },
    lockOptions
  );

  return {
    saved: true,
    profilePath: targetPath,
    profile: JSON.parse(serializedClean),
    warnings,
  };
}

function globToSafeRegExp(globPattern) {
  const norm = String(globPattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regexStr += '(?:.+/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

function matchesAnyIgnoreGlob(relPath, ignoreGlobs = []) {
  const cleanRel = String(relPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!cleanRel) {
    return null;
  }
  for (const glob of ignoreGlobs) {
    try {
      const re = globToSafeRegExp(glob);
      if (re.test(cleanRel)) {
        return glob;
      }
    } catch {
      // Ignore malformed pattern safely
    }
  }
  return null;
}

/**
 * Evaluates Autopilot rule triggers deterministically for save, idle, or commit events.
 */
function evaluateAutoTriggers({
  profile = cloneDefaultProfile(),
  filePath = '',
  eventKind = 'save',
  idleMinutes = 0,
  sessionsSinceCompound = 0,
} = {}) {
  const valid = validateAutopilotProfile(profile).profile;
  const matchedGlob = matchesAnyIgnoreGlob(filePath, valid.rules.ignoreGlobs);
  const shouldIgnore = Boolean(matchedGlob);

  let shouldAutoStart = false;
  let shouldAutoEnd = false;
  let shouldAutoCompound = false;
  let reason = 'no_trigger';

  if (shouldIgnore) {
    reason = `ignored_by_glob:${matchedGlob}`;
  } else if (eventKind === 'save') {
    shouldAutoStart = Boolean(valid.rules.autoStartOnSave);
    reason = shouldAutoStart ? 'auto_start_on_save' : 'auto_start_disabled';
  } else if (eventKind === 'idle') {
    shouldAutoEnd =
      typeof idleMinutes === 'number' && idleMinutes >= valid.rules.idleTimeoutMinutes;
    reason = shouldAutoEnd ? 'idle_timeout_reached' : 'idle_below_threshold';
  } else if (eventKind === 'commit') {
    shouldAutoEnd = Boolean(valid.rules.autoEndOnCommit);
    reason = shouldAutoEnd ? 'auto_end_on_commit' : 'auto_end_on_commit_disabled';
  }

  if (
    !shouldIgnore &&
    valid.rules.autoCompoundPrompt &&
    typeof sessionsSinceCompound === 'number' &&
    sessionsSinceCompound >= valid.rules.autoCompoundIntervalSessions
  ) {
    shouldAutoCompound = true;
  }

  return {
    shouldIgnore,
    matchedGlob,
    shouldAutoStart,
    shouldAutoEnd,
    shouldAutoCompound,
    reason,
  };
}

/**
 * Infers a deterministic auto rating (`worked` | `partly` | `failed`) when an
 * automated session ends silently without explicit user feedback.
 */
function inferAutoRating(metrics = {}) {
  const errorsAdded =
    typeof metrics.errors_added === 'number' && Number.isFinite(metrics.errors_added)
      ? Math.max(0, metrics.errors_added)
      : 0;
  const errorsFixed =
    typeof metrics.errors_fixed === 'number' && Number.isFinite(metrics.errors_fixed)
      ? Math.max(0, metrics.errors_fixed)
      : 0;
  const filesTouched = Array.isArray(metrics.files_touched)
    ? metrics.files_touched.length
    : typeof metrics.filesTouchedCount === 'number'
      ? Math.max(0, metrics.filesTouchedCount)
      : 0;
  const linesAdded =
    typeof metrics.lines_added === 'number' && Number.isFinite(metrics.lines_added)
      ? Math.max(0, metrics.lines_added)
      : 0;
  const isRetry = Boolean(metrics.retry);
  const explicitScore =
    typeof metrics.score === 'number' && Number.isFinite(metrics.score) ? metrics.score : null;

  if (errorsAdded > 0 && errorsFixed === 0 && (errorsAdded >= 2 || (explicitScore !== null && explicitScore < 40))) {
    return {
      rating: 'failed',
      rating_source: 'auto',
      reason: `Introduced ${errorsAdded} new error(s) with 0 fixed.`,
    };
  }

  if (errorsAdded === 0 && !isRetry && (errorsFixed > 0 || filesTouched > 0 || linesAdded > 0)) {
    return {
      rating: 'worked',
      rating_source: 'auto',
      reason:
        errorsFixed > 0
          ? `Fixed ${errorsFixed} error(s) across ${filesTouched} file(s) cleanly.`
          : `Edited ${filesTouched} file(s) cleanly with 0 new errors.`,
    };
  }

  return {
    rating: 'partly',
    rating_source: 'auto',
    reason: isRetry
      ? 'Repeated similar prompt context; marked partly pending review.'
      : 'Mixed diff/diagnostics signals; marked partly pending review.',
  };
}

/**
 * Executes ONLY the stages enabled in `profile.order` in the exact order chosen
 * by the user, isolating per-stage failures cleanly.
 */
async function executeAutopilotOrder({
  profile = cloneDefaultProfile(),
  handlers = {},
  context = {},
  stopOnError = false,
} = {}) {
  const validated = validateAutopilotProfile(profile).profile;
  const executedOrder = [];
  const results = [];
  let errorsCount = 0;
  let aborted = false;

  for (const stage of validated.order) {
    const handler = typeof handlers[stage] === 'function' ? handlers[stage] : null;
    const startMs = Date.now();
    executedOrder.push(stage);

    if (!handler) {
      results.push({
        stage,
        status: 'skipped',
        durationMs: 0,
        reason: 'no_handler',
        result: null,
      });
      continue;
    }

    try {
      const stageResult = await handler({
        stage,
        profile: validated,
        context,
        previousResults: results,
      });
      results.push({
        stage,
        status: 'completed',
        durationMs: Math.max(0, Date.now() - startMs),
        result: stageResult ?? null,
      });
    } catch (err) {
      errorsCount += 1;
      results.push({
        stage,
        status: 'failed',
        durationMs: Math.max(0, Date.now() - startMs),
        error: err && err.message ? err.message : String(err),
        result: null,
      });
      if (stopOnError) {
        aborted = true;
        break;
      }
    }
  }

  return {
    order: validated.order,
    executedOrder,
    results,
    errorsCount,
    aborted,
  };
}

/**
 * Returns true when an automated session has no real user prompt AND touched zero
 * non-ignored source files with zero line/diagnostic diffs — preventing empty noise logs.
 */
function shouldSkipEmptyAutopilotSession({
  prompt = '',
  filesTouched = [],
  linesAdded = 0,
  linesRemoved = 0,
  errorsFixed = 0,
  errorsAdded = 0,
  ignoreGlobs = DEFAULT_IGNORE_GLOBS,
} = {}) {
  const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : '';
  const hasRealPrompt =
    cleanPrompt.length > 0 && !cleanPrompt.startsWith('Autopilot automated session (');
  const globs = Array.isArray(ignoreGlobs) && ignoreGlobs.length > 0 ? ignoreGlobs : DEFAULT_IGNORE_GLOBS;
  const codeFiles = (Array.isArray(filesTouched) ? filesTouched : []).filter((f) => {
    if (typeof f !== 'string' || !f.trim()) return false;
    return !matchesAnyIgnoreGlob(f, globs);
  });
  const lineDiff = (Number(linesAdded) || 0) + (Number(linesRemoved) || 0);
  const diagDiff = (Number(errorsFixed) || 0) + (Number(errorsAdded) || 0);
  return !hasRealPrompt && codeFiles.length === 0 && lineDiff <= 0 && diagDiff <= 0;
}

module.exports = {
  DEFAULT_AUTOPILOT_PROFILE,
  DEFAULT_IGNORE_GLOBS,
  VALID_PIPELINE_STAGES,
  cloneDefaultProfile,
  evaluateAutoTriggers,
  executeAutopilotOrder,
  globToSafeRegExp,
  inferAutoRating,
  loadAutopilotProfile,
  matchesAnyIgnoreGlob,
  saveAutopilotProfile,
  shouldSkipEmptyAutopilotSession,
  validateAutopilotProfile,
};
