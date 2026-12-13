'use strict';

const path = require('node:path');
const { analyzeEntries, classifySessionFailure } = require('./analyzer');
const { DEFAULT_CONFIG } = require('./config');
const { applyBuiltInRedaction } = require('./redactor');
const { createClock } = require('./time');

const STALE_BRANCH_DAYS = 14;
const ARTIFACT_FILE_RE = /\.(?:vsix|zip|tar|gz|tgz|bak|tmp|log)$/i;
const SOURCE_CODE_EXT_RE = /\.(?:js|cjs|mjs|ts|tsx|jsx|py)$/i;
const GOAL_STOP_WORDS = new Set([
  'this',
  'that',
  'with',
  'from',
  'into',
  'your',
  'user',
  'users',
  'project',
  'files',
  'file',
  'code',
  'using',
  'only',
  'must',
  'keep',
  'make',
  'when',
  'each',
  'all',
]);

function normalizePosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function redactSnippet(text, maxLen = 400) {
  if (typeof text !== 'string' || !text.trim()) {
    return '';
  }
  const clean = applyBuiltInRedaction(text).text.trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3).trimEnd()}...` : clean;
}

function parseRawBranchLine(line) {
  if (typeof line !== 'string' || !line.trim()) {
    return null;
  }
  const parts = line.split('\t');
  const name = (parts[0] || '').trim();
  if (!name) return null;
  const upstream = (parts[1] || '').trim() || null;
  const trackText = (parts[2] || '').trim();
  const isCurrent = parts[3] === '*';
  const lastCommitDate = (parts[4] || '').trim() || null;
  const lastCommitSubject = redactSnippet((parts.slice(5).join('\t') || '').trim(), 160) || null;

  let ahead = 0;
  let behind = 0;
  const aheadMatch = /ahead\s+(\d+)/i.exec(trackText);
  const behindMatch = /behind\s+(\d+)/i.exec(trackText);
  if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10) || 0;
  if (behindMatch) behind = Number.parseInt(behindMatch[1], 10) || 0;

  return {
    name,
    isCurrent,
    upstream,
    ahead,
    behind,
    lastCommitDate,
    lastCommitSubject,
  };
}

/**
 * Normalizes local/remote branch telemetry, session coverage per branch,
 * stale branch flags (>14 days), and unpushed/TLS push warnings.
 */
function parseBranchesSnapshot({ gitSummary = null, entries = [], nowMs = Date.now() } = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const rawBranches = Array.isArray(gitSummary?.branches)
    ? gitSummary.branches
    : Array.isArray(gitSummary?.rawBranchLines)
      ? gitSummary.rawBranchLines.map(parseRawBranchLine).filter(Boolean)
      : [];

  const sessionMap = new Map();
  const pushFailures = [];

  for (const e of safeEntries) {
    if (!e || typeof e !== 'object') continue;
    const br = typeof e.git?.branch === 'string' && e.git.branch.trim() ? e.git.branch.trim() : null;
    if (br) {
      if (!sessionMap.has(br)) {
        sessionMap.set(br, { count: 0, scoreSum: 0, scoredCount: 0 });
      }
      const stat = sessionMap.get(br);
      stat.count += 1;
      if (typeof e.score === 'number' && Number.isFinite(e.score)) {
        stat.scoreSum += e.score;
        stat.scoredCount += 1;
      }
    }
    if (classifySessionFailure(e)?.code === 'GIT_TLS_OR_PUSH') {
      pushFailures.push({
        entryId: e.entry_id || null,
        branch: br,
        timestamp: e.timestamp || null,
      });
    }
  }

  let currentBranch =
    typeof gitSummary?.currentBranch === 'string' && gitSummary.currentBranch.trim()
      ? gitSummary.currentBranch.trim()
      : null;

  const items = [];
  const syncWarnings = [];

  for (const raw of rawBranches) {
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) continue;
    const name = raw.name.trim();
    const isCurrent = Boolean(raw.isCurrent || (currentBranch && currentBranch === name));
    if (isCurrent && !currentBranch) {
      currentBranch = name;
    }

    const upstream = typeof raw.upstream === 'string' && raw.upstream.trim() ? raw.upstream.trim() : null;
    const ahead = typeof raw.ahead === 'number' && Number.isFinite(raw.ahead) ? Math.max(0, Math.floor(raw.ahead)) : 0;
    const behind = typeof raw.behind === 'number' && Number.isFinite(raw.behind) ? Math.max(0, Math.floor(raw.behind)) : 0;
    const lastCommitDate = typeof raw.lastCommitDate === 'string' && raw.lastCommitDate.trim() ? raw.lastCommitDate.trim() : null;

    let staleDays = null;
    if (lastCommitDate) {
      const parsedMs = Date.parse(lastCommitDate);
      if (Number.isFinite(parsedMs)) {
        staleDays = Math.max(0, Math.floor((nowMs - parsedMs) / 86_400_000));
      }
    }

    const isDefaultBranch = name === 'main' || name === 'master' || name.startsWith('origin/');
    const isStale = Boolean(staleDays !== null && staleDays > STALE_BRANCH_DAYS && !isCurrent && !isDefaultBranch);

    const sStat = sessionMap.get(name) || { count: 0, scoreSum: 0, scoredCount: 0 };
    const meanScore = sStat.scoredCount > 0 ? Number((sStat.scoreSum / sStat.scoredCount).toFixed(1)) : null;

    if (ahead > 0) {
      syncWarnings.push(
        `Branch "${name}" has ${ahead} local commit(s) ahead of ${upstream || 'remote'} (unpushed).`
      );
    }
    if (behind > 0) {
      syncWarnings.push(`Branch "${name}" is ${behind} commit(s) behind ${upstream || 'remote'}.`);
    }
    if (isStale) {
      syncWarnings.push(`Branch "${name}" has been untouched for ${staleDays} day(s).`);
    }

    items.push({
      name,
      isCurrent,
      upstream,
      ahead,
      behind,
      lastCommitDate,
      lastCommitSubject: redactSnippet(raw.lastCommitSubject || '', 140) || null,
      commitCount:
        typeof raw.commitCount === 'number' && Number.isFinite(raw.commitCount)
          ? raw.commitCount
          : null,
      staleDays,
      isStale,
      sessionsCount: sStat.count,
      meanScore,
    });
  }

  for (const pf of pushFailures.slice(-3)) {
    syncWarnings.push(
      `Recorded Git push/TLS failure on ${pf.branch || 'workspace'} (${pf.entryId || 'session'}): verify remote SSL cert or SSH auth and retry git push.`
    );
  }

  items.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if ((b.ahead || 0) !== (a.ahead || 0)) return (b.ahead || 0) - (a.ahead || 0);
    return a.name.localeCompare(b.name);
  });

  const available = Boolean(gitSummary?.available !== false && (items.length > 0 || currentBranch));

  return {
    available,
    currentBranch,
    items,
    syncWarnings: Array.from(new Set(syncWarnings)),
  };
}

function resolveProjectGoal({ goalText = '', readmeText = '', packageJson = null } = {}) {
  if (typeof goalText === 'string' && goalText.trim()) {
    return {
      text: redactSnippet(goalText, 600),
      source: 'goal_md',
      goalFilePath: '.vibelog/GOAL.md',
    };
  }

  if (typeof readmeText === 'string' && readmeText.trim()) {
    const paragraphs = readmeText
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((p) => p.replace(/^#+\s*/gm, '').replace(/[`*_]/g, '').trim())
      .filter((p) => p.length >= 24 && !/^\[!\[/.test(p) && !/^---+$/.test(p));
    if (paragraphs.length > 0) {
      return {
        text: redactSnippet(paragraphs[0], 420),
        source: 'readme',
        goalFilePath: '.vibelog/GOAL.md',
      };
    }
  }

  if (typeof packageJson?.description === 'string' && packageJson.description.trim()) {
    return {
      text: redactSnippet(packageJson.description, 320),
      source: 'package_description',
      goalFilePath: '.vibelog/GOAL.md',
    };
  }

  return {
    text: 'No explicit End-Product Goal pinned yet. Save .vibelog/GOAL.md to keep sessions focused on shipping.',
    source: 'none',
    goalFilePath: '.vibelog/GOAL.md',
  };
}

