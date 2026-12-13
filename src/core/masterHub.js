'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('./analyzer');
const { formatBehaviorProfileMarkdown, learnUserBehaviors } = require('./behaviorLearner');
const { formatOrganizedThreadsMarkdown, organizeChatSessions } = require('./chatOrganizer');
const { renderAllCharts } = require('./charts');
const { DEFAULT_CONFIG, PROJECT_FOLDER_NAME_RE } = require('./config');
const { buildStandaloneDashboardHtml } = require('./dashboardHtml');
const { buildReportMarkdown, generateSummaryText } = require('./export');
const { analyzeProjectGaps, formatMistakeLabMarkdown } = require('./gapAnalyzer');
const { formatGraphReportMarkdown } = require('./graphBuilder');
const { withWriteLock } = require('./lock');
const { assertPathInsideDir } = require('./media');
const { analyzeProjectJourney, formatProjectJourneyMarkdown } = require('./projectJourney');
const { formatProjectXRayMarkdown } = require('./projectScanner');
const { createRedactor } = require('./redactor');
const { createClock } = require('./time');

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveDataFolderName(config) {
  const raw = config?.projectFolder?.folderName;
  if (typeof raw === 'string' && PROJECT_FOLDER_NAME_RE.test(raw) && raw !== '.vibelog' && raw !== '.git') {
    return raw;
  }
  return 'vibelog-data';
}

