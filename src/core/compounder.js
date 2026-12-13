'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('./analyzer');
const { resolveAttributedFile } = require('./coach');
const { DEFAULT_CONFIG } = require('./config');

const MANAGED_START = '<!-- VIBELOG:START -->';
const MANAGED_END = '<!-- VIBELOG:END -->';
const LESSON_VERSION_HEADER_RE = /<!--\s*vibelog-lesson-version:\s*(vibelog-lesson-[a-f0-9]+)\s*-->/i;

/**
 * Reads active `.vibelog/LESSONS.md` and returns its `lesson_version` string
 * (or `null` when `.vibelog/LESSONS.md` is absent).
 *
 * @param {string | null | undefined} workspaceRoot
 * @returns {Promise<string | null>}
 */
async function readActiveLessonVersion(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return null;
  }
  const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');
  let content;
  try {
    content = await fs.readFile(lessonsPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  const match = LESSON_VERSION_HEADER_RE.exec(content);
  if (match) {
    return match[1];
  }
  const digest = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12);
  return `vibelog-lesson-${digest}`;
}

function buildDeterministicRules(analysis, config) {
  const rules = [];
  const entries = analysis.entries;

  const vagueEntries = entries.filter((e) => e.flags && e.flags.vague);
  if (vagueEntries.length > 0) {
    const cited = vagueEntries.slice(0, 6).map((e) => e.entry_id);
    rules.push({
      id: 'rule-prompt-specificity',
      title: 'Provide Specific File Scope and Constraints Before Prompting',
      evidence: `Observed ${vagueEntries.length} vague prompt(s) under ${config.detectors.vaguePromptChars} chars (${cited.join(', ')}).`,
      guidance: `Always include target file path, expected behavior, and verification criteria (minimum ${config.detectors.vaguePromptChars} chars).`,
    });
  }

  const retryEntries = entries.filter((e) => e.flags && e.flags.retry);
  if (retryEntries.length > 0) {
    const fileCounts = new Map();
    for (const e of retryEntries) {
      const f = resolveAttributedFile(e) || 'general';
      if (!fileCounts.has(f)) fileCounts.set(f, []);
      fileCounts.get(f).push(e.entry_id);
    }
    const topFile = Array.from(fileCounts.entries()).sort((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    })[0];
    rules.push({
      id: 'rule-break-retry-loops',
      title: 'Attach Exact Diagnostics Before Repeating Similar Prompts',
      evidence: `Observed ${retryEntries.length} retry prompt(s); highest concentration in ${topFile[0]} (${topFile[1].slice(0, 6).join(', ')}).`,
      guidance:
        'When a prompt fails, paste exact compiler/test diagnostics and constrain scope instead of repeating near-identical prompt wording within 30 minutes.',
    });
  }

  const topPareto = analysis.pareto.items.slice(0, 2);
  if (topPareto.length > 0) {
    const details = topPareto
      .map((item) => `${item.category} (${item.impact.toFixed(1)} pts lost; ${item.entry_ids.slice(0, 4).join(', ')})`)
      .join('; ');
    rules.push({
      id: 'rule-address-top-errors',
      title: 'Pre-Check Recurring Error Categories Before Ending Session',
      evidence: `Top score-loss categories: ${details}.`,
      guidance: `Verify zero newly added ${topPareto.map((p) => p.category).join(' / ')} diagnostics before finalizing edits.`,
    });
  }

  if (rules.length === 0) {
    rules.push({
      id: 'rule-baseline-discipline',
      title: 'Keep Prompts Scoped, Test-Verified, and Secret-Free',
      evidence: `Baseline rule generated across ${analysis.summary.totalEntries} recorded session(s).`,
      guidance:
        'Include target file paths, run tests before concluding, and verify workspace diagnostics remain clean.',
    });
  }

  return rules;
}

function buildLessonsMarkdown(rules, analysis) {
  const canonicalBodyLines = [
    '# VibeLog Prompt & Workflow Lessons',
    '',
    `Grounded in ${analysis.summary.totalEntries} telemetry entries (scored=${analysis.summary.scoredEntries}).`,
    '',
    ...rules.flatMap((r, i) => [
      `## ${i + 1}. ${r.title}`,
      `- **Rule**: ${r.guidance}`,
      `- **Evidence**: ${r.evidence}`,
      '',
    ]),
  ];
  const canonicalBody = canonicalBodyLines.join('\n');
  const shortHash = crypto.createHash('sha256').update(canonicalBody, 'utf8').digest('hex').slice(0, 12);
  const lessonVersion = `vibelog-lesson-${shortHash}`;

  const fullMarkdown = [
    `<!-- vibelog-lesson-version: ${lessonVersion} -->`,
    canonicalBody,
  ].join('\n');

  return {
    lessonVersion,
    markdown: fullMarkdown,
  };
}

