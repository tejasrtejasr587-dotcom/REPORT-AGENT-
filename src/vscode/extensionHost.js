'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const analyzer = require('../core/analyzer');
const { saveAutopilotProfile } = require('../core/autopilot');
const { buildBehaviorAgentsRules, learnUserBehaviors } = require('../core/behaviorLearner');
const { importChatTranscript, organizeChatSessions } = require('../core/chatOrganizer');
const coach = require('../core/coach');
const compounder = require('../core/compounder');
const configMod = require('../core/config');
const { diffDiagnosticSnapshots, normalizeRelativePath } = require('../core/diagnostics');
const { ERROR_CODES, getErrorMessage } = require('../core/errorMessages');
const exportMod = require('../core/export');
const { analyzeProjectGaps } = require('../core/gapAnalyzer');
const { buildKnowledgeGraph } = require('../core/graphBuilder');
const { syncMasterHub } = require('../core/masterHub');
const { assertPathInsideDir } = require('../core/media');
const { migrateLegacyLog } = require('../core/migration');
const { appendToNotepadMirror, ensureNotepadFile, validateNotepadPath } = require('../core/notepadMirror');
const { fetchOpenVsxMetadata, loadPluginCache } = require('../core/onlineService');
const { buildPluginIntelligenceReport } = require('../core/pluginAnalyzer');
const { buildCopyPasteReport, exportPresentationPptx } = require('../core/presentationExport');
const { analyzeProjectJourney } = require('../core/projectJourney');
const { scanCompletedProject } = require('../core/projectScanner');
const { createRedactor, scanTextForSecrets } = require('../core/redactor');
const {
  readReportsIndex,
  resolveVisibleReportsDir,
  saveReportToVisibleHub,
} = require('../core/reportsHub');
const { buildSearchIndex } = require('../core/searchEngine');
const seed = require('../core/seed');
const telemetry = require('../core/telemetry');
const { createClock } = require('../core/time');
const { LEVELS, getMilestoneMessage, getUserLevel } = require('../core/userLevel');
const { applyMcpConfigEdit, previewMcpConfigEdit } = require('../mcp/server');
const { ActionRouter } = require('./actionRouter');
const { createAutopilotRunner } = require('./autopilotRunner');
const { collectAllWorkspaceDiagnostics, collectDiagnosticsSnapshot } = require('./diagnosticsSnapshot');
const {
  captureGitEnd,
  captureGitStart,
  collectGitHistoryLog,
  collectGitJourneySnapshot,
} = require('./gitSnapshot');
const { resetOnboardingState, runOnboarding } = require('./onboarding');
const { getActiveThirdPartyPluginIds, inspectInstalledPlugins } = require('./pluginInspector');
const { PromptBar } = require('./promptBar');
const { createSessionManager } = require('./sessionManager');
const { createSidebarProvider } = require('./sidebarProvider');
const { StatusBarHud } = require('./statusBarHud');
const { SECRET_ONLINE_API_KEY, createDashboardController } = require('./webviewPanel');

const { analyzeEntries } = analyzer;
const { SUPPORTED_QUESTIONS, askCoach } = coach;
const {
  applyCompoundChanges,
  formatLessonForApproval,
  previewBehaviorAgentsSync,
  previewCompoundChanges,
  suggestLessonFromPattern,
} = compounder;
const { DEFAULT_CONFIG, resolveConfig } = configMod;
const { exportReportBundle } = exportMod;
const {
  appendEnrichmentUpdate,
  getGlobalStoreDir,
  getTelemetryPaths,
  mirrorWorkspaceEventToGlobalStore,
  readEntries,
  readRawTelemetryRecords,
  syncWorkspaceToGlobalStore,
} = telemetry;

const activeRedactors = new Set();
const activeDisposables = new Set();
const activeAutopilotRunners = new Set();

const MAIN_FOLDER_PERMISSIONS_KEY = 'vibelog.mainFolderPermissions';
const MAIN_FOLDER_GITIGNORE_ASKED_KEY = 'vibelog.mainFolderGitignoreAsked';

const USER_SETTING_KEYS = {
  capture: ['mcpEnabled', 'autoCaptureEnabled'],
  storage: ['globalStoreEnabled'],
  online: ['enabled', 'allowPluginLookup', 'allowAiCoach', 'aiEndpoint'],
  scoring: [
    'worked',
    'partly',
    'failed',
    'retryPenalty',
    'errorFixedBonusPerError',
    'errorFixedCap',
    'errorAddedPenaltyPerError',
    'errorAddedCap',
  ],
  detectors: [
    'retryJaccardThreshold',
    'retryWindowMinutes',
    'retryPrefixChars',
    'vaguePromptChars',
  ],
  analytics: [
    'rollingWindowDays',
    'minWindowEntries',
    'alertDropThreshold',
    'minLessonsEntriesPerSide',
  ],
  redaction: ['customPatterns', 'workerTimeoutMs'],
  ui: ['theme', 'customAccentHex', 'density'],
  autopilot: ['enabled', 'stages'],
  style: ['tone', 'detail', 'focus'],
  rules: ['autoStartOnEdit', 'autoCompoundPrompt'],
  ux: ['autoDetectCommit', 'idlePromptMinutes', 'hudEnabled'],
  notepad: ['filePath'],
  reports: ['visibleDir', 'autoOpenToast'],
};

function getPrimaryWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

/**
 * Extracts ONLY user/application-scoped settings from VS Code configuration
 * (`inspect(...).globalValue`), ensuring workspace `.vscode/settings.json`
 * cannot sneak in capture opt-ins or bypass `.vibelog/config.json` precedence.
 */
function readUserSettingsFromVscode() {
  const cfg = vscode.workspace.getConfiguration('vibelog');
  const userSettings = {};

  for (const [section, keys] of Object.entries(USER_SETTING_KEYS)) {
    const sectionObj = {};
    for (const key of keys) {
      const inspected = cfg.inspect(`${section}.${key}`);
      if (inspected && inspected.globalValue !== undefined) {
        sectionObj[key] = inspected.globalValue;
      }
    }
    if (Object.keys(sectionObj).length > 0) {
      userSettings[section] = sectionObj;
    }
  }

  return userSettings;
}

function detectIde() {
  const appName = (vscode.env && vscode.env.appName ? vscode.env.appName : '').toLowerCase();
  if (appName.includes('antigravity')) {
    return 'antigravity';
  }
  if (appName.includes('visual studio code') || appName.includes('vscode')) {
    return 'vscode';
  }
  return null;
}

async function appendVibelogToGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let existing = '';
  try {
    existing = await fs.readFile(gitignorePath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === '.vibelog' || l === '.vibelog/' || l === '/.vibelog' || l === '/.vibelog/')) {
    return false;
  }
  const needsNewline = existing.length > 0 && !existing.endsWith('\n');
  const addition = `${needsNewline ? '\n' : ''}.vibelog/\n`;
  await fs.writeFile(gitignorePath, existing + addition, 'utf8');
  return true;
}

