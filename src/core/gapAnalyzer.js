'use strict';

const { classifySessionFailure } = require('./analyzer');
const { resolveAttributedFile } = require('./coach');
const { DEFAULT_CONFIG } = require('./config');
const { applyBuiltInRedaction } = require('./redactor');

const CONSTRAINT_KEYWORDS_RE =
  /\b(must|never|only|without|strict|csp|commonjs|trust(?:ed)?|redac(?:t|tion)|atomic|lock|test|error|compat|preserve|keep|exact)\b/i;

function normalizePosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function cleanSnippet(text, maxLen = 220) {
  if (typeof text !== 'string' || !text.trim()) {
    return '';
  }
  const clean = applyBuiltInRedaction(text).text.replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3).trimEnd()}...` : clean;
}

function extractPromptConstraints(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  const clean = applyBuiltInRedaction(text).text;
  const segments = clean.split(/[\r\n.;!?]+/);
  const found = [];
  for (const seg of segments) {
    const t = seg.trim();
    if (t.length >= 6 && CONSTRAINT_KEYWORDS_RE.test(t)) {
      found.push(t.slice(0, 120));
    }
  }
  return Array.from(new Set(found)).slice(0, 5);
}

function collectEntryFileSet(entry) {
  const out = new Set();
  const attr = resolveAttributedFile(entry);
  if (attr) out.add(normalizePosix(attr));
  if (Array.isArray(entry?.git?.files_touched)) {
    for (const f of entry.git.files_touched) {
      if (typeof f === 'string' && f.trim()) out.add(normalizePosix(f.trim()));
    }
  }
  return out;
}

/**
 * Generates a concrete copy-pasteable prompt repair combining target file,
 * intended goal, preserved constraints, and verification criteria.
 */
function buildCorrectedPrompt({
  file = null,
  expected = '',
  constraints = [],
  errorCodes = [],
  droppedConstraints = [],
  failureCode = null,
}) {
  const targetLine = file ? `Target File: ${file}` : 'Target Scope: <specify exact file(s)>';
  const goalLine = expected
    ? `Goal: ${expected}`
    : 'Goal: Describe exact input -> expected output behavior.';
  const allConstraints = Array.from(new Set([...constraints, ...droppedConstraints])).slice(0, 5);
  const constraintsBlock =
    allConstraints.length > 0
      ? `Constraints to Preserve:\n${allConstraints.map((c) => `- ${c}`).join('\n')}`
      : 'Constraints to Preserve:\n- Keep existing tests and interfaces backward compatible.';
  const errLine =
    Array.isArray(errorCodes) && errorCodes.length > 0
      ? `Fix / Avoid Errors: ${errorCodes.join(', ')}`
      : failureCode
        ? `Resolve Failure Type: ${failureCode}`
        : 'Check Before Done: Run targeted tests and verify zero new editor errors.';

  return [targetLine, goalLine, constraintsBlock, errLine].join('\n\n');
}

/**
 * Extracts explicit Given / Expected / Got breakdown and culprit pinpointing for a session entry.
 */
function extractGivenExpectedGot(entry, options = {}) {
  const config = options.config || DEFAULT_CONFIG;
  const droppedFromEarlier = Array.isArray(options.droppedConstraints) ? options.droppedConstraints : [];
  const droppedFromEntryId = options.droppedFromEntryId || null;

  const file = resolveAttributedFile(entry);
  const promptText = typeof entry?.prompt === 'string' ? entry.prompt : '';
  const promptExcerpt = cleanSnippet(promptText, 220);
  const promptConstraints = extractPromptConstraints(promptText);
  const branch = entry?.git?.branch ? `branch ${entry.git.branch}` : 'workspace';
  const preExistingErrors = Array.isArray(entry?.diagnostics?.before)
    ? entry.diagnostics.before.length
    : 0;

  const givenParts = [
    `File: ${file || 'unspecified'} (${branch}, ${preExistingErrors} pre-existing error(s))`,
    promptExcerpt
      ? `Prompt: "${promptExcerpt}"`
      : 'Prompt: (empty or not captured)',
  ];
  if (promptConstraints.length > 0) {
    givenParts.push(`Stated constraints: ${promptConstraints.join('; ')}`);
  }

  // Expected: strict preference order -> explicit user expectation first, else prompt-derived goal (never outcome summary)
  let expected;
  let expectedSource;
  if (typeof entry?.expected_outcome === 'string' && entry.expected_outcome.trim()) {
    expected = cleanSnippet(entry.expected_outcome, 240);
    expectedSource = 'user';
  } else {
    expectedSource = 'inferred';
    if (promptExcerpt) {
      const firstSentence = cleanSnippet(
        promptText.split(/(?<=[.!?])\s+|\r?\n/)[0] || promptExcerpt,
        140
      );
      expected = `Complete prompt request cleanly without introducing errors: "${firstSentence}"`;
    } else if (promptConstraints.length > 0) {
      expected = `Complete task preserving constraints (${promptConstraints.join('; ')}) with zero errors.`;
    } else {
      expected = 'Modify target code cleanly with zero added errors and passing checks.';
    }
  }

  // Got: factual outcome & errors
  const errorsAdded = Math.max(0, Number(entry?.diagnostics?.errors_added) || 0);
  const errorsFixed = Math.max(0, Number(entry?.diagnostics?.errors_fixed) || 0);
  const errorCodes = Array.isArray(entry?.diagnostics?.error_codes_added)
    ? entry.diagnostics.error_codes_added.filter(Boolean)
    : [];
  const addedSources = Object.keys(entry?.diagnostics?.diagnostic_sources_added || {});
  const outputExcerpt = cleanSnippet(entry?.output || '', 160);
  const score = typeof entry?.score === 'number' && Number.isFinite(entry.score) ? entry.score : null;
  const workedBase = config?.scoring?.worked ?? 80;
  const pointsLost = score !== null ? Math.max(0, Number((workedBase - score).toFixed(1))) : 0;

  const gotParts = [
    `Outcome: ${entry?.rating || 'unrated'} (score ${score ?? 'n/a'})`,
    errorsAdded > 0 || errorsFixed > 0
      ? `Diagnostics: +${errorsAdded} added${errorCodes.length > 0 ? ` [${errorCodes.join(', ')}]` : ''}${addedSources.length > 0 ? ` from ${addedSources.join(', ')}` : ''}, -${errorsFixed} fixed`
      : 'Diagnostics: 0 new errors recorded',
  ];
  if (entry?.flags?.retry) {
    gotParts.push('Triggered retry loop on similar prompt');
  }
  if (outputExcerpt) {
    gotParts.push(`Result note: ${outputExcerpt}`);
  }

  // Pinpoint Root Cause deterministically
  let rootCauseCategory = 'GENERAL_FRICTION';
  let rootCause = 'Session ended below target score without isolated failure signal.';
  let fixRecipe = 'Include exact target file, expected result, and run tests before ending.';
  let severity = score !== null && score < 50 ? 'high' : 'medium';

  const vagueLimit = config?.detectors?.vaguePromptChars ?? 30;
  const touchedFiles = Array.isArray(entry?.git?.files_touched) ? entry.git.files_touched : [];
  const promptMentionsDifferentFile =
    promptText &&
    touchedFiles.length > 0 &&
    !touchedFiles.some((f) => promptText.toLowerCase().includes(normalizePosix(f).toLowerCase().split('/').pop()));

  const classifiedFailure = errorCodes.length === 0 ? classifySessionFailure(entry) : null;

  if (droppedFromEarlier.length > 0) {
    rootCauseCategory = 'CONTEXT_DROP_ACROSS_CHATS';
    rootCause = `New thread omitted prior constraint(s) (${droppedFromEarlier.join('; ')}) established in ${droppedFromEntryId || 'an earlier session'} on ${file || 'this module'}.`;
    fixRecipe = 'Carry forward earlier constraints and file rules into the fresh chat prompt.';
    severity = 'high';
  } else if (classifiedFailure) {
    rootCauseCategory = classifiedFailure.code;
    severity = entry?.rating === 'failed' || (score !== null && score < 50) ? 'high' : 'medium';
    if (classifiedFailure.code === 'GIT_TLS_OR_PUSH') {
      rootCause = `Git push / TLS remote sync failed (${classifiedFailure.matched}).`;
      fixRecipe =
        'Check CA root trust (e.g. git config http.sslBackend), remote auth credentials, and retry push cleanly.';
    } else if (classifiedFailure.code === 'TEST_FAILURE') {
      rootCause = `Automated test suite reported failures (${classifiedFailure.matched}).`;
      fixRecipe =
        'Run the isolated failing test suite, inspect assertion mismatches, and fix regressions before finishing.';
    } else if (classifiedFailure.code === 'BUILD_OR_SYNTAX') {
      rootCause = `Build, syntax, or missing module failure detected (${classifiedFailure.matched}).`;
      fixRecipe =
        'Run syntax validation (e.g. node -c), verify CommonJS imports/exports, and re-test.';
    } else {
      rootCause = `Runtime, path, or Windows lock/permission error occurred (${classifiedFailure.matched}).`;
      fixRecipe =
        'Verify file path containment, target existence, and open handles before retrying.';
    }
  } else if (entry?.flags?.retry && errorCodes.length === 0) {
    rootCauseCategory = 'RETRY_LOOP_WITHOUT_DIAGNOSTICS';
    rootCause = 'Repeated similar prompt within 30 minutes without attaching exact compiler/test error output.';
    fixRecipe = 'Paste the exact diagnostic code/stack line and narrow edits to one file per turn.';
    severity = 'high';
  } else if (entry?.flags?.vague || (promptText.trim().length > 0 && promptText.trim().length < vagueLimit && (entry?.rating === 'failed' || errorsAdded > 0))) {
    rootCauseCategory = 'UNDERSPECIFIED_PROMPT';
    rootCause = `Prompt was ${promptText.trim().length} chars (below ${vagueLimit} char clarity threshold), forcing broad guessing.`;
    fixRecipe = 'Specify target file, edge-case constraints, and verification command upfront.';
    severity = errorsAdded > 0 ? 'high' : 'medium';
  } else if (errorsAdded > 0) {
    rootCauseCategory = 'AI_ERROR_REGRESSION';
    rootCause = `Edit introduced ${errorsAdded} error(s)${errorCodes.length > 0 ? ` (${errorCodes.join(', ')})` : ''}${file ? ` in ${file}` : ''}.`;
    fixRecipe = `Inspect diagnostics in ${file || 'changed files'} and fix ${errorCodes[0] || 'type/lint errors'} before moving on.`;
    severity = errorsAdded >= 2 || entry?.rating === 'failed' ? 'high' : 'medium';
  } else if (promptMentionsDifferentFile && (entry?.rating === 'failed' || entry?.rating === 'partly')) {
    rootCauseCategory = 'SCOPE_DRIFT';
    rootCause = `Edits touched ${touchedFiles.join(', ')}, which were not explicitly named in the prompt.`;
    fixRecipe = 'Constrain the prompt explicitly to the target file allowlist before editing.';
    severity = 'medium';
  }

  const correctedPrompt = buildCorrectedPrompt({
    file,
    expected,
    constraints: promptConstraints,
    errorCodes,
    droppedConstraints: droppedFromEarlier,
    failureCode: classifiedFailure?.code || null,
  });

  return {
    gapId: `gap_${entry?.entry_id || 'diag'}`,
    entryId: entry?.entry_id || null,
    file,
    nodeId: file ? `file:${normalizePosix(file)}` : null,
    timestamp: entry?.timestamp || null,
    given: givenParts.join('\n'),
    expected,
    expectedSource,
    got: gotParts.join('\n'),
    rootCauseCategory,
    rootCause,
    fixRecipe,
    correctedPrompt,
    severity,
    pointsLost,
  };
}

function pinpointRootCause(entry, options = {}) {
  return extractGivenExpectedGot(entry, options);
}

/**
 * Analyzes telemetry sessions (plus cross-chat context drops and 0-session live diagnostics)
 * into pinpointed Mistake Lab findings.
 */
function analyzeProjectGaps({ entries = [], projectXray = null, graph = null, config = DEFAULT_CONFIG } = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const gaps = [];

  // Build prior constraints per file across chronological sessions/threads to detect CONTEXT_DROP_ACROSS_CHATS
  const chronological = [...safeEntries].sort((a, b) =>
    String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
  );
  const fileConstraintHistory = new Map();

  for (const entry of chronological) {
    const files = collectEntryFileSet(entry);
    const currentPromptLower = String(entry?.prompt || '').toLowerCase();
    const currentThread = entry?.chat_thread_id || entry?.session_id || entry?.entry_id;

    let droppedConstraints = [];
    let droppedFromEntryId = null;

    const isProblemSession =
      entry?.rating === 'failed' ||
      entry?.rating === 'partly' ||
      (entry?.diagnostics?.errors_added || 0) > 0 ||
      Boolean(entry?.flags?.retry) ||
      (Boolean(entry?.flags?.vague) && (entry?.score ?? 100) < (config?.scoring?.worked ?? 80));

    for (const f of files) {
      const priorList = fileConstraintHistory.get(f) || [];
      for (let i = priorList.length - 1; i >= 0; i -= 1) {
        const prior = priorList[i];
        if (prior.threadKey === currentThread) continue;
        const missed = prior.constraints.filter((c) => {
          const keywords = c.toLowerCase().match(/[a-z0-9_]{4,}/g) || [];
          return keywords.length > 0 && !keywords.some((kw) => currentPromptLower.includes(kw));
        });
        if (missed.length > 0 && isProblemSession) {
          droppedConstraints = missed.slice(0, 3);
          droppedFromEntryId = prior.entryId;
          break;
        }
      }
      if (droppedConstraints.length > 0) break;
    }

    if (isProblemSession) {
      const gap = extractGivenExpectedGot(entry, {
        config,
        droppedConstraints,
        droppedFromEntryId,
      });
      if (graph && gap.nodeId && Array.isArray(graph.nodes)) {
        const graphNode = graph.nodes.find((n) => n.id === gap.nodeId);
        if (graphNode) {
          gap.isGodNode = Boolean(graphNode.isGodNode);
          gap.graphDegree = graphNode.degree || 0;
        }
      }
      gaps.push(gap);
    }

    // Record constraints stated in this entry for future cross-chat comparison
    const statedConstraints = extractPromptConstraints(entry?.prompt || '');
    if (statedConstraints.length > 0) {
      for (const f of files) {
        if (!fileConstraintHistory.has(f)) fileConstraintHistory.set(f, []);
        fileConstraintHistory.get(f).push({
          entryId: entry?.entry_id || null,
          threadKey: currentThread,
          constraints: statedConstraints,
        });
      }
    }
  }

  // Fallback for 0-session completed projects: convert live Project X-Ray workspace diagnostics into actionable Mistake Lab gaps
  if (gaps.length === 0 && Array.isArray(projectXray?.diagnosticsSummary?.items)) {
    const items = projectXray.diagnosticsSummary.items.slice(0, 12);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const file = normalizePosix(item.file || 'workspace');
      gaps.push({
        gapId: `diag_${i + 1}`,
        entryId: null,
        file,
        nodeId: `file:${file}`,
        timestamp: projectXray.generatedAt || null,
        given: `Live workspace file \`${file}\` analyzed by \`${item.source || 'ide'}\``,
        expected: 'Clean compilation and zero diagnostic errors/warnings in completed workspace',
        expectedSource: 'inferred',
        got: `${item.severity.toUpperCase()} [${item.code || 'UNKNOWN'}]: ${cleanSnippet(item.message || '', 180)}`,
        rootCauseCategory: 'LIVE_WORKSPACE_DIAGNOSTIC',
        rootCause: `Active ${item.source || 'IDE'} ${item.severity} (${item.code || 'UNKNOWN'}) in ${file}.`,
        fixRecipe: `Open ${file} and resolve diagnostic ${item.code || ''} flagged by ${item.source || 'linter'}.`,
        correctedPrompt: buildCorrectedPrompt({
          file,
          expected: `Resolve ${item.source || 'linter'} diagnostic ${item.code || ''}: ${cleanSnippet(item.message || '', 120)}`,
          errorCodes: [item.code].filter(Boolean),
        }),
        severity: item.severity === 'error' ? 'high' : 'low',
        pointsLost: item.severity === 'error' ? 10 : 2,
      });
    }
  }

  const culpritMap = new Map();
  const byRootCause = {};
  let criticalCount = 0;

  for (const g of gaps) {
    if (g.severity === 'high') criticalCount += 1;
    byRootCause[g.rootCauseCategory] = (byRootCause[g.rootCauseCategory] || 0) + 1;
    const fp = g.file || 'general';
    if (!culpritMap.has(fp)) {
      culpritMap.set(fp, { path: fp, gapCount: 0, totalPointsLost: 0 });
    }
    const c = culpritMap.get(fp);
    c.gapCount += 1;
    c.totalPointsLost = Number((c.totalPointsLost + (g.pointsLost || 0)).toFixed(1));
  }

  const topCulpritFiles = Array.from(culpritMap.values())
    .sort((a, b) => {
      if (b.totalPointsLost !== a.totalPointsLost) return b.totalPointsLost - a.totalPointsLost;
      if (b.gapCount !== a.gapCount) return b.gapCount - a.gapCount;
      return a.path.localeCompare(b.path);
    })
    .slice(0, 8);

  gaps.sort((a, b) => {
    const rank = { high: 0, medium: 1, low: 2 };
    if (rank[a.severity] !== rank[b.severity]) return rank[a.severity] - rank[b.severity];
    return (b.pointsLost || 0) - (a.pointsLost || 0);
  });

  return {
    totalGaps: gaps.length,
    criticalCount,
    byRootCause,
    topCulpritFiles,
    gaps,
  };
}