function buildManagedAgentsBlock(rules, lessonVersion, eol = '\n') {
  const lines = [
    MANAGED_START,
    `<!-- lesson_version: ${lessonVersion} -->`,
    '## VibeLog Prompting Rules',
    ...rules.map((r, i) => `${i + 1}. **${r.title}**: ${r.guidance} _(Evidence: ${r.evidence})_`),
    MANAGED_END,
  ];
  return lines.join(eol);
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Computes updated `AGENTS.md` content strictly inside
 * `<!-- VIBELOG:START --> ... <!-- VIBELOG:END -->`.
 * Preserves all content and line endings outside markers byte-for-byte.
 * Fails safely if markers are malformed, reversed, unmatched, or duplicated.
 *
 * @param {string | null} existingContent
 * @param {string} managedBlock
 */
function spliceManagedAgentsBlock(existingContent, managedBlock) {
  if (existingContent === null || existingContent === undefined) {
    return `${managedBlock}\n`;
  }
  if (typeof existingContent !== 'string') {
    throw new TypeError('AGENTS.md content must be a string or null');
  }

  const startCount = countOccurrences(existingContent, MANAGED_START);
  const endCount = countOccurrences(existingContent, MANAGED_END);

  if (startCount === 0 && endCount === 0) {
    const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
    const normalizedBlock = managedBlock.replace(/\r?\n/g, eol);
    if (existingContent.length === 0) {
      return `${normalizedBlock}${eol}`;
    }
    const separator = existingContent.endsWith('\n')
      ? existingContent.endsWith('\n\n') || existingContent.endsWith('\r\n\r\n')
        ? ''
        : eol
      : `${eol}${eol}`;
    return `${existingContent}${separator}${normalizedBlock}${eol}`;
  }

  if (startCount !== 1 || endCount !== 1) {
    throw new Error(
      `Malformed AGENTS.md VibeLog markers: expected 1 START and 1 END marker, found START=${startCount}, END=${endCount}. Refusing to modify.`
    );
  }

  const startIdx = existingContent.indexOf(MANAGED_START);
  const endIdx = existingContent.indexOf(MANAGED_END);
  if (endIdx < startIdx) {
    throw new Error(
      'Malformed AGENTS.md VibeLog markers: END marker appears before START marker. Refusing to modify.'
    );
  }

  const before = existingContent.slice(0, startIdx);
  const after = existingContent.slice(endIdx + MANAGED_END.length);
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = managedBlock.replace(/\r?\n/g, eol);

  return `${before}${normalizedBlock}${after}`;
}

function createLineDiff(beforeText, afterText, fileName = 'AGENTS.md') {
  const oldLines = (beforeText || '').split(/\r?\n/);
  const newLines = (afterText || '').split(/\r?\n/);
  if (beforeText === afterText) {
    return `--- ${fileName}\n+++ ${fileName}\n(no changes)\n`;
  }

  // Find common prefix and suffix for clean minimal diff display
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);

  const out = [`--- a/${fileName}`, `+++ b/${fileName}`, `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`];
  for (const line of removed) out.push(`-${line}`);
  for (const line of added) out.push(`+${line}`);
  return `${out.join('\n')}\n`;
}

/**
 * Generates deterministic `.vibelog/LESSONS.md` and `AGENTS.md` managed-block
 * preview + diff without modifying any workspace files yet.
 */