function normalizeWorkspaceKey(workspaceRoot) {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function appendHubToGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let existing = '';
  try {
    existing = await fs.readFile(gitignorePath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const candidates = ['.vibelog/', 'vibelog-data/', 'VIBELOG.html'].filter(
    (item) => !existingLines.has(item) && !existingLines.has(item.replace(/\/$/, ''))
  );
  if (candidates.length === 0) {
    return false;
  }
  const needsNewline = existing.length > 0 && !existing.endsWith('\n');
  const addition = `${needsNewline ? '\n' : ''}${candidates.join('\n')}\n`;
  await fs.writeFile(gitignorePath, existing + addition, 'utf8');
  return true;
}

async function ensureMainFolderPermission(context, workspaceRoot, vsc = vscode) {
  if (!workspaceRoot || vsc.workspace?.isTrusted !== true) {
    return { allowed: false, useHiddenFallback: false, choice: 'untrusted' };
  }
  const key = normalizeWorkspaceKey(workspaceRoot);
  const store = context?.globalState?.get?.(MAIN_FOLDER_PERMISSIONS_KEY, {}) || {};
  const existing = store[key];
  if (existing && existing.choice === 'allow') {
    return { allowed: true, useHiddenFallback: false, choice: 'allow' };
  }
  if (existing && existing.choice === 'hidden') {
    return { allowed: false, useHiddenFallback: true, choice: 'hidden' };
  }

  const folderName = path.basename(path.resolve(workspaceRoot)) || workspaceRoot;
  const choice = await vsc.window.showInformationMessage(
    `Allow VibeLog to create VIBELOG.html and vibelog-data/ in "${folderName}" so your Knowledge Graph, Project X-Ray, Search, and Reports are stored in one easy-to-find place?`,
    'Allow (Recommended)',
    'Hidden .vibelog/ Only',
    'Cancel'
  );

  if (choice === 'Allow (Recommended)') {
    const nextStore = {
      ...store,
      [key]: { choice: 'allow', updatedAt: new Date().toISOString() },
    };
    await context?.globalState?.update?.(MAIN_FOLDER_PERMISSIONS_KEY, nextStore);

    const askedStore = context?.globalState?.get?.(MAIN_FOLDER_GITIGNORE_ASKED_KEY, {}) || {};
    if (!askedStore[key]) {
      const hasGit = await fs
        .stat(path.join(workspaceRoot, '.git'))
        .then(() => true)
        .catch(() => false);
      if (hasGit) {
        const giChoice = await vsc.window.showInformationMessage(
          'Add VIBELOG.html, vibelog-data/, and .vibelog/ to .gitignore?',
          'Add to .gitignore',
          'Keep Tracked'
        );
        if (giChoice === 'Add to .gitignore') {
          await appendHubToGitignore(workspaceRoot).catch(() => {});
        }
      }
      await context?.globalState?.update?.(MAIN_FOLDER_GITIGNORE_ASKED_KEY, {
        ...askedStore,
        [key]: true,
      });
    }

    return { allowed: true, useHiddenFallback: false, choice: 'allow' };
  }

  if (choice === 'Hidden .vibelog/ Only') {
    const nextStore = {
      ...store,
      [key]: { choice: 'hidden', updatedAt: new Date().toISOString() },
    };
    await context?.globalState?.update?.(MAIN_FOLDER_PERMISSIONS_KEY, nextStore);
    return { allowed: false, useHiddenFallback: true, choice: 'hidden' };
  }

  return { allowed: false, useHiddenFallback: false, choice: 'cancel' };
}

function activate(context, options = {}) {
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawn;
  const hostPlatform = typeof options.platform === 'string' ? options.platform : process.platform;
  const configuredGlobalStoreDir =
    typeof options.globalStoreDir === 'string'
      ? options.globalStoreDir || null
      : getGlobalStoreDir();
  const outputChannel = vscode.window.createOutputChannel('VibeLog');
  const clock = createClock();

  let currentResolved = resolveConfig({
    workspaceRoot: getPrimaryWorkspaceRoot(),
    isTrusted: vscode.workspace.isTrusted,
    userSettings: readUserSettingsFromVscode(),
  });

  function getActiveGlobalStoreDir() {
    return currentResolved?.config?.storage?.globalStoreEnabled !== false
      ? configuredGlobalStoreDir
      : null;
  }

  function getActiveVisibleReportsDir() {
    const customUserDir = currentResolved?.config?.reports?.visibleDir;
    if (typeof customUserDir === 'string' && customUserDir.trim()) {
      return resolveVisibleReportsDir(currentResolved.config);
    }
    if (typeof options.visibleReportsDir === 'string' && options.visibleReportsDir.trim()) {
      return path.resolve(options.visibleReportsDir.trim());
    }
    return resolveVisibleReportsDir(currentResolved.config);
  }

  const redactor = createRedactor({
    customPatterns: currentResolved.config.redaction.customPatterns,
    workerTimeoutMs: currentResolved.config.redaction.workerTimeoutMs,
  });
  activeRedactors.add(redactor);

  let cachedLastScore = null;
  let cachedUserLevel = LEVELS.CASUAL;
  let statusBarHud = null;
  let promptBar = null;
  let autopilotRunner = null;

  function resolveAutopilotProfilePath() {
    const base = getActiveGlobalStoreDir() || getGlobalStoreDir();
    return path.join(base, 'autopilot-profile.json');
  }

  async function readWorkspaceLessonsText(workspaceRoot) {
    if (!workspaceRoot) return '';
    for (const rel of ['docs/ENGINEERING_LESSONS.md', '.vibelog/LESSONS.md']) {
      try {
        return await fs.readFile(path.join(workspaceRoot, rel), 'utf8');
      } catch {
        // continue to next candidate
      }
    }
    return '';
  }

  function computeMistakeLabReports({ entries = [], projectXray = null, graph = null } = {}) {
    const cfg = currentResolved.config;
    const organizedChats = organizeChatSessions(entries, { config: cfg });
    const gapReport = analyzeProjectGaps({
      entries,
      projectXray,
      graph,
      config: cfg,
    });
    const behaviorProfile = learnUserBehaviors({
      entries,
      organizedChats,
      gapReport,
      graph,
      config: cfg,
    });
    return { organizedChats, gapReport, behaviorProfile };
  }

  async function collectWorkspaceHubState({
    workspaceRoot = getPrimaryWorkspaceRoot(),
    entries: passedEntries = null,
    syncHub = false,
    permissionOverride = null,
  } = {}) {
    if (!workspaceRoot || vscode.workspace.isTrusted !== true) {
      return null;
    }

    const entries = Array.isArray(passedEntries)
      ? passedEntries
      : await readEntries(workspaceRoot).catch(() => []);
    const lessonsText = await readWorkspaceLessonsText(workspaceRoot);
    const readSmallOptional = async (relPath) => {
      try {
        const target = assertPathInsideDir(path.resolve(workspaceRoot), path.resolve(workspaceRoot, relPath));
        const st = await fs.stat(target);
        if (st.size > 262144) return '';
        return await fs.readFile(target, 'utf8');
      } catch {
        return '';
      }
    };
    const [gitLogText, gitSummary, installedPlugins, goalText, pkgRaw, readmeText] = await Promise.all([
      collectGitHistoryLog(workspaceRoot, { isTrusted: true }).catch(() => ''),
      collectGitJourneySnapshot(workspaceRoot, { isTrusted: true }).catch(() => null),
      Promise.resolve(inspectInstalledPlugins({ vscodeApi: vscode, isTrusted: true })),
      readSmallOptional('.vibelog/GOAL.md'),
      readSmallOptional('package.json'),
      readSmallOptional('README.md'),
    ]);
    let packageJson = null;
    if (pkgRaw) {
      try {
        packageJson = JSON.parse(pkgRaw);
      } catch {
        packageJson = null;
      }
    }
    const currentDiagnostics = collectAllWorkspaceDiagnostics(workspaceRoot);

    const cachePath = path.join(getTelemetryPaths(workspaceRoot).vibelogDir, 'plugin-cache.json');
    const cache = await loadPluginCache(cachePath).catch(() => ({ plugins: {} }));
    const pluginReport = buildPluginIntelligenceReport({
      installedPlugins,
      entries,
      cachedOnlineMeta: cache.plugins || {},
    });

    const projectXray = await scanCompletedProject({
      workspaceRoot,
      gitLogText,
      currentDiagnostics,
      entries,
      pluginReport,
      clock,
    });

    const graph = buildKnowledgeGraph({
      projectXray,
      entries,
      pluginReport,
      lessonsText,
      clock,
    });

    const { organizedChats, gapReport, behaviorProfile } = computeMistakeLabReports({
      entries,
      projectXray,
      graph,
    });

    const analysis = analyzeEntries(entries, currentResolved.config);
    const projectJourney = analyzeProjectJourney({
      workspaceFiles: projectXray.scannedFiles || [],
      gitSummary,
      entries,
      analysis,
      projectXray,
      packageJson,
      readmeText,
      goalText,
      clock,
    });

    const searchIndex = buildSearchIndex({
      projectXray,
      graph,
      entries,
      pluginReport,
      lessonsText,
      organizedChats,
      gapReport,
      behaviorProfile,
    });

    const hubState = {
      projectXray,
      graph,
      searchIndex,
      pluginReport,
      organizedChats,
      gapReport,
      behaviorProfile,
      projectJourney,
      coachHistory: null,
    };
    latestHubContext = hubState;
    sidebarProvider?.refresh?.();

    if (syncHub) {
      const store = context?.globalState?.get?.(MAIN_FOLDER_PERMISSIONS_KEY, {}) || {};
      const stored = store[normalizeWorkspaceKey(workspaceRoot)];
      const perm =
        permissionOverride ||
        (stored?.choice === 'allow'
          ? { allowed: true, useHiddenFallback: false }
          : stored?.choice === 'hidden'
            ? { allowed: false, useHiddenFallback: true }
            : { allowed: false, useHiddenFallback: false });

      if (perm.allowed || perm.useHiddenFallback) {
        const visibleDir = getActiveVisibleReportsDir();
        const savedReportsIndex = await readReportsIndex(visibleDir).catch(() => null);
        const apStatus = autopilotRunner ? autopilotRunner.getStatus() : null;
        const apProfile = autopilotRunner ? autopilotRunner.getProfile() : null;
        await syncMasterHub({
          workspaceRoot,
          permissionGranted: perm.allowed,
          useHiddenFallback: perm.useHiddenFallback,
          projectXray,
          graph,
          analysis,
          entries,
          pluginReport,
          organizedChats,
          gapReport,
          behaviorProfile,
          projectJourney,
          savedReportsIndex,
          onlineStatus: {
            enabled: currentResolved.config.online?.enabled === true,
            allowPluginLookup: currentResolved.config.online?.allowPluginLookup === true,
            allowAiCoach: currentResolved.config.online?.allowAiCoach === true,
            cachedCount: Object.keys(cache.plugins || {}).length,
          },
          config: currentResolved.config,
          autopilotStatus: apStatus,
          autopilotProfile: apProfile,
          searchIndex,
          clock,
          redactor,
        });
      }
    }

    return hubState;
  }

  function mapErrorToFriendly(err, fallbackCode = ERROR_CODES.TELEMETRY_WRITE_FAILED) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    const msg = err && typeof err.message === 'string' ? err.message : '';
    if (code === 'NO_ACTIVE_SESSION' || /no active vibelog session/i.test(msg)) {
      return getErrorMessage(ERROR_CODES.NO_ACTIVE_SESSION);
    }
    if (code === 'SESSION_ALREADY_ACTIVE') {
      return getErrorMessage(ERROR_CODES.SESSION_ALREADY_ACTIVE);
    }
    if (code === 'VIBELOG_REDACTION_FAILED') {
      return /timed out/i.test(msg)
        ? getErrorMessage(ERROR_CODES.REDACTION_TIMEOUT)
        : /crashed|terminated|exited/i.test(msg)
          ? getErrorMessage(ERROR_CODES.WORKER_CRASHED)
          : getErrorMessage(ERROR_CODES.REDACTION_FAILED);
    }
    if (code === 'VIBELOG_LOCK_TIMEOUT') {
      return getErrorMessage(ERROR_CODES.LOCK_TIMEOUT);
    }
    if (/untrusted/i.test(msg)) {
      return getErrorMessage(ERROR_CODES.WORKSPACE_UNTRUSTED);
    }
    return getErrorMessage(fallbackCode);
  }

  async function showFriendlyError(err, fallbackCode, retryFn = null) {
    outputChannel.appendLine(`[error:${fallbackCode}] ${err?.stack || err?.message || String(err)}`);
    const friendly = mapErrorToFriendly(err, fallbackCode);
    const buttons = retryFn && friendly.canRetry ? ['View Fix Steps', 'Retry'] : ['View Fix Steps'];
    const picked = await vscode.window.showErrorMessage(friendly.title, ...buttons);
    if (picked === 'View Fix Steps') {
      outputChannel.appendLine(`[fix-steps] ${friendly.title}: ${friendly.body}`);
      friendly.steps.forEach((step, idx) => {
        outputChannel.appendLine(`  ${idx + 1}. ${step}`);
      });
      outputChannel.show(true);
    } else if (picked === 'Retry' && typeof retryFn === 'function') {
      await retryFn();
    }
  }

  async function refreshAfterTelemetryChange() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    let entries = workspaceRoot ? await readEntries(workspaceRoot).catch(() => []) : [];
    if (entries.length === 0) {
      const globalDir = getActiveGlobalStoreDir();
      if (globalDir) {
        entries = await readEntries(globalDir).catch(() => []);
      }
    }
    if (entries.length > 0) {
      cachedUserLevel = getUserLevel(entries.length).level;
      const scored = entries.filter((e) => typeof e.score === 'number' && Number.isFinite(e.score));
      cachedLastScore = scored.length > 0 ? scored[scored.length - 1].score : null;
    } else {
      cachedUserLevel = LEVELS.CASUAL;
      cachedLastScore = null;
    }
    if (statusBarHud) {
      await statusBarHud.refresh().catch(() => {});
    }
  }

  async function mirrorEventToNotepad(payload = {}) {
    if (vscode.workspace.isTrusted !== true) {
      return { written: false, skipped: true, reason: 'untrusted' };
    }
    const targetPath = currentResolved?.config?.notepad?.filePath;
    if (!targetPath) {
      return { written: false, skipped: true, reason: 'not_configured' };
    }

    const workspaceRoot = payload.workspaceRoot || getPrimaryWorkspaceRoot();
    let entry = payload.entry && typeof payload.entry === 'object' ? { ...payload.entry } : {};
    if (
      workspaceRoot &&
      entry.entry_id &&
      (!entry.prompt || !entry.workspace_name || entry.git === undefined || entry.diagnostics === undefined)
    ) {
      const replayed = await readEntries(workspaceRoot).catch(() => []);
      const full = replayed.find((e) => e.entry_id === entry.entry_id);
      if (full) {
        entry = {
          ...full,
          ...entry,
          prompt: entry.prompt || full.prompt,
          output: entry.output !== undefined ? entry.output : full.output,
          workspace_name: entry.workspace_name || full.workspace_name || path.basename(workspaceRoot),
          git: entry.git || full.git,
          diagnostics: entry.diagnostics || full.diagnostics,
          rating: entry.rating !== undefined ? entry.rating : full.rating,
          score: entry.score !== undefined ? entry.score : full.score,
        };
      }
    }
    if (!entry.workspace_name && workspaceRoot) {
      entry.workspace_name = path.basename(workspaceRoot);
    }

    try {
      return await appendToNotepadMirror({
        ...payload,
        filePath: targetPath,
        entry,
        redactor,
        clock,
      });
    } catch (err) {
      outputChannel.appendLine(`[notepad-error] ${err.message}`);
      return { written: false, error: err.message };
    }
  }

  async function mirrorEventToGlobalStore(payload = {}) {
    if (vscode.workspace.isTrusted !== true) {
      return { written: false, skipped: true, reason: 'untrusted' };
    }
    const globalDir = getActiveGlobalStoreDir();
    if (!globalDir) {
      return { written: false, skipped: true, reason: 'disabled' };
    }
    const workspaceRoot = payload.workspaceRoot || getPrimaryWorkspaceRoot();
    try {
      return await mirrorWorkspaceEventToGlobalStore(globalDir, workspaceRoot, payload);
    } catch (err) {
      outputChannel.appendLine(`[global-store-error] ${err.message}`);
      return { written: false, error: err.message };
    }
  }

  async function handleMirrorEvent(payload = {}) {
    await mirrorEventToNotepad(payload);
    await mirrorEventToGlobalStore(payload);
  }

  const sessionManager = createSessionManager({
    workspaceState: context.workspaceState,
    redactor,
    clock,
    captureGitStart,
    captureGitEnd,
    collectDiagnosticsSnapshot,
    detectIde,
    getWorkspaceRoot: getPrimaryWorkspaceRoot,
    getWorkspaceName: () => vscode.workspace.workspaceFolders?.[0]?.name || null,
    getIsTrusted: () => vscode.workspace.isTrusted === true,
    getConfig: () => currentResolved.config,
    getActiveEditorContext: () => ({
      activeFile: vscode.window.activeTextEditor?.document.uri.fsPath || null,
      language: vscode.window.activeTextEditor?.document.languageId || null,
    }),
    getActivePluginIds: () =>
      getActiveThirdPartyPluginIds({
        vscodeApi: vscode,
        isTrusted: vscode.workspace.isTrusted === true,
      }),
    onSessionChanged: () => {
      refreshAfterTelemetryChange().catch(() => {});
    },
    onMirrorEvent: handleMirrorEvent,
    vscodeApi: vscode,
  });

  async function updateUserSettingsInVscode(updates = {}) {
    const cfg = vscode.workspace.getConfiguration('vibelog');
    const globalTarget = vscode.ConfigurationTarget ? vscode.ConfigurationTarget.Global : true;
    for (const [section, keys] of Object.entries(USER_SETTING_KEYS)) {
      const sectionPatch = updates[section];
      if (!sectionPatch || typeof sectionPatch !== 'object') continue;
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(sectionPatch, key)) {
          await cfg.update(`${section}.${key}`, sectionPatch[key], globalTarget);
        }
      }
    }
  }

  async function runSetOnlineApiKey() {
    if (!context.secrets || typeof context.secrets.store !== 'function') {
      vscode.window.showWarningMessage('VibeLog: SecretStorage is unavailable in this host.');
      return;
    }
    const rawKey = await vscode.window.showInputBox({
      title: 'VibeLog: Online AI Deep Coach API Key',
      prompt:
        'Enter your API key (stored encrypted in OS SecretStorage — never written to settings.json or workspace logs). Leave empty to clear.',
      password: true,
      ignoreFocusOut: true,
    });
    if (rawKey === undefined) {
      return;
    }
    const trimmed = rawKey.trim();
    if (!trimmed) {
      if (typeof context.secrets.delete === 'function') {
        await context.secrets.delete(SECRET_ONLINE_API_KEY);
      } else {
        await context.secrets.store(SECRET_ONLINE_API_KEY, '');
      }
      vscode.window.showInformationMessage('VibeLog: Cleared Online AI key from SecretStorage.');
      await dashboardController.refreshIfOpen().catch(() => {});
      return;
    }
    await context.secrets.store(SECRET_ONLINE_API_KEY, trimmed);
    vscode.window.showInformationMessage(
      'VibeLog: Online AI API key saved securely in OS SecretStorage.'
    );
    await dashboardController.refreshIfOpen().catch(() => {});
  }

  async function runRefreshOnlinePluginInfo() {
    refreshConfig(false);
    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage(
        'VibeLog cannot scan extensions or write plugin cache in an untrusted workspace.'
      );
      return;
    }
    if (!currentResolved.config.online?.enabled || !currentResolved.config.online?.allowPluginLookup) {
      vscode.window.showWarningMessage(
        'Enable User Settings "vibelog.online.enabled": true and "vibelog.online.allowPluginLookup": true first.'
      );
      return;
    }
    const plugins = inspectInstalledPlugins({ vscodeApi: vscode, isTrusted: true });
    const cacheBase = getPrimaryWorkspaceRoot() || getActiveGlobalStoreDir();
    const cachePath = cacheBase
      ? path.join(getTelemetryPaths(cacheBase).vibelogDir, 'plugin-cache.json')
      : null;
    const res = await fetchOpenVsxMetadata(
      plugins.map((p) => p.id),
      {
        onlineEnabled: true,
        allowPluginLookup: true,
        cachePath,
        clock,
        fetchFn: options.fetchFn,
      }
    );
    vscode.window.showInformationMessage(
      `VibeLog: Enriched ${Object.keys(res.plugins).length} plugin(s) from Open VSX.`
    );
    await dashboardController.refreshIfOpen().catch(() => {});
  }

  const dashboardController = createDashboardController({
    getWorkspaceRoot: getPrimaryWorkspaceRoot,
    getGlobalStoreDir: getActiveGlobalStoreDir,
    getVisibleReportsDir: getActiveVisibleReportsDir,
    getResolvedConfig: () => currentResolved,
    outputChannel,
    clock,
    onMirrorEvent: handleMirrorEvent,
    inspectPluginsFn: () =>
      inspectInstalledPlugins({
        vscodeApi: vscode,
        isTrusted: vscode.workspace.isTrusted === true,
      }),
    secretStorage: context.secrets || null,
    updateUserSettingsFn: updateUserSettingsInVscode,
    onConfigUpdated: () => {
      refreshConfig(false);
      sessionManager.syncMonitors();
      if (autopilotRunner) {
        autopilotRunner.syncWatchers();
      }
      if (statusBarHud) {
        statusBarHud.refresh().catch(() => {});
      }
      sidebarProvider?.refresh?.();
    },
    onChooseNotepadFile: () => runChooseNotepadFile(),
    onSetOnlineApiKey: runSetOnlineApiKey,
    onToggleOnlineMode: () => runToggleOnlineMode(),
    onChooseReportsFolder: () => runChooseReportsFolder(),
    onOpenReportsFolder: () => runOpenReportsFolder(),
    onOpenReportFile: (fp) => runOpenReportFile(fp),
    onRevealReportFile: (fp) => runRevealReportFile(fp),
    onReportExported: (info) => mirrorExportToVisibleHub(info),
    collectHubContextFn: collectWorkspaceHubState,
    onSaveAutopilotProfile: async (profileInput) => {
      if (autopilotRunner) {
        return autopilotRunner.updateProfile(profileInput);
      }
      return saveAutopilotProfile(profileInput, {
        profilePath: resolveAutopilotProfilePath(),
        redactor,
      });
    },
    onToggleAutopilot: () => runToggleAutopilot(),
    onStartLiveAutopilot: async () => {
      await updateUserSettingsInVscode({ autopilot: { enabled: true } });
      if (autopilotRunner) {
        const curr = autopilotRunner.getProfile();
        await autopilotRunner.updateProfile({ ...curr, configured: true });
        autopilotRunner.setPaused(false);
      }
      refreshConfig(false);
      await dashboardController.openDashboard({ initialTab: 'setup' });
      if (statusBarHud) await statusBarHud.refresh().catch(() => {});
    },
    getAutopilotStateFn: () =>
      autopilotRunner
        ? { profile: autopilotRunner.getProfile(), status: autopilotRunner.getStatus() }
        : null,
    onSyncBehaviorAgents: (wsRoot) => runSyncBehaviorToAgents(wsRoot),
    redactor,
    fetchFn: options.fetchFn || null,
  });

  let latestHubContext = null;
  let enrichmentBusy = false;
  let enrichmentTimer = null;
  let telemetryWatcher = null;
  const attemptedEnrichIds = new Set();

  const sidebarProvider = createSidebarProvider({
    vscodeApi: vscode,
    getConfig: () => currentResolved.config,
    getIsTrusted: () => vscode.workspace.isTrusted === true,
    getWorkspaceRoot: getPrimaryWorkspaceRoot,
    getHubContext: () => latestHubContext,
    getVisibleReportsDir: getActiveVisibleReportsDir,
  });

  async function resolveAllowedReportTarget(rawFilePath) {
    if (typeof rawFilePath !== 'string' || !rawFilePath.trim() || /[\0\r\n]/.test(rawFilePath)) {
      throw new Error('Invalid report path.');
    }
    const candidate = path.resolve(rawFilePath.trim());
    const realTarget = await fs.realpath(candidate);
    const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;

    const visibleDir = getActiveVisibleReportsDir();
    const workspaceRoot = getPrimaryWorkspaceRoot();
    const allowedRoots = [visibleDir];
    if (workspaceRoot) {
      allowedRoots.push(path.join(workspaceRoot, '.vibelog'));
    }

    for (const rootDir of allowedRoots) {
      try {
        const realRoot = await fs.realpath(path.resolve(rootDir));
        const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
        const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : `${cmpRoot}${path.sep}`;
        if (cmpTarget === cmpRoot || cmpTarget.startsWith(prefix)) {
          return realTarget;
        }
      } catch {
        // root directory may not exist yet
      }
    }

    throw new Error('Blocked opening path outside VibeLog Visible Reports Hub or .vibelog.');
  }

  async function runOpenReportsFolder() {
    refreshConfig(false);
    const visibleDir = getActiveVisibleReportsDir();
    await fs.mkdir(visibleDir, { recursive: true });
    if (typeof vscode.env?.openExternal === 'function' && typeof vscode.Uri?.file === 'function') {
      await vscode.env.openExternal(vscode.Uri.file(visibleDir));
    }
    return visibleDir;
  }

  async function runChooseReportsFolder() {
    if (typeof vscode.window?.showOpenDialog !== 'function') {
      vscode.window.showWarningMessage('VibeLog: Folder picker API is unavailable.');
      return null;
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Use as VibeLog Visible Reports Folder',
    });
    const nextDir = picked && picked[0] && picked[0].fsPath ? picked[0].fsPath : null;
    if (!nextDir) return null;
    const validation = resolveConfig({
      isTrusted: true,
      userSettings: { reports: { visibleDir: nextDir } },
    });
    if (validation.warnings.length > 0 || !validation.config.reports?.visibleDir) {
      vscode.window.showWarningMessage(
        validation.warnings[0] || 'Selected Reports folder must be a local absolute directory.'
      );
      return null;
    }
    await updateUserSettingsInVscode({ reports: { visibleDir: validation.config.reports.visibleDir } });
    refreshConfig(false);
    sidebarProvider.refresh();
    await dashboardController.refreshIfOpen().catch(() => {});
    vscode.window.showInformationMessage(`VibeLog Visible Reports Folder set to ${nextDir}`);
    return nextDir;
  }

  async function runOpenReportFile(filePath) {
    const safeTarget = await resolveAllowedReportTarget(filePath);
    if (typeof vscode.env?.openExternal === 'function' && typeof vscode.Uri?.file === 'function') {
      await vscode.env.openExternal(vscode.Uri.file(safeTarget));
    }
    return safeTarget;
  }

  async function runRevealReportFile(filePath) {
    const safeTarget = await resolveAllowedReportTarget(filePath);
    if (typeof vscode.commands?.executeCommand === 'function' && typeof vscode.Uri?.file === 'function') {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(safeTarget));
    } else if (typeof vscode.env?.openExternal === 'function' && typeof vscode.Uri?.file === 'function') {
      await vscode.env.openExternal(vscode.Uri.file(path.dirname(safeTarget)));
    }
    return safeTarget;
  }

  async function runToggleOnlineMode() {
    refreshConfig(false);
    const nextEnabled = !(currentResolved.config.online?.enabled === true);
    await updateUserSettingsInVscode({ online: { enabled: nextEnabled } });
    refreshConfig(false);
    sidebarProvider.refresh();
    await dashboardController.refreshIfOpen().catch(() => {});
    vscode.window.showInformationMessage(
      nextEnabled
        ? 'VibeLog switched to Online Enhanced Mode (opt-in features unlocked).'
        : 'VibeLog switched to Offline Mode (100% local, zero network calls).'
    );
    return { enabled: nextEnabled };
  }

  async function mirrorExportToVisibleHub({ projectName, type, ext = null, content }) {
    refreshConfig(false);
    const visibleDir = getActiveVisibleReportsDir();
    const saved = await saveReportToVisibleHub({
      visibleDir,
      projectName: projectName || path.basename(getPrimaryWorkspaceRoot() || 'Workspace'),
      type,
      ext,
      content,
      redactor,
      clock,
    });
    sidebarProvider.refresh();
    if (currentResolved.config.reports?.autoOpenToast !== false) {
      void Promise.resolve(
        vscode.window.showInformationMessage(
          `VibeLog: Saved ${saved.record.fileName} to ${saved.visibleDir}`,
          'Open File',
          'Open Reports Folder'
        )
      )
        .then((choice) => {
          if (choice === 'Open File') {
            void runOpenReportFile(saved.record.filePath).catch(() => {});
          } else if (choice === 'Open Reports Folder') {
            void runOpenReportsFolder().catch(() => {});
          }
        })
        .catch(() => {});
    }
    return saved;
  }

  async function runLiveEnrichmentScan() {
    if (enrichmentBusy || vscode.workspace.isTrusted !== true) {
      return 0;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      return 0;
    }
    enrichmentBusy = true;
    try {
      const { telemetryPath } = getTelemetryPaths(workspaceRoot);
      const rawRecords = await readRawTelemetryRecords(telemetryPath).catch(() => []);
      if (rawRecords.length === 0) return 0;

      const enrichedIds = new Set(
        rawRecords.filter((r) => r.event_type === 'enrichment').map((r) => r.entry_id)
      );
      const entries = await readEntries(workspaceRoot).catch(() => []);
      const targets = entries
        .filter((e) => {
          if (!e || e.capture_source !== 'mcp') return false;
          if (enrichedIds.has(e.entry_id) || attemptedEnrichIds.has(e.entry_id)) return false;
          const missingPlugins =
            !e.plugins?.active_plugins?.length && !e.plugins?.activated_in_session?.length;
          const missingFiles = !e.git?.files_touched?.length;
          const missingDiagAfter = !e.diagnostics?.after?.length;
          return missingPlugins || missingFiles || missingDiagAfter;
        })
        .slice(-10);

      if (targets.length === 0) return 0;

      const [activePlugins, gitEnd, diagAfter] = await Promise.all([
        Promise.resolve(getActiveThirdPartyPluginIds({ vscodeApi: vscode, isTrusted: true })),
        captureGitEnd(workspaceRoot, null, { isTrusted: true }).catch(() => null),
        Promise.resolve(collectDiagnosticsSnapshot(workspaceRoot)),
      ]);
      const diagDiff = diffDiagnosticSnapshots([], diagAfter, workspaceRoot);
      const activeDoc = vscode.window?.activeTextEditor?.document;
      const activeRelFile =
        activeDoc?.uri?.fsPath ? normalizeRelativePath(activeDoc.uri.fsPath, workspaceRoot) : null;
      const activeLang = activeDoc?.languageId || null;

      let count = 0;
      if (attemptedEnrichIds.size > 500) {
        attemptedEnrichIds.clear();
      }
      for (const entry of targets) {
        attemptedEnrichIds.add(entry.entry_id);
        const includeAddedCounts = entry.rating === 'failed' || entry.rating === 'partly';
        const res = await appendEnrichmentUpdate(
          workspaceRoot,
          entry.entry_id,
          {
            ...(activeRelFile ? { active_file: activeRelFile } : {}),
            ...(activeLang ? { language: activeLang } : {}),
            git: gitEnd
              ? {
                  branch: entry.git?.branch || gitEnd.branch,
                  files_touched: entry.git?.files_touched?.length
                    ? entry.git.files_touched
                    : gitEnd.files_touched,
                  lines_added: entry.git?.lines_added ?? gitEnd.lines_added,
                  lines_removed: entry.git?.lines_removed ?? gitEnd.lines_removed,
                }
              : undefined,
            diagnostics: {
              after: diagAfter,
              errors_fixed: entry.diagnostics?.errors_fixed || 0,
              errors_added:
                entry.diagnostics?.errors_added > 0
                  ? entry.diagnostics.errors_added
                  : includeAddedCounts
                    ? diagDiff.errors_added
                    : 0,
              error_codes_added:
                entry.diagnostics?.error_codes_added?.length > 0
                  ? entry.diagnostics.error_codes_added
                  : includeAddedCounts
                    ? diagDiff.error_codes_added
                    : [],
              diagnostic_sources_fixed: entry.diagnostics?.diagnostic_sources_fixed || {},
              diagnostic_sources_added:
                Object.keys(entry.diagnostics?.diagnostic_sources_added || {}).length > 0
                  ? entry.diagnostics.diagnostic_sources_added
                  : diagDiff.diagnostic_sources_added,
            },
            plugins: {
              active_plugins: activePlugins,
            },
          },
          { redactor, clock }
        ).catch((err) => {
          outputChannel.appendLine(`[enrichment-error] ${err?.message || String(err)}`);
          return null;
        });
        if (res && !res.skipped) {
          count += 1;
        }
      }

      if (count > 0) {
        await refreshAfterTelemetryChange().catch(() => {});
        await dashboardController.refreshIfOpen({ invalidateHubCache: true }).catch(() => {});
        sidebarProvider.refresh();
      }
      return count;
    } finally {
      enrichmentBusy = false;
    }
  }

  function syncTelemetryEnrichmentWatcher() {
    if (telemetryWatcher && typeof telemetryWatcher.dispose === 'function') {
      telemetryWatcher.dispose();
      telemetryWatcher = null;
    }
    if (enrichmentTimer) {
      clearTimeout(enrichmentTimer);
      enrichmentTimer = null;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (
      !workspaceRoot ||
      vscode.workspace.isTrusted !== true ||
      typeof vscode.workspace?.createFileSystemWatcher !== 'function'
    ) {
      return;
    }
    try {
      const pattern =
        typeof vscode.RelativePattern === 'function'
          ? new vscode.RelativePattern(path.join(workspaceRoot, '.vibelog'), 'telemetry.jsonl')
          : path.join(workspaceRoot, '.vibelog', 'telemetry.jsonl');
      const scheduleEnrich = () => {
        if (enrichmentTimer) clearTimeout(enrichmentTimer);
        enrichmentTimer = setTimeout(() => {
          enrichmentTimer = null;
          void runLiveEnrichmentScan().catch(() => {});
        }, 350);
        if (typeof enrichmentTimer.unref === 'function') enrichmentTimer.unref();
      };
      telemetryWatcher = vscode.workspace.createFileSystemWatcher(pattern);
      telemetryWatcher?.onDidChange?.(scheduleEnrich);
      telemetryWatcher?.onDidCreate?.(scheduleEnrich);
    } catch {
      // mock environment without file watcher
    }
  }

  statusBarHud = new StatusBarHud({
    sessionManager,
    telemetry,
    workspaceRootFn: getPrimaryWorkspaceRoot,
    globalStoreDirFn: getActiveGlobalStoreDir,
    isTrustedFn: () => vscode.workspace.isTrusted === true,
    getConfigFn: () => currentResolved.config,
    getAutopilotStatusFn: () => (autopilotRunner ? autopilotRunner.getStatus() : null),
    createAutopilotToggleItem: true,
    clock,
    vscodeApi: vscode,
  });

  autopilotRunner = createAutopilotRunner({
    vscodeApi: vscode,
    sessionManager,
    outputChannel,
    getConfig: () => currentResolved.config,
    getIsTrusted: () => vscode.workspace.isTrusted === true,
    getWorkspaceRoot: getPrimaryWorkspaceRoot,
    getProfilePath: resolveAutopilotProfilePath,
    redactor,
    onStatusChanged: () => {
      if (statusBarHud) {
        statusBarHud.refresh().catch(() => {});
      }
    },
    onRunCycle: () => ({
      capture: async () => ({ capturedAt: clock.nowIso() }),
      redact: async () => ({ failClosed: true }),
      analyze: async () => {
        const root = getPrimaryWorkspaceRoot();
        const entries = root ? await readEntries(root).catch(() => []) : [];
        return analyzeEntries(entries, currentResolved.config).summary;
      },
      coach: async () => ({ evaluatedAt: clock.nowIso() }),
      compound: async () => {
        const root = getPrimaryWorkspaceRoot();
        const entries = root ? await readEntries(root).catch(() => []) : [];
        return suggestLessonFromPattern(entries, currentResolved.config);
      },
      export: async () => {
        const root = getPrimaryWorkspaceRoot();
        if (!root) return { skipped: true };
        const hub = await collectWorkspaceHubState({ workspaceRoot: root, syncHub: true });
        if (hub) dashboardController.setHubContext(hub, root);
        return { synced: Boolean(hub) };
      },
    }),
  });
  activeAutopilotRunners.add(autopilotRunner);

  const actionRouter = new ActionRouter({
    sessionManager,
    telemetry,
    analyzer,
    coach,
    compounder,
    config: configMod,
    seed,
    exportMod,
    openDashboardFn: () => dashboardController.openDashboard(),
    outputChannel,
    workspaceRootFn: getPrimaryWorkspaceRoot,
    globalStoreDirFn: getActiveGlobalStoreDir,
    isTrustedFn: () => vscode.workspace.isTrusted === true,
    confirmFn: async (message) =>
      (await vscode.window.showInformationMessage(message, { modal: true }, 'Proceed')) === 'Proceed',
    getUserSettingsFn: readUserSettingsFromVscode,
    clock,
    redactor,
    onSessionChanged: () => {
      refreshAfterTelemetryChange().catch(() => {});
    },
    onMirrorEvent: handleMirrorEvent,
  });

  promptBar = new PromptBar({
    actionRouter,
    sessionManager,
    outputChannel,
    getUserLevelFn: async () => {
      await refreshAfterTelemetryChange().catch(() => {});
      return cachedUserLevel;
    },
    getLastScoreFn: () => cachedLastScore,
    vscodeApi: vscode,
  });

  function refreshConfig(notifyWarnings = true) {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    currentResolved = resolveConfig({
      workspaceRoot,
      isTrusted: vscode.workspace.isTrusted,
      userSettings: readUserSettingsFromVscode(),
    });
    redactor.updateConfig({
      customPatterns: currentResolved.config.redaction.customPatterns,
      workerTimeoutMs: currentResolved.config.redaction.workerTimeoutMs,
    });

    for (const warning of currentResolved.warnings) {
      outputChannel.appendLine(`[config] ${warning}`);
    }
    if (notifyWarnings && currentResolved.warnings.length > 0) {
      vscode.window.showWarningMessage(
        `VibeLog config notice (${currentResolved.warnings.length}): ${currentResolved.warnings[0]}`
      );
    }
    return currentResolved;
  }

  async function runProposeGitignore() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot modify .gitignore in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      'Add .vibelog/ to .gitignore so local logs and backups are not committed?',
      { modal: true },
      'Add .vibelog/ to .gitignore'
    );
    if (choice !== 'Add .vibelog/ to .gitignore') {
      return;
    }
    const added = await appendVibelogToGitignore(workspaceRoot);
    vscode.window.showInformationMessage(
      added
        ? 'VibeLog: Added .vibelog/ to .gitignore.'
        : 'VibeLog: .vibelog/ is already listed in .gitignore.'
    );
  }

  async function runScanLegacySecrets() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const { logPath } = getTelemetryPaths(workspaceRoot);
    let raw;
    try {
      raw = await fs.readFile(logPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        vscode.window.showInformationMessage('VibeLog: No .vibelog/log.txt file found.');
        return;
      }
      throw err;
    }

    const scan = scanTextForSecrets(raw);
    if (!scan.hasFindings) {
      vscode.window.showInformationMessage(
        'VibeLog: No built-in secret patterns detected in .vibelog/log.txt.'
      );
      return;
    }

    outputChannel.appendLine(
      `[secret-scan] Detected ${scan.findings.length} potential secret(s) in .vibelog/log.txt (read-only; file not modified).`
    );
    for (const f of scan.findings) {
      outputChannel.appendLine(`  line ${f.line}: ${f.type} (${f.preview})`);
    }

    const action = await vscode.window.showWarningMessage(
      `VibeLog detected ${scan.findings.length} potential secret(s) in legacy .vibelog/log.txt. Existing logs were NOT modified.`,
      'Propose .gitignore',
      'Show Details'
    );
    if (action === 'Propose .gitignore') {
      await runProposeGitignore();
    } else if (action === 'Show Details') {
      outputChannel.show(true);
    }
  }

  async function runMigrateLegacy() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot migrate workspace logs in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    refreshConfig(false);
    try {
      const result = await migrateLegacyLog(workspaceRoot, { redactor, clock });
      if (!result.foundLegacyLog) {
        vscode.window.showInformationMessage('VibeLog: No legacy .vibelog/log.txt found.');
        return;
      }
      outputChannel.appendLine(
        `[migration] Backup: ${result.backupDir}; migrated=${result.migratedCount}, skipped=${result.skippedCount}`
      );
      if (result.secretScan.hasFindings) {
        const msg = `VibeLog migrated ${result.migratedCount} entries (backup created) and detected ${result.secretScan.findings.length} potential secret(s) in legacy log.txt (redacted in telemetry.jsonl; log.txt left untouched).`;
        const actions = result.proposeGitignore ? ['Add .vibelog/ to .gitignore'] : [];
        const picked = await vscode.window.showWarningMessage(msg, ...actions);
        if (picked === 'Add .vibelog/ to .gitignore') {
          await runProposeGitignore();
        }
      } else {
        vscode.window.showInformationMessage(
          `VibeLog migration complete: ${result.migratedCount} migrated, ${result.skippedCount} already present. Backup saved.`
        );
      }
    } catch (err) {
      outputChannel.appendLine(`[migration-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog migration aborted safely: ${err.message}`);
    }
  }

  function runValidateConfig() {
    const resolved = refreshConfig(false);
    if (resolved.warnings.length === 0) {
      vscode.window.showInformationMessage(
        `VibeLog config valid (trusted=${resolved.capabilities.trusted}, ide=${detectIde() || 'null'}, theme=${resolved.config.ui.theme}).`
      );
    } else {
      outputChannel.show(true);
      vscode.window.showWarningMessage(
        `VibeLog config validated with ${resolved.warnings.length} warning(s). See VibeLog output.`
      );
    }
  }

  async function runChooseNotepadFile() {
    refreshConfig(false);
    const existingPath = currentResolved?.config?.notepad?.filePath;
    const defaultPath = existingPath || path.join(os.homedir(), 'Documents', 'VibeLog-Notepad.txt');
    const pickedUri = await vscode.window.showSaveDialog({
      title: 'Choose VibeLog Plain-Text Notepad Log File',
      saveLabel: 'Use for VibeLog Mirror',
      defaultUri: typeof vscode.Uri?.file === 'function' ? vscode.Uri.file(defaultPath) : undefined,
      filters: { 'Text Files': ['txt'] },
    });
    if (!pickedUri || !pickedUri.fsPath) {
      return;
    }

    const check = validateNotepadPath(pickedUri.fsPath);
    if (!check.valid || !check.enabled) {
      vscode.window.showWarningMessage(
        `VibeLog: Invalid Notepad file path (${check.reason || 'must be an absolute .txt file'}).`
      );
      return;
    }

    const cfg = vscode.workspace.getConfiguration('vibelog');
    const globalTarget = vscode.ConfigurationTarget ? vscode.ConfigurationTarget.Global : true;
    await cfg.update('notepad.filePath', check.value, globalTarget);
    refreshConfig(false);

    try {
      await ensureNotepadFile(check.value, { clock });
    } catch (err) {
      outputChannel.appendLine(`[notepad-init-error] ${err.message}`);
    }

    const action = await vscode.window.showInformationMessage(
      `VibeLog plain-text logs will mirror to: ${check.value}`,
      'Open in Notepad'
    );
    if (action === 'Open in Notepad') {
      await runOpenNotepadFile();
    }
  }

  async function runOpenNotepadFile() {
    let resolved = refreshConfig(false);
    let targetPath = resolved.config.notepad?.filePath || '';
    if (!targetPath) {
      const action = await vscode.window.showWarningMessage(
        'VibeLog: No Notepad .txt file is configured yet.',
        'Choose Notepad File'
      );
      if (action === 'Choose Notepad File') {
        await runChooseNotepadFile();
        resolved = refreshConfig(false);
        targetPath = resolved.config.notepad?.filePath || '';
      }
      if (!targetPath) {
        return;
      }
    }

    let ensured;
    try {
      ensured = await ensureNotepadFile(targetPath, { clock });
    } catch (err) {
      outputChannel.appendLine(`[notepad-open-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog could not prepare Notepad file: ${err.message}`);
      return;
    }

    if (hostPlatform === 'win32') {
      const child = spawnFn('notepad.exe', [ensured.filePath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
      if (child && typeof child.on === 'function') {
        child.on('error', (err) => {
          outputChannel.appendLine(`[notepad-open-error] ${err.message}`);
        });
      }
    } else {
      const targetDoc =
        typeof vscode.Uri?.file === 'function' ? vscode.Uri.file(ensured.filePath) : ensured.filePath;
      const doc = await vscode.workspace.openTextDocument(targetDoc);
      await vscode.window.showTextDocument(doc, { preview: false });
    }
  }

  async function runStartSession() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot start a session or snapshot git in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const prompt = await vscode.window.showInputBox({
      prompt: 'Enter task prompt for this VibeLog session',
      placeHolder: 'Describe what you are asking the assistant to do...',
    });
    if (prompt === undefined) {
      return;
    }
    const tagsRaw = await vscode.window.showInputBox({
      prompt: 'Optional comma-separated tags (leave empty for none)',
      placeHolder: 'auth, bugfix',
    });
    if (tagsRaw === undefined) {
      return;
    }
    const tags = tagsRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const activeEditor = vscode.window.activeTextEditor;
    const activeFile = activeEditor ? activeEditor.document.uri.fsPath : null;
    const language = activeEditor ? activeEditor.document.languageId : null;
    const wsName = vscode.workspace.workspaceFolders?.[0]?.name || null;

    try {
      const started = await sessionManager.startSession({
        workspaceRoot,
        workspaceName: wsName,
        isTrusted: vscode.workspace.isTrusted,
        prompt,
        tags,
        model: null,
        activeFile,
        language,
      });
      await refreshAfterTelemetryChange();
      vscode.window.showInformationMessage(`VibeLog session started (${started.entry_id}).`);
    } catch (err) {
      await showFriendlyError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  const triggeredPatterns = new Set();
  async function maybeSuggestPatternLesson() {
    const ws = getPrimaryWorkspaceRoot();
    if (!ws || !vscode.workspace.isTrusted) return;
    const entries = await readEntries(ws).catch(() => []);
    if (entries.length < 15) return;

    const analysis = analyzeEntries(entries, currentResolved.config);
    const retryCount = analysis.summary.retryCount;
    const vagueCount = analysis.summary.vagueCount;
    const topPareto = analysis.pareto.items[0];

    let pattern = null;
    if (retryCount >= 2 && !triggeredPatterns.has('retry_chain')) {
      const retried = analysis.entries.filter((e) => e.flags?.retry);
      pattern = {
        type: 'retry_chain',
        count: retryCount,
        sessionCount: entries.length,
        topFile: retried[0]?.active_file || retried[0]?.git?.files_touched?.[0] || null,
        exampleEntryIds: retried.slice(-4).map((e) => e.entry_id),
      };
    } else if (vagueCount >= 3 && !triggeredPatterns.has('vague_prompt')) {
      const vague = analysis.entries.filter((e) => e.flags?.vague);
      pattern = {
        type: 'vague_prompt',
        count: vagueCount,
        sessionCount: entries.length,
        vagueThreshold: currentResolved.config.detectors.vaguePromptChars,
        exampleEntryIds: vague.slice(-4).map((e) => e.entry_id),
      };
    } else if (topPareto && topPareto.entry_ids.length >= 3 && !triggeredPatterns.has('error_recurring')) {
      pattern = {
        type: 'error_recurring',
        count: topPareto.entry_ids.length,
        sessionCount: entries.length,
        topErrorCode: topPareto.category,
        exampleEntryIds: topPareto.entry_ids.slice(-4),
      };
    }

    if (!pattern) return;
    triggeredPatterns.add(pattern.type);
    const suggestion = suggestLessonFromPattern(pattern);
    await promptLessonApproval(context, suggestion, {
      workspaceRoot: ws,
      isTrusted: true,
      outputChannel,
      config: currentResolved.config,
      onSyncAgentsMd: () => runCompoundLessons(),
    });
  }

  async function runEndSession() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot end a session or write workspace logs in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    refreshConfig(false);
    const output = await vscode.window.showInputBox({
      prompt: 'Enter outcome summary for this VibeLog session',
      placeHolder: 'What changed or resulted?',
    });
    if (output === undefined) {
      return;
    }
    const pickedRating = await vscode.window.showQuickPick(
      ['worked', 'partly', 'failed', 'unrated'],
      { placeHolder: 'Rate this session outcome' }
    );
    if (!pickedRating) {
      return;
    }
    const rating = pickedRating === 'unrated' ? null : pickedRating;

    try {
      const priorEntries = await readEntries(workspaceRoot).catch(() => []);
      const ended = await sessionManager.endSession({
        workspaceRoot,
        isTrusted: vscode.workspace.isTrusted,
        config: currentResolved.config,
        output,
        rating,
      });
      const updatedEntries = await readEntries(workspaceRoot).catch(() => []);
      const milestone = getMilestoneMessage(priorEntries.length, updatedEntries.length);
      await refreshAfterTelemetryChange();
      vscode.window.showInformationMessage(
        `VibeLog session ended (${ended.entry_id}, score=${ended.score ?? 'unrated'}).`
      );
      if (milestone) {
        vscode.window.showInformationMessage(`VibeLog: ${milestone}`);
      }
      void maybeSuggestPatternLesson().catch(() => {});
    } catch (err) {
      await showFriendlyError(err, ERROR_CODES.NO_ACTIVE_SESSION);
    }
  }

  async function runAnalyzeWorkspace() {
    refreshConfig(false);
    const workspaceRoot = getPrimaryWorkspaceRoot();
    const globalDir = getActiveGlobalStoreDir();
    let entries = [];
    let warnings = [];
    if (workspaceRoot) {
      ({ entries, warnings } = await readEntries(workspaceRoot, { includeWarnings: true }));
    }
    if (entries.length === 0 && globalDir) {
      ({ entries, warnings } = await readEntries(globalDir, { includeWarnings: true }));
    } else if (!workspaceRoot && !globalDir) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    for (const w of warnings) {
      outputChannel.appendLine(`[telemetry] ${w}`);
    }
    const analysis = analyzeEntries(entries, currentResolved.config);
    outputChannel.appendLine(
      `[analysis] entries=${analysis.summary.totalEntries} scored=${analysis.summary.scoredEntries} mean=${analysis.summary.overallMeanScore !== null ? analysis.summary.overallMeanScore.toFixed(2) : 'n/a'} alert=${analysis.regressionAlert.triggered}`
    );
    outputChannel.show(true);
    if (analysis.regressionAlert.triggered) {
      vscode.window.showWarningMessage(
        `VibeLog Regression Alert: ${analysis.regressionAlert.reason}`
      );
    } else {
      vscode.window.showInformationMessage(
        `VibeLog analyzed ${analysis.summary.totalEntries} entries (mean score: ${analysis.summary.overallMeanScore !== null ? analysis.summary.overallMeanScore.toFixed(1) : 'n/a'}).`
      );
    }
  }

  async function runExportBundle() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot export workspace report bundles in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    await statusBarHud.setExportingState(true);
    try {
      const entries = await readEntries(workspaceRoot);
      const hub = await collectWorkspaceHubState({ workspaceRoot, entries, syncHub: false }).catch(
        () => null
      );
      const result = await exportReportBundle(workspaceRoot, entries, currentResolved.config, {
        clock,
        projectJourney: hub?.projectJourney || null,
      });
      try {
        const mdText = await fs.readFile(path.join(result.bundleDir, 'report.md'), 'utf8');
        await mirrorExportToVisibleHub({
          projectName: path.basename(workspaceRoot),
          type: 'markdown',
          content: mdText,
        });
        await dashboardController.refreshIfOpen().catch(() => {});
      } catch {
        // do not fail bundle export if visible hub mirror warns
      }
      vscode.window.showInformationMessage(
        `VibeLog exported report bundle (${result.writtenFiles.length} files) to ${result.bundleDir}`
      );
    } catch (err) {
      await showFriendlyError(err, ERROR_CODES.EXPORT_FOLDER_CREATE_FAILED);
    } finally {
      await statusBarHud.setExportingState(false);
    }
  }

  async function runAskCoach() {
    refreshConfig(false);
    const workspaceRoot = getPrimaryWorkspaceRoot();
    const globalDir = getActiveGlobalStoreDir();
    if (!workspaceRoot && !globalDir) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      [...SUPPORTED_QUESTIONS, 'Enter custom question...'],
      { placeHolder: 'Ask your VibeLog telemetry (deterministic, evidence-cited)' }
    );
    if (!picked) {
      return;
    }
    let question = picked;
    if (picked === 'Enter custom question...') {
      const custom = await vscode.window.showInputBox({
        prompt: 'Enter analytical question for VibeLog Coach',
        placeHolder: SUPPORTED_QUESTIONS[0],
      });
      if (!custom) return;
      question = custom;
    }
    let entries = workspaceRoot ? await readEntries(workspaceRoot).catch(() => []) : [];
    if (entries.length === 0 && globalDir) {
      entries = await readEntries(globalDir).catch(() => []);
    }
    const res = askCoach(question, entries, currentResolved.config);
    outputChannel.appendLine(`[coach] Q: ${question}`);
    outputChannel.appendLine(`[coach] Status: ${res.status}`);
    outputChannel.appendLine(`[coach] A: ${res.answer}`);
    outputChannel.show(true);
    vscode.window.showInformationMessage(res.answer.slice(0, 240));
  }

  async function runCompoundLessons() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot compound LESSONS.md or AGENTS.md in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    const entries = await readEntries(workspaceRoot);
    try {
      const preview = await previewCompoundChanges(
        workspaceRoot,
        entries,
        currentResolved.config
      );
      outputChannel.appendLine(`[compounder] Proposed lesson_version: ${preview.lessonVersion}`);
      outputChannel.appendLine(preview.agentsDiff);
      outputChannel.show(true);

      const choice = await vscode.window.showInformationMessage(
        `Update .vibelog/LESSONS.md and the managed VIBELOG block in AGENTS.md? Review diff in VibeLog output first.`,
        { modal: true },
        'Approve & Apply'
      );
      if (choice !== 'Approve & Apply') {
        return;
      }
      const applied = await applyCompoundChanges(workspaceRoot, preview, {
        approved: true,
        isTrusted: vscode.workspace.isTrusted,
      });
      vscode.window.showInformationMessage(
        `VibeLog compounded lessons (${applied.lessonVersion}) to LESSONS.md and AGENTS.md.`
      );
    } catch (err) {
      outputChannel.appendLine(`[compounder-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog Compounder aborted: ${err.message}`);
    }
  }

  async function runConfigureMcp() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot configure local MCP integration in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const resolved = refreshConfig(false);
    if (!resolved.capabilities.canRunMcpHooks) {
      vscode.window.showWarningMessage(
        'Enable "vibelog.capture.mcpEnabled": true in your VS Code User Settings before configuring MCP.'
      );
      return;
    }
    const targetConfigPath = path.join(workspaceRoot, '.vscode', 'mcp.json');
    try {
      const preview = await previewMcpConfigEdit({
        targetConfigPath,
        workspaceRoot,
      });
      outputChannel.appendLine(`[mcp-config] Proposed edit for ${targetConfigPath}:`);
      outputChannel.appendLine(preview.nextText);
      outputChannel.show(true);

      const choice = await vscode.window.showInformationMessage(
        `Write VibeLog MCP server entry into ${targetConfigPath}? Preview shown in VibeLog output.`,
        { modal: true },
        'Approve MCP Config Write'
      );
      if (choice !== 'Approve MCP Config Write') {
        return;
      }
      await applyMcpConfigEdit(preview, {
        approved: true,
        isTrusted: vscode.workspace.isTrusted,
      });
      vscode.window.showInformationMessage(`VibeLog updated ${targetConfigPath}.`);
    } catch (err) {
      outputChannel.appendLine(`[mcp-config-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog MCP configuration failed: ${err.message}`);
    }
  }

  async function runStartCommand() {
    refreshConfig(false);
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      await dashboardController.openDashboard({ initialTab: 'overview' });
      return;
    }

    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage(
        'VibeLog: Workspace is untrusted. Opening read-only overview without workspace scans or file writes.'
      );
      await dashboardController.openDashboard({ initialTab: 'overview' });
      return;
    }

    const perm = await ensureMainFolderPermission(context, workspaceRoot, vscode);
    if (perm.choice === 'cancel') {
      vscode.window.showInformationMessage(
        'VibeLog: Cancelled creating hub files. You can run VibeLog: Start again anytime.'
      );
      return;
    }

    const hubState = await collectWorkspaceHubState({
      workspaceRoot,
      syncHub: true,
      permissionOverride: perm,
    });
    if (hubState) {
      dashboardController.setHubContext(hubState, workspaceRoot);
    }

    if (autopilotRunner) {
      await autopilotRunner.refreshProfile();
    }
    if (statusBarHud) {
      await statusBarHud.refresh().catch(() => {});
    }

    await dashboardController.openDashboard({ initialTab: 'overview' });
  }

  async function runSyncBehaviorToAgents(workspaceRootOverride = null) {
    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage(
        'VibeLog cannot sync behavior rules to AGENTS.md in an untrusted workspace.'
      );
      return { applied: false, message: 'Workspace is untrusted.' };
    }
    const workspaceRoot =
      typeof workspaceRootOverride === 'string' && workspaceRootOverride
        ? workspaceRootOverride
        : getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return { applied: false, message: 'No workspace open.' };
    }
    refreshConfig(false);
    const entries = await readEntries(workspaceRoot).catch(() => []);
    const { behaviorProfile } = computeMistakeLabReports({ entries });
    const behaviorRules = buildBehaviorAgentsRules(behaviorProfile);

    const preview = await previewBehaviorAgentsSync(
      workspaceRoot,
      behaviorRules,
      entries,
      currentResolved.config
    );
    outputChannel.appendLine(`[behavior-sync] Proposed lesson_version: ${preview.lessonVersion}`);
    outputChannel.appendLine(preview.agentsDiff || '(no diff)');
    outputChannel.show?.(true);

    const choice = await vscode.window.showInformationMessage(
      'Update the managed VIBELOG block in AGENTS.md with your learned behavior rules? Review diff in VibeLog output first.',
      { modal: true },
      'Approve & Apply'
    );
    if (choice !== 'Approve & Apply') {
      return { applied: false, message: 'Cancelled AGENTS.md behavior sync.' };
    }
    const applied = await applyCompoundChanges(workspaceRoot, preview, {
      approved: true,
      isTrusted: vscode.workspace.isTrusted,
    });
    vscode.window.showInformationMessage(
      `VibeLog synced ${preview.rules?.length || 0} behavior rule(s) into AGENTS.md (${applied.lessonVersion}).`
    );
    return {
      applied: true,
      lessonVersion: applied.lessonVersion,
      agentsPath: applied.agentsPath,
      message: `Synced ${preview.rules?.length || 0} behavior rule(s) to AGENTS.md.`,
    };
  }

  async function runImportChatHistory(arg = null) {
    refreshConfig(false);
    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage(
        'VibeLog cannot import chat transcripts in an untrusted workspace.'
      );
      return null;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return null;
    }
    let importArgs = null;
    if (arg && typeof arg === 'object' && (arg.rawText || arg.filePath)) {
      importArgs = {
        rawText: arg.rawText || null,
        filePath: arg.filePath || null,
        format: arg.format || 'auto',
        chatTitle: arg.chatTitle || null,
      };
    } else if (typeof vscode.window?.showOpenDialog === 'function') {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: 'Import Chat Transcript',
        filters: { 'Chat Transcripts': ['md', 'json', 'jsonl', 'txt'] },
      });
      const filePath = picked && picked[0] && picked[0].fsPath ? picked[0].fsPath : null;
      if (!filePath) return null;
      importArgs = { filePath, format: 'auto' };
    } else {
      vscode.window.showWarningMessage('VibeLog: File picker API unavailable.');
      return null;
    }

    const res = await importChatTranscript({
      ...importArgs,
      workspaceRoot,
      redactor,
      clock,
    });
    await dashboardController.refreshIfOpen({ invalidateHubCache: true }).catch(() => {});
    await refreshAfterTelemetryChange().catch(() => {});
    vscode.window.showInformationMessage(
      `VibeLog imported ${res.importedCount} turn(s) (${res.skippedDuplicatesCount} duplicate(s) skipped).`
    );
    await dashboardController.openDashboard({ initialTab: 'mistakes' });
    return res;
  }

  async function runCopyReport(arg = null) {
    refreshConfig(false);
    const liveTrusted = vscode.workspace.isTrusted === true;
    const workspaceRoot = getPrimaryWorkspaceRoot();
    const globalDir = getActiveGlobalStoreDir();
    let entries = [];
    if (workspaceRoot) {
      entries = await readEntries(workspaceRoot).catch(() => []);
    }
    if (entries.length === 0 && globalDir) {
      entries = await readEntries(globalDir).catch(() => []);
    }
    const hub =
      liveTrusted && workspaceRoot
        ? await collectWorkspaceHubState({ workspaceRoot, entries, syncHub: false }).catch(() => null)
        : null;
    const analysis = analyzeEntries(entries, currentResolved.config);
    const computed = computeMistakeLabReports({
      entries,
      projectXray: hub?.projectXray || null,
      graph: hub?.graph || null,
    });
    const organizedChats = hub?.organizedChats || computed.organizedChats;
    const gapReport = hub?.gapReport || computed.gapReport;
    const behaviorProfile = hub?.behaviorProfile || computed.behaviorProfile;

    const reports = await buildCopyPasteReport({
      entries,
      analysis,
      projectXray: hub?.projectXray || null,
      graph: hub?.graph || null,
      pluginReport: hub?.pluginReport || null,
      organizedChats,
      gapReport,
      behaviorProfile,
      config: currentResolved.config,
      redactor,
    });

    let fmt =
      typeof arg === 'string' &&
      ['markdown', 'pptOutline', 'plainText', 'htmlFragment'].includes(arg)
        ? arg
        : null;
    if (!fmt) {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'Full Report (Markdown)', format: 'markdown' },
          { label: '8-Slide PPT Outline', format: 'pptOutline' },
          { label: 'Plain / Slack Summary', format: 'plainText' },
          { label: 'HTML Fragment', format: 'htmlFragment' },
        ],
        { placeHolder: 'Select redacted report format to copy' }
      );
      if (!picked) return null;
      fmt = picked.format || 'markdown';
    }
    const text = reports[fmt] || reports.markdown;
    if (typeof vscode.env?.clipboard?.writeText === 'function') {
      await vscode.env.clipboard.writeText(text);
    }
    vscode.window.showInformationMessage(`VibeLog: Copied ${fmt} report to clipboard.`);
    return { format: fmt, text };
  }

  async function runExportPptx(arg = null) {
    refreshConfig(false);
    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage(
        'VibeLog cannot export PowerPoint (.pptx) decks in an untrusted workspace.'
      );
      return null;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return null;
    }
    const entries = await readEntries(workspaceRoot).catch(() => []);
    const hub = await collectWorkspaceHubState({ workspaceRoot, entries, syncHub: false }).catch(
      () => null
    );
    const analysis = analyzeEntries(entries, currentResolved.config);
    const computed = computeMistakeLabReports({
      entries,
      projectXray: hub?.projectXray || null,
      graph: hub?.graph || null,
    });
    const organizedChats = hub?.organizedChats || computed.organizedChats;
    const gapReport = hub?.gapReport || computed.gapReport;
    const behaviorProfile = hub?.behaviorProfile || computed.behaviorProfile;

    const res = await exportPresentationPptx({
      workspaceRoot,
      outputPath: arg && typeof arg.outputPath === 'string' ? arg.outputPath : null,
      isTrusted: true,
      entries,
      analysis,
      projectXray: hub?.projectXray || null,
      graph: hub?.graph || null,
      pluginReport: hub?.pluginReport || null,
      organizedChats,
      gapReport,
      behaviorProfile,
      projectJourney: hub?.projectJourney || null,
      config: currentResolved.config,
      redactor,
      clock,
    });
    let visibleReport = null;
    try {
      const pptxBytes = await fs.readFile(res.outputPath);
      visibleReport = await mirrorExportToVisibleHub({
        projectName: path.basename(workspaceRoot),
        type: 'pptx',
        content: pptxBytes,
      });
      await dashboardController.refreshIfOpen().catch(() => {});
    } catch {
      // ignore visible mirror error on strict custom path tests
    }
    vscode.window.showInformationMessage(
      `VibeLog: Exported ${res.slideCount}-slide PowerPoint deck to ${res.outputPath}`
    );
    return {
      ...res,
      visibleReportPath: visibleReport?.record?.filePath || null,
    };
  }

  async function runToggleAutopilot() {
    refreshConfig(false);
    if (vscode.workspace.isTrusted !== true) {
      vscode.window.showWarningMessage('VibeLog Autopilot requires a trusted workspace.');
      return null;
    }
    if (!autopilotRunner) {
      return null;
    }
    const curr = autopilotRunner.getStatus();
    if (!curr.enabledSetting) {
      await updateUserSettingsInVscode({ autopilot: { enabled: true } });
      refreshConfig(false);
    }
    if (!curr.configured) {
      await autopilotRunner.updateProfile({ ...autopilotRunner.getProfile(), configured: true });
    }
    const next = autopilotRunner.setPaused(curr.enabledSetting ? !curr.paused : false);
    if (statusBarHud) {
      await statusBarHud.refresh().catch(() => {});
    }
    vscode.window.showInformationMessage(
      next.paused
        ? 'VibeLog Autopilot paused.'
        : 'VibeLog Autopilot active (watching saved edits, idle timeouts, and commits).'
    );
    return next;
  }

  async function runManageMainFolderPermission() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const key = normalizeWorkspaceKey(workspaceRoot);
    const store = context?.globalState?.get?.(MAIN_FOLDER_PERMISSIONS_KEY, {}) || {};
    const currentChoice = store[key]?.choice || 'not_set';
    const picked = await vscode.window.showQuickPick(
      [
        { label: 'Allow Main Folder (VIBELOG.html + vibelog-data/)', choice: 'allow' },
        { label: 'Use Hidden .vibelog/ Only', choice: 'hidden' },
        { label: 'Reset Permission Prompt', choice: 'reset' },
      ],
      { placeHolder: `Current workspace permission: ${currentChoice}` }
    );
    if (!picked) return;

    const nextStore = { ...store };
    if (picked.choice === 'reset') {
      delete nextStore[key];
    } else {
      nextStore[key] = { choice: picked.choice, updatedAt: new Date().toISOString() };
    }
    await context?.globalState?.update?.(MAIN_FOLDER_PERMISSIONS_KEY, nextStore);
    vscode.window.showInformationMessage(
      `VibeLog main folder permission updated (${picked.choice}).`
    );
  }

  refreshConfig(true);
  sessionManager.syncMonitors();
  syncTelemetryEnrichmentWatcher();
  void autopilotRunner.refreshProfile();
  if (typeof vscode.window?.registerTreeDataProvider === 'function') {
    vscode.window.registerTreeDataProvider('vibelog.sidebarView', sidebarProvider);
  }

  const cleanupBundle = {
    dispose: () => {
      activeRedactors.delete(redactor);
      activeDisposables.delete(cleanupBundle);
      activeAutopilotRunners.delete(autopilotRunner);
      if (enrichmentTimer) {
        clearTimeout(enrichmentTimer);
        enrichmentTimer = null;
      }
      if (telemetryWatcher && typeof telemetryWatcher.dispose === 'function') {
        telemetryWatcher.dispose();
        telemetryWatcher = null;
      }
      sidebarProvider.dispose();
      void autopilotRunner?.flushAndDispose?.();
      promptBar.dispose();
      statusBarHud.dispose();
      sessionManager.dispose();
      redactor.dispose().catch(() => {});
    },
  };
  activeDisposables.add(cleanupBundle);

  async function syncTrustedWorkspaceToGlobal() {
    if (vscode.workspace.isTrusted !== true) return;
    const workspaceRoot = getPrimaryWorkspaceRoot();
    const globalDir = getActiveGlobalStoreDir();
    if (!workspaceRoot || !globalDir) return;
    try {
      await syncWorkspaceToGlobalStore(workspaceRoot, globalDir);
    } catch (err) {
      outputChannel.appendLine(`[global-sync-error] ${err.message}`);
    }
  }

  context.subscriptions.push(
    outputChannel,
    dashboardController,
    cleanupBundle,
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      refreshConfig(true);
      sessionManager.syncMonitors();
      syncTelemetryEnrichmentWatcher();
      autopilotRunner?.syncWatchers();
      void runLiveEnrichmentScan().catch(() => {});
      void syncTrustedWorkspaceToGlobal();
      dashboardController.refreshIfOpen({ invalidateHubCache: true }).catch(() => {});
      refreshAfterTelemetryChange().catch(() => {});
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('vibelog')) {
        refreshConfig(true);
        sessionManager.syncMonitors();
        autopilotRunner?.syncWatchers();
        sidebarProvider.refresh();
        dashboardController.refreshIfOpen().catch(() => {});
        refreshAfterTelemetryChange().catch(() => {});
      }
    }),
    vscode.commands.registerCommand('vibelog.start', runStartCommand),
    vscode.commands.registerCommand('vibelog.toggleOnlineMode', runToggleOnlineMode),
    vscode.commands.registerCommand('vibelog.openProjectJourney', () =>
      dashboardController.openDashboard({ initialTab: 'journey' })
    ),
    vscode.commands.registerCommand('vibelog.openReportsFolder', runOpenReportsFolder),
    vscode.commands.registerCommand('vibelog.chooseReportsFolder', runChooseReportsFolder),
    vscode.commands.registerCommand('vibelog.openSavedReport', runOpenReportFile),
    vscode.commands.registerCommand('vibelog.toggleAutopilot', runToggleAutopilot),
    vscode.commands.registerCommand('vibelog.revokeMainFolderPermission', runManageMainFolderPermission),
    vscode.commands.registerCommand('vibelog.openMistakeLab', () =>
      dashboardController.openDashboard({ initialTab: 'mistakes' })
    ),
    vscode.commands.registerCommand('vibelog.importChatHistory', runImportChatHistory),
    vscode.commands.registerCommand('vibelog.copyReport', runCopyReport),
    vscode.commands.registerCommand('vibelog.exportPptx', runExportPptx),
    vscode.commands.registerCommand('vibelog.startSession', runStartSession),
    vscode.commands.registerCommand('vibelog.endSession', runEndSession),
    vscode.commands.registerCommand('vibelog.analyzeWorkspace', runAnalyzeWorkspace),
    vscode.commands.registerCommand('vibelog.openDashboard', () => dashboardController.openDashboard()),
    vscode.commands.registerCommand('vibelog.openSetupStudio', () =>
      dashboardController.openDashboard({ initialTab: 'setup' })
    ),
    vscode.commands.registerCommand('vibelog.inspectPlugins', () =>
      dashboardController.openDashboard({ initialTab: 'plugins' })
    ),
    vscode.commands.registerCommand('vibelog.setOnlineApiKey', runSetOnlineApiKey),
    vscode.commands.registerCommand('vibelog.refreshOnlinePluginInfo', runRefreshOnlinePluginInfo),
    vscode.commands.registerCommand('vibelog.exportBundle', runExportBundle),
    vscode.commands.registerCommand('vibelog.askCoach', runAskCoach),
    vscode.commands.registerCommand('vibelog.compoundLessons', runCompoundLessons),
    vscode.commands.registerCommand('vibelog.configureMcp', runConfigureMcp),
    vscode.commands.registerCommand('vibelog.migrateLegacy', runMigrateLegacy),
    vscode.commands.registerCommand('vibelog.scanLegacySecrets', runScanLegacySecrets),
    vscode.commands.registerCommand('vibelog.validateConfig', runValidateConfig),
    vscode.commands.registerCommand('vibelog.proposeGitignore', runProposeGitignore),
    vscode.commands.registerCommand('vibelog.openPromptBar', () => promptBar.show()),
    vscode.commands.registerCommand('vibelog.chooseNotepadFile', runChooseNotepadFile),
    vscode.commands.registerCommand('vibelog.openNotepadFile', runOpenNotepadFile),
    vscode.commands.registerCommand('vibelog.resetOnboarding', async () => {
      await resetOnboardingState(context);
      await runOnboarding(context, actionRouter, {
        force: true,
        vscodeApi: vscode,
        onOpenPromptBar: () => promptBar.show(),
        onConfigUpdated: () => {
          refreshConfig(true);
          sessionManager.syncMonitors();
        },
      });
    })
  );

  // Non-blocking startup status refresh, live MCP enrichment pass, global sync, & first-run onboarding AFTER all commands are registered
  void syncTrustedWorkspaceToGlobal().then(() => refreshAfterTelemetryChange()).catch(() => {});
  void runLiveEnrichmentScan().catch(() => {});
  void runOnboarding(context, actionRouter, {
    vscodeApi: vscode,
    onOpenPromptBar: () => promptBar.show(),
    onConfigUpdated: () => {
      refreshConfig(true);
      sessionManager.syncMonitors();
    },
  }).catch((err) => {
    outputChannel.appendLine(`[onboarding-error] ${err?.message || String(err)}`);
  });
}