function extractInitialCoreFiles(workspaceFiles, packageJson) {
  const out = new Set();
  if (typeof packageJson?.main === 'string' && packageJson.main.trim()) {
    out.add(normalizePosix(packageJson.main.trim()));
  }
  const paths = (Array.isArray(workspaceFiles) ? workspaceFiles : [])
    .map((f) => normalizePosix(typeof f === 'string' ? f : f?.path || ''))
    .filter(Boolean);
  for (const p of paths) {
    const base = path.posix.basename(p).toLowerCase();
    if (
      p === 'package.json' ||
      p === 'pyproject.toml' ||
      /^(?:extension|index|main|app|server|cli)\.(?:js|cjs|mjs|ts|py)$/i.test(base)
    ) {
      out.add(p);
    }
  }
  return Array.from(out).slice(0, 8);
}

/**
 * Extracts how the project started vs. where it stands right now.
 */
function extractOriginToNow({
  workspaceFiles = [],
  gitSummary = null,
  entries = [],
  analysis = null,
  projectXray = null,
  packageJson = null,
  goal = null,
  branches = null,
} = {}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const effectiveAnalysis = analysis || analyzeEntries(safeEntries, DEFAULT_CONFIG);
  const chronologicalEntries = [...safeEntries].sort((a, b) =>
    String(a.timestamp || '').localeCompare(String(b.timestamp || ''))
  );
  const earliestEntry = chronologicalEntries[0] || null;

  const genesisDate =
    gitSummary?.genesisCommit?.date ||
    projectXray?.gitHistory?.firstCommitAt ||
    earliestEntry?.timestamp ||
    null;
  const genesisMessage =
    redactSnippet(gitSummary?.genesisCommit?.message || '', 180) ||
    (earliestEntry?.prompt ? `First session: ${redactSnippet(earliestEntry.prompt, 120)}` : null);

  const areaCounts = new Map();
  const recentCommits = gitSummary?.recentCommits || projectXray?.gitHistory?.recentCommits || [];
  for (const e of safeEntries.slice(-15)) {
    const touched = Array.isArray(e?.git?.files_touched) ? e.git.files_touched : [];
    for (const f of touched) {
      const top = normalizePosix(f).split('/').slice(0, 2).join('/');
      if (top) areaCounts.set(top, (areaCounts.get(top) || 0) + 1);
    }
  }
  for (const h of (projectXray?.gitHistory?.hotspots || []).slice(0, 8)) {
    const top = normalizePosix(h.path).split('/').slice(0, 2).join('/');
    if (top) areaCounts.set(top, (areaCounts.get(top) || 0) + (h.touches || 1));
  }
  const topActiveAreas = Array.from(areaCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([area]) => area);

  const blockers = [];
  const liveErrors = projectXray?.diagnosticsSummary?.totalErrors || 0;
  if (liveErrors > 0) {
    blockers.push(`${liveErrors} live workspace diagnostic error(s) open in editor.`);
  }
  for (const warn of (branches?.syncWarnings || []).slice(0, 2)) {
    blockers.push(warn);
  }
  const recentProblems = safeEntries
    .slice(-10)
    .filter((e) => e.rating === 'failed' || (e.diagnostics?.errors_added || 0) > 0);
  if (recentProblems.length > 0) {
    const latest = recentProblems[recentProblems.length - 1];
    const failureCat = classifySessionFailure(latest)?.code || latest.category || 'session friction';
    blockers.push(
      `Recent ${latest.rating || 'problem'} session (${latest.entry_id || 'latest'}): ${failureCat}.`
    );
  }

  return {
    started: {
      genesisDate,
      genesisMessage,
      initialCoreFiles: extractInitialCoreFiles(workspaceFiles, packageJson),
      purpose: goal?.text || '',
    },
    goingNow: {
      version: typeof packageJson?.version === 'string' ? packageJson.version : null,
      activeBranch: branches?.currentBranch || null,
      totalCommits: gitSummary?.totalCommits || projectXray?.gitHistory?.totalCommitsScanned || recentCommits.length || 0,
      totalSessions: safeEntries.length,
      overallMeanScore: effectiveAnalysis.summary.overallMeanScore,
      recent7DayDelta: effectiveAnalysis.rolling?.delta ?? null,
      topActiveAreas,
      blockers: Array.from(new Set(blockers)),
    },
  };
}