function formatMistakeLabMarkdown(gapReport) {
  if (!gapReport || !Array.isArray(gapReport.gaps) || gapReport.gaps.length === 0) {
    return '# Mistake Lab — Given / Expected / Got Analysis\n\nNo recurring mistakes or active workspace errors detected.\n';
  }

  const lines = [
    '# Mistake Lab — Given / Expected / Got Analysis',
    '',
    `- **Total Pinpointed Issues:** ${gapReport.totalGaps} (${gapReport.criticalCount} high severity)`,
    '',
  ];

  for (const g of gapReport.gaps.slice(0, 15)) {
    lines.push(`## ${g.rootCauseCategory} — \`${g.file || 'workspace'}\` (${g.severity.toUpperCase()})`);
    lines.push(`- **Given:** ${g.given.replace(/\n+/g, ' | ')}`);
    lines.push(`- **Expected (${g.expectedSource}):** ${g.expected}`);
    lines.push(`- **Got:** ${g.got.replace(/\n+/g, ' | ')}`);
    lines.push(`- **Root Cause:** ${g.rootCause}`);
    lines.push(`- **Fix Recipe:** ${g.fixRecipe}`);
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  analyzeProjectGaps,
  buildCorrectedPrompt,
  extractGivenExpectedGot,
  extractPromptConstraints,
  formatMistakeLabMarkdown,
  pinpointRootCause,
};