async function previewCompoundChanges(workspaceRoot, entries, config = DEFAULT_CONFIG, options = {}) {
  const analysis = analyzeEntries(entries, config, options);
  const rules = buildDeterministicRules(analysis, config);
  const { lessonVersion, markdown } = buildLessonsMarkdown(rules, analysis);

  const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');
  const agentsPath = path.join(workspaceRoot, 'AGENTS.md');

  let currentLessons = null;
  try {
    currentLessons = await fs.readFile(lessonsPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  let currentAgents = null;
  try {
    currentAgents = await fs.readFile(agentsPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const eol = currentAgents && currentAgents.includes('\r\n') ? '\r\n' : '\n';
  const managedBlock = buildManagedAgentsBlock(rules, lessonVersion, eol);
  const nextAgents = spliceManagedAgentsBlock(currentAgents, managedBlock);

  return {
    lessonVersion,
    rules,
    lessonsPath,
    lessonsContent: markdown,
    lessonsChanged: currentLessons !== markdown,
    agentsPath,
    currentAgentsContent: currentAgents,
    nextAgentsContent: nextAgents,
    agentsChanged: currentAgents !== nextAgents,
    agentsDiff: createLineDiff(currentAgents, nextAgents, 'AGENTS.md'),
  };
}

/**
 * Builds a preview syncing learned AI User Behavior rules ("How to Work With This User")
 * cleanly into the managed `<!-- VIBELOG:START --> ... <!-- VIBELOG:END -->` block of `AGENTS.md`.
 * Does NOT touch disk until `applyCompoundChanges` receives explicit approval + trust.
 */
async function previewBehaviorAgentsSync(
  workspaceRoot,
  behaviorRules = [],
  entries = [],
  config = DEFAULT_CONFIG,
  options = {}
) {
  const analysis = analyzeEntries(entries, config, options);
  const baseRules = buildDeterministicRules(analysis, config);
  const cleanExtra = Array.isArray(behaviorRules)
    ? behaviorRules.filter(
        (r) => r && typeof r.title === 'string' && typeof r.guidance === 'string'
      )
    : [];
  const merged = [...baseRules];
  for (const er of cleanExtra) {
    if (!merged.some((b) => b.id === er.id || b.title === er.title)) {
      merged.push({
        id: er.id || `behavior-${merged.length + 1}`,
        title: er.title,
        evidence: er.evidence || 'Observed user behavior profile',
        guidance: er.guidance,
      });
    }
  }

  const { lessonVersion, markdown } = buildLessonsMarkdown(merged, analysis);
  const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');
  const agentsPath = path.join(workspaceRoot, 'AGENTS.md');

  let currentLessons = null;
  try {
    currentLessons = await fs.readFile(lessonsPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  let currentAgents = null;
  try {
    currentAgents = await fs.readFile(agentsPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const eol = currentAgents && currentAgents.includes('\r\n') ? '\r\n' : '\n';
  const managedBlock = buildManagedAgentsBlock(merged, lessonVersion, eol);
  const nextAgents = spliceManagedAgentsBlock(currentAgents, managedBlock);

  return {
    lessonVersion,
    rules: merged,
    lessonsPath,
    lessonsContent: markdown,
    lessonsChanged: currentLessons !== markdown,
    agentsPath,
    currentAgentsContent: currentAgents,
    nextAgentsContent: nextAgents,
    agentsChanged: currentAgents !== nextAgents,
    agentsDiff: createLineDiff(currentAgents, nextAgents, 'AGENTS.md'),
  };
}

/**
 * Writes `.vibelog/LESSONS.md` and `AGENTS.md` ONLY when `isTrusted === true`
 * and `approved === true`.
 */
async function applyCompoundChanges(workspaceRoot, preview, options = {}) {
  if (options.isTrusted !== true) {
    throw new Error('Cannot write LESSONS.md or AGENTS.md in an untrusted workspace');
  }
  if (options.approved !== true) {
    throw new Error('Explicit user approval is required before modifying AGENTS.md and LESSONS.md');
  }

  await fs.mkdir(path.dirname(preview.lessonsPath), { recursive: true });
  await fs.writeFile(preview.lessonsPath, preview.lessonsContent, 'utf8');
  await fs.writeFile(preview.agentsPath, preview.nextAgentsContent, 'utf8');

  return {
    lessonVersion: preview.lessonVersion,
    lessonsPath: preview.lessonsPath,
    agentsPath: preview.agentsPath,
    written: true,
  };
}

/**
 * Generates a plain-English lesson suggestion from a detected session pattern.
 * Safe when `sessionCount` is 0 or omitted (never divides by zero).
 *
 * @param {{
 *   type?: 'vague_prompt' | 'retry_chain' | 'error_recurring' | string,
 *   count?: number,
 *   sessionCount?: number,
 *   topFile?: string | null,
 *   topErrorCode?: string | null,
 *   vagueThreshold?: number,
 *   exampleEntryIds?: string[],
 * }} [pattern]
 * @returns {{
 *   id: string,
 *   patternType: string,
 *   title: string,
 *   body: string,
 *   count: number,
 *   sessionCount: number,
 *   exampleEntryIds: string[],
 * }}
 */
function suggestLessonFromPattern(pattern = {}) {
  const p = pattern && typeof pattern === 'object' ? pattern : {};
  const patternType = typeof p.type === 'string' && p.type.trim() ? p.type.trim() : 'general';
  const count = typeof p.count === 'number' && Number.isFinite(p.count) ? Math.max(0, Math.round(p.count)) : 0;
  const sessionCount =
    typeof p.sessionCount === 'number' && Number.isFinite(p.sessionCount)
      ? Math.max(0, Math.round(p.sessionCount))
      : 0;
  const exampleEntryIds = Array.isArray(p.exampleEntryIds)
    ? p.exampleEntryIds.filter((id) => typeof id === 'string' && id.trim().length > 0).slice(0, 6)
    : [];

  const shareText = sessionCount > 0 ? ` across ${count} of ${sessionCount} sessions` : count > 0 ? ` (${count} time(s))` : '';
  let title;
  let body;

  if (patternType === 'vague_prompt') {
    const threshold =
      typeof p.vagueThreshold === 'number' && Number.isFinite(p.vagueThreshold)
        ? Math.max(1, Math.round(p.vagueThreshold))
        : 30;
    title = 'Specify target file and test goal in prompts';
    body = `Include file scope and expected behavior (over ${threshold} chars); short prompts appeared${shareText || ' recently'}.`;
  } else if (patternType === 'retry_chain') {
    const cleanFile =
      typeof p.topFile === 'string' && p.topFile.trim()
        ? p.topFile.trim().replace(/\\/g, '/').slice(-48)
        : '';
    title = 'Include exact failing output before retrying';
    body = cleanFile
      ? `Repeated prompts clustered around ${cleanFile}${shareText}. Paste exact error lines before sending a follow-up.`
      : `Similar prompts repeated quickly${shareText}. Add failing error details instead of re-sending the same prompt.`;
  } else if (patternType === 'error_recurring') {
    const code =
      typeof p.topErrorCode === 'string' && p.topErrorCode.trim()
        ? p.topErrorCode.trim().slice(0, 24)
        : '';
    title = code
      ? `Check ${code} diagnostics before finishing`
      : 'Check recurring type and lint errors early';
    if (title.length > 60) {
      title = 'Check recurring diagnostics before finishing';
    }
    body = code
      ? `Error ${code} slowed recent tasks${shareText}. Run checks in your target file before marking work done.`
      : `Recurring errors appeared${shareText}. Fix open editor diagnostics before closing your coding session.`;
  } else {
    title = 'Review session scope and checks before ending';
    body = `Check changed files and editor errors before finishing${shareText || ' a session'}.`;
  }

  // Enforce strict length caps cleanly
  const safeTitle = title.slice(0, 60).trim();
  const safeBody = body.length <= 200 ? body : `${body.slice(0, 197).trimEnd()}...`;

  return {
    id: `lesson-suggestion-${patternType}`,
    patternType,
    title: safeTitle,
    body: safeBody,
    count,
    sessionCount,
    exampleEntryIds,
  };
}

/**
 * Formats a suggested lesson into plain text (zero Markdown `#` headers)
 * for confirmation dialogs and QuickPick previews.
 *
 * @param {{ title?: string, body?: string, patternType?: string, exampleEntryIds?: string[] }} lessonSuggestion
 * @returns {string}
 */
function formatLessonForApproval(lessonSuggestion = {}) {
  const s = lessonSuggestion && typeof lessonSuggestion === 'object' ? lessonSuggestion : {};
  const title = String(s.title || 'Add clear workflow rule').replace(/#/g, '').trim();
  const body = String(s.body || '').replace(/#/g, '').trim();
  const cited =
    Array.isArray(s.exampleEntryIds) && s.exampleEntryIds.length > 0
      ? s.exampleEntryIds.join(', ')
      : 'recent sessions';

  return [
    `Suggested Rule: ${title}`,
    `Why: ${body}`,
    `Based on: ${cited}`,
  ].join('\n');
}

module.exports = {
  LESSON_VERSION_HEADER_RE,
  MANAGED_END,
  MANAGED_START,
  applyCompoundChanges,
  buildDeterministicRules,
  buildLessonsMarkdown,
  buildManagedAgentsBlock,
  createLineDiff,
  formatLessonForApproval,
  previewBehaviorAgentsSync,
  previewCompoundChanges,
  readActiveLessonVersion,
  spliceManagedAgentsBlock,
  suggestLessonFromPattern,
};