function tokenizeGoalKeywords(text) {
  if (typeof text !== 'string') return [];
  const matches = text.toLowerCase().match(/[a-z0-9_]{4,}/g) || [];
  return Array.from(new Set(matches.filter((m) => !GOAL_STOP_WORDS.has(m)))).slice(0, 40);
}

/**
 * Deterministically audits bloat & diversions against evidence in files, branches, and sessions.
 */
function auditFocusAndDiversions({
  workspaceFiles = [],
  packageJson = null,
  branches = null,
  entries = [],
  goal = null,
} = {}) {
  const normalizedFiles = (Array.isArray(workspaceFiles) ? workspaceFiles : [])
    .map((f) =>
      typeof f === 'string'
        ? { path: normalizePosix(f), text: null, bytes: 0 }
        : {
            path: normalizePosix(f?.path || ''),
            text: typeof f?.text === 'string' ? f.text : null,
            bytes: f?.bytes || 0,
          }
    )
    .filter((f) => f.path);

  const artifactClutter = [];
  for (const f of normalizedFiles) {
    if (
      f.path.startsWith('.vibelog/') ||
      f.path.startsWith('vibelog-data/') ||
      f.path.startsWith('node_modules/')
    ) {
      continue;
    }
    const base = path.posix.basename(f.path);
    const isRootLevel = !f.path.includes('/');
    if (ARTIFACT_FILE_RE.test(base) && (isRootLevel || /\.vsix$/i.test(base))) {
      artifactClutter.push({
        path: f.path,
        bytes: f.bytes || 0,
        reason: /\.vsix$/i.test(base)
          ? 'Packaged VSIX binary sitting in workspace directory'
          : 'Archive/backup/log artifact cluttering workspace',
      });
    } else if (/\.backup\.|backup[-_]|copy[-_]/i.test(base) && SOURCE_CODE_EXT_RE.test(base)) {
      artifactClutter.push({
        path: f.path,
        bytes: f.bytes || 0,
        reason: 'Duplicate/backup source file candidate',
      });
    }
  }

  // Build declared entrypoint set from package.json
  const declaredEntries = new Set();
  if (typeof packageJson?.main === 'string' && packageJson.main.trim()) {
    declaredEntries.add(normalizePosix(packageJson.main.trim()));
  }
  if (packageJson?.bin && typeof packageJson.bin === 'object') {
    for (const v of Object.values(packageJson.bin)) {
      if (typeof v === 'string') declaredEntries.add(normalizePosix(v));
    }
  } else if (typeof packageJson?.bin === 'string') {
    declaredEntries.add(normalizePosix(packageJson.bin));
  }
  const scriptsText = JSON.stringify(packageJson?.scripts || {});

  const srcFiles = normalizedFiles.filter(
    (f) =>
      (f.path.startsWith('src/') || f.path.startsWith('lib/')) &&
      SOURCE_CODE_EXT_RE.test(f.path) &&
      !f.path.endsWith('.d.ts') &&
      !declaredEntries.has(f.path)
  );

  const orphanSourceFiles = [];
  for (const candidate of srcFiles) {
    const base = path.posix.basename(candidate.path);
    const stem = base.replace(/\.[^.]+$/, '');
    let referenced = scriptsText.includes(candidate.path) || scriptsText.includes(base);
    if (!referenced) {
      for (const other of normalizedFiles) {
        if (other.path === candidate.path || typeof other.text !== 'string') continue;
        if (
          other.text.includes(candidate.path) ||
          other.text.includes(`/${stem}`) ||
          other.text.includes(`'${base}'`) ||
          other.text.includes(`"${base}"`) ||
          other.text.includes(`/${stem}'`) ||
          other.text.includes(`/${stem}"`)
        ) {
          referenced = true;
          break;
        }
      }
    }
    if (!referenced) {
      orphanSourceFiles.push({
        path: candidate.path,
        reason: 'Not imported or referenced by any other workspace module, test, or script',
      });
    }
  }

  const staleBranches = (branches?.items || [])
    .filter((b) => b.isStale)
    .map((b) => ({ name: b.name, staleDays: b.staleDays }));

  const scopeDiversionSignals = [];
  const safeEntries = Array.isArray(entries) ? entries : [];
  const retryFailed = safeEntries
    .slice(-10)
    .filter((e) => e.rating === 'failed' || e.flags?.retry);
  if (retryFailed.length >= 3) {
    scopeDiversionSignals.push({
      kind: 'rework_loop',
      summary: `${retryFailed.length} recent session(s) retried or failed without score gain.`,
      entryIds: retryFailed.slice(0, 5).map((e) => e.entry_id).filter(Boolean),
    });
  }

  if (goal && goal.source === 'goal_md' && safeEntries.length >= 3) {
    const goalTokens = tokenizeGoalKeywords(goal.text);
    if (goalTokens.length >= 3) {
      const recent = safeEntries.slice(-5);
      const aligned = recent.filter((e) => {
        const hay = [
          e.prompt || '',
          e.summary || '',
          e.active_file || '',
          ...(e.git?.files_touched || []),
        ]
          .join(' ')
          .toLowerCase();
        return goalTokens.some((tok) => hay.includes(tok));
      });
      if (aligned.length <= 1) {
        scopeDiversionSignals.push({
          kind: 'goal_drift',
          summary: `Only ${aligned.length} of the last ${recent.length} session(s) align with pinned .vibelog/GOAL.md keywords.`,
          entryIds: recent.map((e) => e.entry_id).filter(Boolean),
        });
      }
    }
  }

  const totalSignals =
    artifactClutter.length +
    orphanSourceFiles.length +
    staleBranches.length +
    scopeDiversionSignals.length;
  const syncCount = Array.isArray(branches?.syncWarnings) ? branches.syncWarnings.length : 0;

  let verdict = 'ON TRACK';
  if (
    scopeDiversionSignals.length > 0 ||
    (artifactClutter.length >= 2 && orphanSourceFiles.length >= 2) ||
    (staleBranches.length >= 2 && syncCount > 0) ||
    totalSignals >= 4
  ) {
    verdict = 'DIVERSION DETECTED';
  } else if (totalSignals > 0 || syncCount > 0) {
    verdict = 'MILD DRIFT';
  }

  const topActions = [];
  if (artifactClutter.length > 0) {
    topActions.push(
      `Remove or ignore stray artifact(s): ${artifactClutter.slice(0, 3).map((a) => a.path).join(', ')}.`
    );
  }
  if (orphanSourceFiles.length > 0) {
    topActions.push(
      `Wire or archive unreferenced source file(s): ${orphanSourceFiles.slice(0, 3).map((o) => o.path).join(', ')}.`
    );
  }
  if (syncCount > 0) {
    topActions.push(branches.syncWarnings[0]);
  }
  if (scopeDiversionSignals.length > 0) {
    topActions.push(scopeDiversionSignals[0].summary);
  }
  if (goal?.source !== 'goal_md') {
    topActions.push('Pin a 1-paragraph Final End-Product Goal in .vibelog/GOAL.md to track alignment.');
  }
  if (topActions.length === 0) {
    topActions.push('Workspace files, branches, and recent sessions stay focused cleanly on the end product.');
  }

  const summary =
    verdict === 'ON TRACK'
      ? 'Zero stray root artifacts, unreferenced modules, or branch diversions detected.'
      : `Detected ${artifactClutter.length} artifact clutter item(s), ${orphanSourceFiles.length} orphan file candidate(s), ${staleBranches.length} stale branch(es), and ${scopeDiversionSignals.length} scope-drift signal(s).`;

  return {
    verdict,
    summary,
    artifactClutter: artifactClutter.slice(0, 15),
    orphanSourceFiles: orphanSourceFiles.slice(0, 15),
    staleBranches: staleBranches.slice(0, 10),
    scopeDiversionSignals,
    topActions: Array.from(new Set(topActions)).slice(0, 3),
  };
}