function buildJournalText({ entries = [], projectXray = null }) {
  const lines = [
    `# VibeLog Activity Journal — ${projectXray?.projectName || 'Workspace'}`,
    `Generated: ${projectXray?.generatedAt || new Date().toISOString()}`,
    '',
  ];

  if (Array.isArray(entries) && entries.length > 0) {
    lines.push('=== LOGGED SESSIONS ===', '');
    for (const e of entries.slice(-60)) {
      lines.push(
        `[${e.timestamp || 'n/a'}] ${e.entry_id || 'entry'} | ${e.rating || 'unrated'}${e.rating_source === 'auto' ? ' (auto)' : ''} | score=${e.score ?? 'n/a'} | file=${e.active_file || 'n/a'}`
      );
      if (e.summary) lines.push(`  Summary: ${e.summary}`);
      if (e.prompt) lines.push(`  Prompt: ${String(e.prompt).slice(0, 200)}`);
      lines.push('');
    }
  } else {
    lines.push('=== LOGGED SESSIONS ===', 'No VibeLog sessions recorded yet.', '');
  }

  const commits = projectXray?.gitHistory?.recentCommits;
  if (Array.isArray(commits) && commits.length > 0) {
    lines.push('=== RECENT GIT COMMITS (PROJECT X-RAY) ===', '');
    for (const c of commits.slice(0, 25)) {
      lines.push(`[${c.date || 'n/a'}] ${c.hash} (${c.filesChanged ?? 0} file(s)): ${c.message || ''}`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

function buildSummaryMarkdown({ analysis, entries = [], projectXray = null, clock }) {
  if (Array.isArray(entries) && entries.length > 0) {
    return buildReportMarkdown(analysis, {
      generatedAt: clock.nowIso(),
      theme: analysis?.config?.ui?.theme || 'light-editorial',
      exportedPngFiles: [],
    });
  }
  const summaryBody = generateSummaryText(entries, analysis);
  const stack =
    Array.isArray(projectXray?.techStack) && projectXray.techStack.length > 0
      ? projectXray.techStack.join(', ')
      : 'None detected';
  return [
    `# VibeLog Summary — ${projectXray?.projectName || 'Workspace'}`,
    '',
    `- **Status:** Completed-Project X-Ray active (0 logged sessions yet)`,
    `- **Files Scanned:** ${projectXray?.totalFiles ?? 0}`,
    `- **Tech Stack:** ${stack}`,
    `- **Current Errors / Warnings:** ${projectXray?.diagnosticsSummary?.totalErrors ?? 0} / ${projectXray?.diagnosticsSummary?.totalWarnings ?? 0}`,
    '',
    '## Summary',
    '',
    '```',
    summaryBody.trim(),
    '```',
    '',
  ].join('\n');
}

function sanitizeGraphForDisk(graph) {
  if (!graph || typeof graph !== 'object') {
    return {
      version: 1,
      generatedAt: null,
      stats: { nodeCount: 0, edgeCount: 0, extractedEdgeCount: 0, inferredEdgeCount: 0, communityCount: 0 },
      nodes: [],
      edges: [],
      communities: [],
      godNodes: [],
    };
  }
  return graph;
}

async function writeFileAtomically(vibelogDir, targetPath, content) {
  await fs.mkdir(vibelogDir, { recursive: true });
  await fs.mkdir(path.dirname(targetPath), { recursive: true });

  const tmpPath = path.join(vibelogDir, `.hub-tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    await fs.writeFile(tmpPath, content, 'utf8');
    let renamed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fs.rename(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (err) {
        if (err && TRANSIENT_FS_CODES.has(err.code) && attempt < 2) {
          await sleep(15 * (attempt + 1));
          continue;
        }
        if (err && err.code === 'EXDEV') {
          break;
        }
        throw err;
      }
    }
    if (!renamed) {
      await fs.copyFile(tmpPath, targetPath);
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Generates and atomically syncs the Master Hub:
 *   - When `permissionGranted === true`: `<project-root>/VIBELOG.html` and `<project-root>/vibelog-data/*`
 *   - When `permissionGranted === false` and `useHiddenFallback === true`: strictly inside `.vibelog/hub/`
 *   - When both are false: writes ZERO files.
 * Atomic write lock strictly lives inside `.vibelog/.hub-sync.lock`.
 */
async function syncMasterHub({
  workspaceRoot,
  permissionGranted = false,
  useHiddenFallback = false,
  projectXray = null,
  graph = null,
  analysis = null,
  entries = [],
  pluginReport = null,
  onlineStatus = null,
  config = DEFAULT_CONFIG,
  autopilotStatus = null,
  autopilotProfile = null,
  charts = null,
  searchIndex = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  projectJourney = null,
  savedReportsIndex = null,
  clock = createClock(),
  redactor = null,
  lockOptions = {},
} = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new Error('syncMasterHub requires a workspaceRoot path');
  }

  if (redactor !== undefined && redactor !== null && typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to syncMasterHub');
  }

  if (permissionGranted !== true && useHiddenFallback !== true) {
    return {
      written: false,
      location: 'none',
      reason: 'permission_denied',
      htmlPath: null,
      dataDir: null,
      writtenFiles: [],
    };
  }

  const rootResolved = path.resolve(workspaceRoot);
  const vibelogDir = assertPathInsideDir(rootResolved, path.join(rootResolved, '.vibelog'));
  const lockPath = assertPathInsideDir(vibelogDir, path.join(vibelogDir, '.hub-sync.lock'));

  let htmlTargetPath = null;
  let dataTargetDir = null;
  let locationMode = 'hidden';

  if (permissionGranted === true) {
    locationMode = 'root';
    htmlTargetPath = assertPathInsideDir(rootResolved, path.join(rootResolved, 'VIBELOG.html'));
    const dataFolderName = resolveDataFolderName(config);
    dataTargetDir = assertPathInsideDir(rootResolved, path.join(rootResolved, dataFolderName));
  } else {
    locationMode = 'hidden';
    const hiddenHubDir = assertPathInsideDir(vibelogDir, path.join(vibelogDir, 'hub'));
    htmlTargetPath = assertPathInsideDir(hiddenHubDir, path.join(hiddenHubDir, 'VIBELOG.html'));
    dataTargetDir = assertPathInsideDir(hiddenHubDir, path.join(hiddenHubDir, 'vibelog-data'));
  }

  const resolvedEntries = Array.isArray(entries) ? entries : [];
  const effectiveAnalysis =
    analysis ||
    analyzeEntries(resolvedEntries, config);
  const themeName = config?.ui?.theme || DEFAULT_CONFIG.ui.theme;
  const customAccentHex = config?.ui?.customAccentHex || '';
  const density = config?.ui?.density || DEFAULT_CONFIG.ui.density;
  const effectiveCharts =
    charts || renderAllCharts(effectiveAnalysis, { theme: themeName, customAccentHex });

  const safeGraph = sanitizeGraphForDisk(graph);
  const resolvedOrganized =
    organizedChats || organizeChatSessions(resolvedEntries, { config });
  const resolvedGaps =
    gapReport ||
    analyzeProjectGaps({
      entries: resolvedEntries,
      projectXray,
      graph: safeGraph,
      config,
    });
  const resolvedBehavior =
    behaviorProfile ||
    learnUserBehaviors({
      entries: resolvedEntries,
      organizedChats: resolvedOrganized,
      gapReport: resolvedGaps,
      graph: safeGraph,
      config,
    });
  const resolvedJourney =
    projectJourney ||
    analyzeProjectJourney({
      workspaceFiles: Array.isArray(projectXray?.scannedFiles) ? projectXray.scannedFiles : [],
      gitSummary: projectXray?.gitHistory || null,
      entries: resolvedEntries,
      analysis: effectiveAnalysis,
      projectXray,
      clock,
    });

  const rawXrayMd = formatProjectXRayMarkdown(projectXray);
  const rawGraphMd = formatGraphReportMarkdown(safeGraph);
  const rawSummaryMd = buildSummaryMarkdown({
    analysis: effectiveAnalysis,
    entries: resolvedEntries,
    projectXray,
    clock,
  });
  const rawJournalTxt = buildJournalText({ entries: resolvedEntries, projectXray });
  const rawOrganizedMd = formatOrganizedThreadsMarkdown(resolvedOrganized);
  const rawMistakesMd = formatMistakeLabMarkdown(resolvedGaps);
  const rawBehaviorMd = formatBehaviorProfileMarkdown(resolvedBehavior);
  const rawJourneyMd = formatProjectJourneyMarkdown(resolvedJourney);
  const rawGraphJson = `${JSON.stringify(safeGraph, null, 2)}\n`;

  // Fail-closed redaction BEFORE HTML CSP hashing or acquiring any disk write lock
  let ownedRedactor = null;
  const activeRedactor = redactor || (ownedRedactor = createRedactor());
  let cleanXrayMd;
  let cleanGraphMd;
  let cleanSummaryMd;
  let cleanJournalTxt;
  let cleanOrganizedMd;
  let cleanMistakesMd;
  let cleanBehaviorMd;
  let cleanJourneyMd;
  let cleanGraphJson;
  let cleanHtml;

  try {
    cleanXrayMd = (await activeRedactor.redactText(rawXrayMd)).text;
    cleanGraphMd = (await activeRedactor.redactText(rawGraphMd)).text;
    cleanSummaryMd = (await activeRedactor.redactText(rawSummaryMd)).text;
    cleanJournalTxt = (await activeRedactor.redactText(rawJournalTxt)).text;
    cleanOrganizedMd = (await activeRedactor.redactText(rawOrganizedMd)).text;
    cleanMistakesMd = (await activeRedactor.redactText(rawMistakesMd)).text;
    cleanBehaviorMd = (await activeRedactor.redactText(rawBehaviorMd)).text;
    cleanJourneyMd = (await activeRedactor.redactText(rawJourneyMd)).text;
    cleanGraphJson = (await activeRedactor.redactText(rawGraphJson)).text;

    const redactedGraphObj = JSON.parse(cleanGraphJson);
    const redactedXrayObj = projectXray
      ? JSON.parse(
          (
            await activeRedactor.redactText(
              JSON.stringify({
                ...projectXray,
                scannedFiles: undefined,
              })
            )
          ).text
        )
      : null;
    const redactedSearchDocs = Array.isArray(searchIndex?.docs)
      ? JSON.parse(
          (
            await activeRedactor.redactText(
              JSON.stringify(
                searchIndex.docs.slice(0, 350).map((d) => ({
                  id: d.id,
                  type: d.type,
                  title: d.title,
                  subtitle: d.subtitle,
                  rawBody: String(d.rawBody || '').slice(0, 180),
                  nodeId: d.nodeId || null,
                  filePath: d.filePath || null,
                }))
              )
            )
          ).text
        )
      : [];
    const redactedOrganizedObj = JSON.parse(
      (await activeRedactor.redactText(JSON.stringify(resolvedOrganized))).text
    );
    const redactedGapsObj = JSON.parse(
      (await activeRedactor.redactText(JSON.stringify(resolvedGaps))).text
    );
    const redactedBehaviorObj = JSON.parse(
      (await activeRedactor.redactText(JSON.stringify(resolvedBehavior))).text
    );
    const redactedJourneyObj = JSON.parse(
      (await activeRedactor.redactText(JSON.stringify(resolvedJourney))).text
    );
    const redactedReportsIndexObj = savedReportsIndex
      ? JSON.parse((await activeRedactor.redactText(JSON.stringify(savedReportsIndex))).text)
      : null;

    const rawHtml = buildStandaloneDashboardHtml({
      analysis: effectiveAnalysis,
      charts: effectiveCharts,
      themeName,
      customAccentHex,
      density,
      isTrusted: true,
      pluginReport,
      onlineStatus,
      config,
      projectXray: redactedXrayObj,
      graph: redactedGraphObj,
      searchIndex: searchIndex ? { ...searchIndex, docs: redactedSearchDocs } : null,
      organizedChats: redactedOrganizedObj,
      gapReport: redactedGapsObj,
      behaviorProfile: redactedBehaviorObj,
      projectJourney: redactedJourneyObj,
      savedReportsIndex: redactedReportsIndexObj,
      autopilotStatus,
      autopilotProfile,
    });
    cleanHtml = (await activeRedactor.redactText(rawHtml)).text;
  } finally {
    if (ownedRedactor) {
      await ownedRedactor.dispose().catch(() => {});
    }
  }

  const fileOutputs = [
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, 'graph.json')),
      name: 'graph.json',
      content: cleanGraphJson,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, 'GRAPH_REPORT.md')),
      name: 'GRAPH_REPORT.md',
      content: cleanGraphMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '00-Project-XRay.md')),
      name: '00-Project-XRay.md',
      content: cleanXrayMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '01-Summary.md')),
      name: '01-Summary.md',
      content: cleanSummaryMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '02-Journal.txt')),
      name: '02-Journal.txt',
      content: cleanJournalTxt,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '03-Organized-Chats.md')),
      name: '03-Organized-Chats.md',
      content: cleanOrganizedMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '04-Mistake-Lab.md')),
      name: '04-Mistake-Lab.md',
      content: cleanMistakesMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '05-Behavior-Habits.md')),
      name: '05-Behavior-Habits.md',
      content: cleanBehaviorMd,
    },
    {
      path: assertPathInsideDir(dataTargetDir, path.join(dataTargetDir, '06-Project-Journey.md')),
      name: '06-Project-Journey.md',
      content: cleanJourneyMd,
    },
    {
      path: htmlTargetPath,
      name: 'VIBELOG.html',
      content: cleanHtml,
    },
  ];

  const writtenFiles = [];
  await withWriteLock(
    lockPath,
    async () => {
      for (const item of fileOutputs) {
        if (item.name === 'VIBELOG.html' && config?.projectFolder?.generateHtmlDashboard === false) {
          continue;
        }
        await writeFileAtomically(vibelogDir, item.path, item.content);
        writtenFiles.push(item.path);
      }
    },
    lockOptions
  );

  return {
    written: true,
    location: locationMode,
    htmlPath: config?.projectFolder?.generateHtmlDashboard === false ? null : htmlTargetPath,
    dataDir: dataTargetDir,
    writtenFiles,
  };
}

module.exports = {
  buildJournalText,
  buildSummaryMarkdown,
  resolveDataFolderName,
  syncMasterHub,
};