const IGNORED_LESSON_PATTERNS_KEY = 'vibelog.ignoredLessonPatterns';

async function appendRuleToLessonsFile(workspaceRoot, { title, body, exampleEntryIds = [] }) {
  const vibelogDir = path.join(workspaceRoot, '.vibelog');
  const lessonsPath = assertPathInsideDir(vibelogDir, path.join(vibelogDir, 'LESSONS.md'));

  let existing = '';
  try {
    existing = await fs.readFile(lessonsPath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }

  const stripped = existing
    .replace(/^<!--\s*vibelog-lesson-version:[^>]+-->\r?\n?/i, '')
    .trim();
  const baseBody = stripped || '# VibeLog Prompt & Workflow Lessons\n\nApproved workflow rules.';
  const headingMatches = baseBody.match(/^## \d+\./gm);
  const nextIndex = headingMatches ? headingMatches.length + 1 : 1;

  const cited =
    Array.isArray(exampleEntryIds) && exampleEntryIds.length > 0
      ? exampleEntryIds.join(', ')
      : 'recent sessions';
  const entryBlock = [
    `## ${nextIndex}. ${title}`,
    `- **Rule**: ${body}`,
    `- **Evidence**: ${cited}`,
    '',
  ].join('\n');

  const canonicalBody = `${baseBody.trimEnd()}\n\n${entryBlock}`;
  const shortHash = crypto.createHash('sha256').update(canonicalBody, 'utf8').digest('hex').slice(0, 12);
  const lessonVersion = `vibelog-lesson-${shortHash}`;
  const fullMarkdown = `<!-- vibelog-lesson-version: ${lessonVersion} -->\n${canonicalBody}`;

  await fs.mkdir(vibelogDir, { recursive: true });
  await fs.writeFile(lessonsPath, fullMarkdown, 'utf8');

  return { lessonsPath, lessonVersion, fullMarkdown };
}

/**
 * Conversational Lesson Suggestion approval flow:
 * 1) Pattern notice ("See Suggestion" / "Not Now" / "Never for this pattern")
 * 2) QuickPick review ("Add as-is" / "Edit the title" / "Write my own" / "Skip")
 * 3) Modal plain-English confirmation before updating `.vibelog/LESSONS.md`
 * 4) Optional "Sync to AGENTS.md" routed strictly through existing preview + modal diff approval.
 *
 * @param {any} context
 * @param {Record<string, any>} suggestion
 * @param {{
 *   workspaceRoot?: string | null,
 *   isTrusted?: boolean,
 *   vscodeApi?: any,
 *   outputChannel?: { appendLine: (line: string) => void, show?: (preserveFocus?: boolean) => void },
 *   config?: Record<string, any>,
 *   onSyncAgentsMd?: () => Promise<any>,
 * }} [options]
 */
async function promptLessonApproval(context, suggestion, options = {}) {
  const vsc = options.vscodeApi || vscode;
  const workspaceRoot =
    options.workspaceRoot !== undefined ? options.workspaceRoot : getPrimaryWorkspaceRoot();
  const isTrusted =
    options.isTrusted !== undefined ? options.isTrusted === true : vsc.workspace?.isTrusted === true;

  if (!workspaceRoot || !isTrusted) {
    return { saved: false, reason: !workspaceRoot ? 'no_workspace' : 'untrusted' };
  }
  if (!suggestion || typeof suggestion !== 'object') {
    return { saved: false, reason: 'invalid_suggestion' };
  }

  const patternType = String(suggestion.patternType || suggestion.id || 'general');
  const ignoredList = context?.globalState?.get(IGNORED_LESSON_PATTERNS_KEY, []) || [];
  if (Array.isArray(ignoredList) && ignoredList.includes(patternType)) {
    return { saved: false, skipped: true, reason: 'never_for_pattern' };
  }

  const noticeChoice = await vsc.window.showInformationMessage(
    `VibeLog spotted a repeating habit: ${suggestion.title}`,
    'See Suggestion',
    'Not Now',
    'Never for this pattern'
  );

  if (noticeChoice === 'Never for this pattern') {
    const nextIgnored = Array.from(new Set([...(Array.isArray(ignoredList) ? ignoredList : []), patternType]));
    if (context?.globalState?.update) {
      await context.globalState.update(IGNORED_LESSON_PATTERNS_KEY, nextIgnored);
    }
    return { saved: false, dismissed: 'never' };
  }
  if (noticeChoice !== 'See Suggestion') {
    return { saved: false, dismissed: 'not_now' };
  }

  const previewPlain = formatLessonForApproval(suggestion);
  const picked = await vsc.window.showQuickPick(
    [
      {
        label: 'Add as-is',
        description: suggestion.title,
        detail: previewPlain.replace(/\r?\n/g, ' | '),
        action: 'as_is',
      },
      {
        label: 'Edit the title',
        description: suggestion.title,
        action: 'edit_title',
      },
      {
        label: 'Write my own',
        description: 'Enter custom rule title and guidance',
        action: 'custom',
      },
      {
        label: 'Skip',
        description: 'Leave LESSONS.md unchanged',
        action: 'skip',
      },
    ],
    {
      title: 'VibeLog Lesson Suggestion',
      placeHolder: previewPlain.split('\n')[0],
    }
  );

  if (!picked || picked.action === 'skip') {
    return { saved: false, dismissed: 'skip' };
  }

  let finalTitle = String(suggestion.title || '').trim();
  let finalBody = String(suggestion.body || '').trim();

  if (picked.action === 'edit_title') {
    const editedTitle = await vsc.window.showInputBox({
      prompt: 'Edit lesson rule title',
      value: finalTitle,
    });
    if (!editedTitle || !editedTitle.trim()) {
      return { saved: false, dismissed: 'cancelled' };
    }
    finalTitle = editedTitle.trim().slice(0, 60);
  } else if (picked.action === 'custom') {
    const customTitle = await vsc.window.showInputBox({
      prompt: 'Enter short rule title',
      value: finalTitle,
    });
    if (!customTitle || !customTitle.trim()) {
      return { saved: false, dismissed: 'cancelled' };
    }
    const customBody = await vsc.window.showInputBox({
      prompt: 'Enter brief rule guidance',
      value: finalBody,
    });
    if (!customBody || !customBody.trim()) {
      return { saved: false, dismissed: 'cancelled' };
    }
    finalTitle = customTitle.trim().slice(0, 60);
    finalBody = customBody.trim().slice(0, 200);
  }

  const confirmWrite = await vsc.window.showInformationMessage(
    `Save this rule to your local LESSONS.md file?\n\n${finalTitle}\n${finalBody}`,
    { modal: true },
    'Save Rule'
  );
  if (confirmWrite !== 'Save Rule') {
    return { saved: false, dismissed: 'cancelled' };
  }

  const written = await appendRuleToLessonsFile(workspaceRoot, {
    title: finalTitle,
    body: finalBody,
    exampleEntryIds: suggestion.exampleEntryIds || [],
  });

  const syncChoice = await vsc.window.showInformationMessage(
    `Saved rule (${written.lessonVersion}) to LESSONS.md. Sync rules into AGENTS.md?`,
    'Sync to AGENTS.md',
    'Keep in LESSONS.md Only'
  );

  let agentsSynced = false;
  if (syncChoice === 'Sync to AGENTS.md') {
    if (typeof options.onSyncAgentsMd === 'function') {
      await options.onSyncAgentsMd(written);
      agentsSynced = true;
    } else {
      const entries = await readEntries(workspaceRoot);
      const preview = await previewCompoundChanges(
        workspaceRoot,
        entries,
        options.config || DEFAULT_CONFIG
      );
      if (options.outputChannel && typeof options.outputChannel.appendLine === 'function') {
        options.outputChannel.appendLine(`[compounder] Proposed lesson_version: ${written.lessonVersion}`);
        options.outputChannel.appendLine(preview.agentsDiff);
        options.outputChannel.show?.(true);
      }
      const approveAgents = await vsc.window.showInformationMessage(
        'Update the managed VIBELOG block in AGENTS.md? Review diff in VibeLog output first.',
        { modal: true },
        'Approve & Apply'
      );
      if (approveAgents === 'Approve & Apply') {
        await applyCompoundChanges(
          workspaceRoot,
          {
            ...preview,
            lessonVersion: written.lessonVersion,
            lessonsContent: written.fullMarkdown,
          },
          { approved: true, isTrusted: true }
        );
        agentsSynced = true;
      }
    }
  }

  return {
    saved: true,
    lessonVersion: written.lessonVersion,
    lessonsPath: written.lessonsPath,
    title: finalTitle,
    body: finalBody,
    agentsSynced,
  };
}

async function deactivate() {
  for (const runner of Array.from(activeAutopilotRunners)) {
    activeAutopilotRunners.delete(runner);
    try {
      await runner.flushAndDispose();
    } catch {
      // ignore autopilot shutdown errors
    }
  }
  for (const item of Array.from(activeDisposables)) {
    activeDisposables.delete(item);
    try {
      item.dispose();
    } catch {
      // ignore disposal errors on shutdown
    }
  }
  const disposals = [];
  for (const r of activeRedactors) {
    activeRedactors.delete(r);
    disposals.push(r.dispose().catch(() => {}));
  }
  await Promise.all(disposals);
}

module.exports = {
  IGNORED_LESSON_PATTERNS_KEY,
  MAIN_FOLDER_PERMISSIONS_KEY,
  activate,
  appendHubToGitignore,
  appendVibelogToGitignore,
  deactivate,
  detectIde,
  ensureMainFolderPermission,
  promptLessonApproval,
  readUserSettingsFromVscode,
};