/**
 * Deterministically extracts user-facing commands, scripts, entrypoints,
 * output surfaces, and quick-start steps from package.json, workspace files, and README.
 */
function extractHowToUse({ workspaceFiles = [], packageJson = null, readmeText = '' } = {}) {
  const rawCommands = Array.isArray(packageJson?.contributes?.commands)
    ? packageJson.contributes.commands
    : [];
  const commands = rawCommands
    .filter((c) => c && typeof c.command === 'string' && typeof c.title === 'string')
    .slice(0, 20)
    .map((c) => ({
      command: c.command.trim(),
      title: redactSnippet(c.title, 100),
    }));

  const scriptsObj = packageJson?.scripts && typeof packageJson.scripts === 'object' ? packageJson.scripts : {};
  const scripts = Object.entries(scriptsObj)
    .slice(0, 12)
    .map(([name, cmd]) => ({
      name,
      command: redactSnippet(String(cmd || ''), 140),
    }));

  const cliSet = new Set();
  if (typeof packageJson?.main === 'string' && packageJson.main.trim()) {
    cliSet.add(normalizePosix(packageJson.main.trim()));
  }
  if (typeof packageJson?.bin === 'string') {
    cliSet.add(normalizePosix(packageJson.bin));
  } else if (packageJson?.bin && typeof packageJson.bin === 'object') {
    for (const v of Object.values(packageJson.bin)) {
      if (typeof v === 'string') cliSet.add(normalizePosix(v));
    }
  }
  for (const f of workspaceFiles) {
    const p = normalizePosix(typeof f === 'string' ? f : f?.path || '');
    if (/(?:^|\/)(?:mcp\/server|cli|index|main|app)\.(?:js|cjs|mjs|ts|py)$/i.test(p)) {
      cliSet.add(p);
    }
  }

  const webOutputs = [];
  if (workspaceFiles.some((f) => normalizePosix(typeof f === 'string' ? f : f?.path || '') === 'VIBELOG.html')) {
    webOutputs.push('VIBELOG.html (standalone offline interactive hub)');
  }
  if (commands.some((c) => c.command.includes('exportPptx'))) {
    webOutputs.push('PowerPoint (.pptx) executive slide deck export');
  }
  if (commands.some((c) => c.command.includes('exportBundle') || c.command.includes('copyReport'))) {
    webOutputs.push('Markdown / Plain-Text / CSV / Chart SVG+PNG Report Bundle & Visible Reports Hub');
  }
  if (webOutputs.length === 0) {
    webOutputs.push('Project entrypoints & terminal outputs discovered from workspace manifests.');
  }

  const readmeSteps = [];
  if (typeof readmeText === 'string' && readmeText.trim()) {
    const usageMatch = /^#{1,3}\s+(?:usage|quick\s*start|getting\s*started|how\s*to\s*use|commands)\b[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n#{1,3}\s+|$)/im.exec(
      readmeText
    );
    if (usageMatch && usageMatch[1]) {
      for (const line of usageMatch[1].split(/\r?\n/)) {
        const clean = line.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, '').trim();
        if (clean.length >= 8 && !clean.startsWith('```')) {
          readmeSteps.push(redactSnippet(clean, 160));
          if (readmeSteps.length >= 6) break;
        }
      }
    }
  }

  const quickStartSteps =
    readmeSteps.length > 0
      ? readmeSteps
      : [
          commands.length > 0
            ? `Run "${commands[0].title}" (${commands[0].command}) from Command Palette or Sidebar.`
            : 'Open the project entrypoint to launch the application.',
          scripts.some((s) => s.name === 'test')
            ? `Run test verification via "npm test" (${scripts.find((s) => s.name === 'test').command}).`
            : 'Verify core workflows before packaging or shipping.',
          cliSet.size > 0
            ? `Key entrypoints: ${Array.from(cliSet).slice(0, 3).join(', ')}.`
            : 'Check manifests for runtime targets.',
        ];

  return {
    commands,
    scripts,
    cliAndMcpEntrypoints: Array.from(cliSet).slice(0, 10),
    webOutputs,
    quickStartSteps,
  };
}

/**
 * Generates the complete Project Journey, Branches, Origin-to-Now,
 * Unnecessary/Diversion Audit, and How-To-Use End-Product Focus Report.
 */
function analyzeProjectJourney({
  workspaceFiles = [],
  gitSummary = null,
  entries = [],
  analysis = null,
  projectXray = null,
  packageJson = null,
  readmeText = '',
  goalText = '',
  clock = createClock(),
} = {}) {
  const safeFiles = Array.isArray(workspaceFiles)
    ? workspaceFiles
    : Array.isArray(projectXray?.scannedFiles)
      ? projectXray.scannedFiles
      : [];

  let resolvedPkg = packageJson;
  if (!resolvedPkg) {
    const pkgFile = safeFiles.find((f) => normalizePosix(f?.path || f) === 'package.json');
    if (pkgFile && typeof pkgFile.text === 'string') {
      try {
        resolvedPkg = JSON.parse(pkgFile.text);
      } catch {
        resolvedPkg = null;
      }
    }
  }

  let resolvedReadme = readmeText;
  if (!resolvedReadme) {
    const readmeFile = safeFiles.find(
      (f) => normalizePosix(f?.path || f).toLowerCase() === 'readme.md'
    );
    if (readmeFile && typeof readmeFile.text === 'string') {
      resolvedReadme = readmeFile.text;
    }
  }

  const nowMs = clock.nowMs();
  const goal = resolveProjectGoal({ goalText, readmeText: resolvedReadme, packageJson: resolvedPkg });
  const branches = parseBranchesSnapshot({ gitSummary, entries, nowMs });
  const originToNow = extractOriginToNow({
    workspaceFiles: safeFiles,
    gitSummary,
    entries,
    analysis,
    projectXray,
    packageJson: resolvedPkg,
    goal,
    branches,
  });
  const focusAudit = auditFocusAndDiversions({
    workspaceFiles: safeFiles,
    packageJson: resolvedPkg,
    branches,
    entries,
    goal,
  });
  const howToUse = extractHowToUse({
    workspaceFiles: safeFiles,
    packageJson: resolvedPkg,
    readmeText: resolvedReadme,
  });

  return {
    generatedAt: clock.nowIso(),
    goal,
    branches,
    originToNow,
    focusAudit,
    howToUse,
  };
}

function formatProjectJourneyMarkdown(journey) {
  if (!journey || typeof journey !== 'object') {
    return '# Project Journey & End-Product Focus\n\nNo journey data available.\n';
  }
  const b = journey.branches || { currentBranch: null, items: [], syncWarnings: [] };
  const o = journey.originToNow || { started: {}, goingNow: {} };
  const f = journey.focusAudit || { verdict: 'ON TRACK', summary: '', topActions: [] };
  const h = journey.howToUse || { quickStartSteps: [], commands: [], scripts: [] };

  const lines = [
    '# Project Journey & End-Product Focus',
    '',
    `- **Generated:** ${journey.generatedAt || 'local'}`,
    `- **End-Product Goal (${journey.goal?.source || 'none'}):** ${journey.goal?.text || ''}`,
    `- **Focus Verdict:** **${f.verdict}** — ${f.summary}`,
    '',
    '## 1. How It Started → Going Now',
    '',
    `- **Started:** ${o.started?.genesisDate || 'unknown'} — ${o.started?.genesisMessage || o.started?.purpose || 'Initialized'}`,
    `- **Going Now:** v${o.goingNow?.version || 'n/a'} on branch \`${o.goingNow?.activeBranch || 'none'}\` · ${o.goingNow?.totalCommits || 0} commits · ${o.goingNow?.totalSessions || 0} VibeLog session(s) · Mean Score ${o.goingNow?.overallMeanScore !== null && o.goingNow?.overallMeanScore !== undefined ? o.goingNow.overallMeanScore.toFixed(1) : 'n/a'}`,
    '',
    '## 2. Git Branches & Sync Health',
    '',
  ];

  if (b.items && b.items.length > 0) {
    lines.push('| Branch | Active | Ahead / Behind | Stale | Sessions (Mean) | Last Commit |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const br of b.items) {
      lines.push(
        `| \`${br.name}\` | ${br.isCurrent ? 'Current' : ''} | +${br.ahead} / -${br.behind} | ${br.isStale ? `Yes (${br.staleDays}d)` : 'No'} | ${br.sessionsCount} (${br.meanScore ?? 'n/a'}) | ${br.lastCommitSubject || br.lastCommitDate || 'n/a'} |`
      );
    }
    lines.push('');
  } else {
    lines.push('No Git branches detected (non-git workspace or unborn repository).', '');
  }

  if (b.syncWarnings && b.syncWarnings.length > 0) {
    lines.push('**Sync Alerts:**');
    for (const w of b.syncWarnings) lines.push(`- ${w}`);
    lines.push('');
  }

  lines.push('## 3. Unnecessary Things & Diversion Audit', '');
  for (const act of f.topActions || []) {
    lines.push(`- ${act}`);
  }
  if (f.artifactClutter?.length > 0) {
    lines.push(`- **Stray Artifacts:** ${f.artifactClutter.map((a) => `\`${a.path}\``).join(', ')}`);
  }
  if (f.orphanSourceFiles?.length > 0) {
    lines.push(`- **Unreferenced Source Candidates:** ${f.orphanSourceFiles.map((x) => `\`${x.path}\``).join(', ')}`);
  }
  lines.push('');

  lines.push('## 4. How All It Can Be Used', '');
  for (const step of h.quickStartSteps || []) {
    lines.push(`- ${step}`);
  }
  if (h.commands?.length > 0) {
    lines.push('', `**Commands (${h.commands.length}):** ${h.commands.slice(0, 8).map((c) => `\`${c.command}\``).join(', ')}`);
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}

module.exports = {
  ARTIFACT_FILE_RE,
  STALE_BRANCH_DAYS,
  analyzeProjectJourney,
  auditFocusAndDiversions,
  extractHowToUse,
  extractOriginToNow,
  formatProjectJourneyMarkdown,
  parseBranchesSnapshot,
};
