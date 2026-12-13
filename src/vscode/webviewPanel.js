'use strict';

const crypto = require('node:crypto');
const fsPromises = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { analyzeEntries } = require('../core/analyzer');
const { learnUserBehaviors } = require('../core/behaviorLearner');
const { renderAllCharts } = require('../core/charts');
const { importChatTranscript, organizeChatSessions } = require('../core/chatOrganizer');
const { ALLOWED_THEMES, resolveConfig } = require('../core/config');
const { buildDashboardHtml } = require('../core/dashboardHtml');
const { exportReportBundle, generateSummaryText, saveSingleChartAsset } = require('../core/export');
const { analyzeProjectGaps } = require('../core/gapAnalyzer');
const { assertPathInsideDir, savePastedPngAttachment } = require('../core/media');
const { answerOfflineChat } = require('../core/offlineChat');
const {
  fetchOpenVsxMetadata,
  isValidHttpsEndpoint,
  loadPluginCache,
  requestAiDeepCoach,
} = require('../core/onlineService');
const { buildPluginIntelligenceReport } = require('../core/pluginAnalyzer');
const { buildCopyPasteReport, exportPresentationPptx } = require('../core/presentationExport');
const { analyzeProjectJourney } = require('../core/projectJourney');
const { readReportsIndex, resolveVisibleReportsDir } = require('../core/reportsHub');
const { searchAll } = require('../core/searchEngine');
const {
  appendExpectedOutcomeUpdate,
  getTelemetryPaths,
  readEntries,
} = require('../core/telemetry');
const { createClock } = require('../core/time');

const SECRET_ONLINE_API_KEY = 'vibelog.online.apiKey';

function normalizeEndpointInput(raw) {
  if (typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (/^http:\/\//i.test(trimmed)) {
    return trimmed; // deliberately rejected by isValidHttpsEndpoint
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function createDashboardController({
  getWorkspaceRoot,
  getGlobalStoreDir = null,
  getVisibleReportsDir = null,
  getResolvedConfig,
  outputChannel,
  clock = createClock(),
  onMirrorEvent = null,
  inspectPluginsFn = null,
  secretStorage = null,
  updateUserSettingsFn = null,
  onConfigUpdated = null,
  onChooseNotepadFile = null,
  onSetOnlineApiKey = null,
  collectHubContextFn = null,
  onSaveAutopilotProfile = null,
  onToggleAutopilot = null,
  onStartLiveAutopilot = null,
  getAutopilotStateFn = null,
  onSyncBehaviorAgents = null,
  onToggleOnlineMode = null,
  onChooseReportsFolder = null,
  onOpenReportsFolder = null,
  onOpenReportFile = null,
  onRevealReportFile = null,
  onReportExported = null,
  redactor = null,
  fetchFn = null,
}) {
  let activePanel = null;
  let activeWorkspaceRoot = null;
  let activeGlobalStoreDir = null;
  let requestedScope = null;
  let requestedTab = 'overview';
  let cachedHubContext = null;
  let cachedHubRoot = null;

  async function resolveEntriesAndStore(config) {
    const effectiveGlobalDir =
      config?.storage?.globalStoreEnabled !== false && typeof getGlobalStoreDir === 'function'
        ? getGlobalStoreDir()
        : activeGlobalStoreDir;

    const projectResult = activeWorkspaceRoot
      ? await readEntries(activeWorkspaceRoot, { includeWarnings: true })
      : { entries: [], warnings: [] };
    const globalResult = effectiveGlobalDir
      ? await readEntries(effectiveGlobalDir, { includeWarnings: true })
      : { entries: [], warnings: [] };

    const projectEntries = projectResult.entries || [];
    const globalEntries = globalResult.entries || [];

    let effectiveScope = 'project';
    if (!activeWorkspaceRoot) {
      effectiveScope = 'global';
    } else if (requestedScope === 'global') {
      effectiveScope = 'global';
    } else if (requestedScope === 'project') {
      effectiveScope = 'project';
    } else if (projectEntries.length === 0 && globalEntries.length > 0) {
      effectiveScope = 'global';
    }

    const useGlobal = effectiveScope === 'global';
    const entries = useGlobal ? globalEntries : projectEntries;
    const warnings = useGlobal ? globalResult.warnings || [] : projectResult.warnings || [];
    return {
      effectiveGlobalDir,
      projectEntries,
      globalEntries,
      effectiveScope,
      useGlobal,
      entries,
      warnings,
    };
  }

  function resolvePluginCachePath(effectiveGlobalDir) {
    const cacheBase = activeWorkspaceRoot || effectiveGlobalDir;
    if (!cacheBase) {
      return null;
    }
    return path.join(getTelemetryPaths(cacheBase).vibelogDir, 'plugin-cache.json');
  }

  async function renderPanel() {
    if (!activePanel || (!activeWorkspaceRoot && !activeGlobalStoreDir)) {
      return;
    }

    const { config, capabilities } = getResolvedConfig();
    const liveTrusted = Boolean(vscode.workspace?.isTrusted === true && capabilities.trusted);
    const {
      effectiveGlobalDir,
      projectEntries,
      globalEntries,
      effectiveScope,
      useGlobal,
      entries,
      warnings,
    } = await resolveEntriesAndStore(config);

    for (const w of warnings) {
      outputChannel.appendLine(`[telemetry] ${w}`);
    }

    const fallbackBanner =
      useGlobal && requestedScope === null && projectEntries.length === 0 && globalEntries.length > 0
        ? `No sessions logged in this folder yet — showing All Projects (${globalEntries.length} entries)`
        : null;

    if (!liveTrusted) {
      cachedHubContext = null;
    }

    if (
      liveTrusted &&
      activeWorkspaceRoot &&
      typeof collectHubContextFn === 'function' &&
      (cachedHubContext === null || cachedHubRoot !== activeWorkspaceRoot)
    ) {
      try {
        cachedHubContext = await collectHubContextFn({
          workspaceRoot: activeWorkspaceRoot,
          entries: projectEntries,
        });
        cachedHubRoot = activeWorkspaceRoot;
      } catch (err) {
        outputChannel.appendLine(`[hub-context] ${err.message}`);
      }
    }

    const themeName = config.ui.theme;
    const customAccentHex = config.ui.customAccentHex || '';
    const density = config.ui.density || 'comfortable';
    const analysis = analyzeEntries(entries, config);
    const charts = renderAllCharts(analysis, { theme: themeName, customAccentHex });
    const summaryText = generateSummaryText(entries, analysis);

    const cachePath = resolvePluginCachePath(effectiveGlobalDir);
    const cache = cachePath ? await loadPluginCache(cachePath) : { plugins: {} };
    const installedPlugins =
      liveTrusted && typeof inspectPluginsFn === 'function'
        ? await Promise.resolve(inspectPluginsFn())
        : [];
    const pluginReport =
      liveTrusted && cachedHubContext?.pluginReport && effectiveScope === 'project'
        ? cachedHubContext.pluginReport
        : buildPluginIntelligenceReport({
            installedPlugins,
            entries,
            cachedOnlineMeta: cache.plugins || {},
          });

    const autopilotState =
      typeof getAutopilotStateFn === 'function' ? await Promise.resolve(getAutopilotStateFn()) : null;

    const useCachedProjectHub = Boolean(liveTrusted && effectiveScope === 'project' && cachedHubContext);
    const {
      activeProjectXray,
      activeGraph,
      organizedChats,
      gapReport,
      behaviorProfile,
    } = buildMistakeLabState({
      entries,
      config,
      liveTrusted,
      useCached: useCachedProjectHub,
    });
    const projectJourney =
      useCachedProjectHub && cachedHubContext?.projectJourney
        ? cachedHubContext.projectJourney
        : analyzeProjectJourney({
            entries,
            analysis,
            projectXray: activeProjectXray,
            clock,
          });
    const visibleReportsDir =
      typeof getVisibleReportsDir === 'function'
        ? getVisibleReportsDir()
        : resolveVisibleReportsDir(config);
    const savedReportsIndex = await readReportsIndex(visibleReportsDir).catch(() => ({
      schema_version: 1,
      reports: [],
    }));

    let hasApiKey = false;
    if (secretStorage && typeof secretStorage.get === 'function') {
      try {
        const storedKey = await secretStorage.get(SECRET_ONLINE_API_KEY);
        hasApiKey = Boolean(typeof storedKey === 'string' && storedKey.trim().length > 0);
      } catch {
        hasApiKey = false;
      }
    }

    // Map .vibelog/media/*.png paths to safe webview URIs scoped to localResourceRoots
    const mediaUriMap = {};
    const mediaBaseRoot = useGlobal && !activeWorkspaceRoot ? effectiveGlobalDir : activeWorkspaceRoot;
    if (mediaBaseRoot) {
      for (const e of analysis.entries) {
        for (const relPath of e.screenshot_paths || []) {
          if (!mediaUriMap[relPath]) {
            const full = path.resolve(mediaBaseRoot, relPath);
            const mediaRoot = path.resolve(getTelemetryPaths(mediaBaseRoot).mediaDir);
            const cmpRoot = process.platform === 'win32' ? mediaRoot.toLowerCase() : mediaRoot;
            const cmpFull = process.platform === 'win32' ? full.toLowerCase() : full;
            if (cmpFull.startsWith(cmpRoot.endsWith(path.sep) ? cmpRoot : `${cmpRoot}${path.sep}`)) {
              mediaUriMap[relPath] = activePanel.webview
                .asWebviewUri(vscode.Uri.file(full))
                .toString();
            }
          }
        }
      }
    }

    const nonce = crypto.randomBytes(16).toString('base64');
    activePanel.webview.html = buildDashboardHtml({
      cspSource: activePanel.webview.cspSource,
      nonce,
      analysis,
      charts,
      themeName,
      customAccentHex,
      density,
      isTrusted: liveTrusted,
      mediaUriMap,
      summaryText,
      pluginReport,
      onlineStatus: {
        enabled: config.online?.enabled === true,
        allowPluginLookup: config.online?.allowPluginLookup === true,
        allowAiCoach: config.online?.allowAiCoach === true,
        hasApiKey,
        cachedCount: Object.keys(cache.plugins || {}).length,
      },
      config,
      initialTab: requestedTab,
      projectXray: activeProjectXray,
      graph: activeGraph,
      searchIndex: liveTrusted ? cachedHubContext?.searchIndex || null : null,
      organizedChats,
      gapReport,
      behaviorProfile,
      projectJourney,
      savedReportsIndex,
      visibleReportsDir,
      autopilotProfile: autopilotState?.profile || null,
      autopilotStatus: autopilotState?.status || null,
      scopeState: {
        activeScope: effectiveScope,
        hasWorkspace: Boolean(activeWorkspaceRoot),
        projectCount: projectEntries.length,
        globalCount: effectiveGlobalDir ? globalEntries.length : null,
        fallbackBanner,
      },
    });
  }

  async function postToWebview(payload) {
    if (activePanel && activePanel.webview && typeof activePanel.webview.postMessage === 'function') {
      await activePanel.webview.postMessage(payload);
    }
  }

  function buildMistakeLabState({ entries, config, liveTrusted, useCached = false }) {
    const activeProjectXray = liveTrusted ? cachedHubContext?.projectXray || null : null;
    const activeGraph = liveTrusted ? cachedHubContext?.graph || null : null;
    const organizedChats =
      useCached && cachedHubContext?.organizedChats
        ? cachedHubContext.organizedChats
        : organizeChatSessions(entries, { config });
    const gapReport =
      useCached && cachedHubContext?.gapReport
        ? cachedHubContext.gapReport
        : analyzeProjectGaps({
            entries,
            projectXray: activeProjectXray,
            graph: activeGraph,
            config,
          });
    const behaviorProfile =
      useCached && cachedHubContext?.behaviorProfile
        ? cachedHubContext.behaviorProfile
        : learnUserBehaviors({
            entries,
            organizedChats,
            gapReport,
            graph: activeGraph,
            config,
          });
    return { activeProjectXray, activeGraph, organizedChats, gapReport, behaviorProfile };
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'refresh') {
      await renderPanel();
      return;
    }

    if (msg.type === 'switchScope') {
      if (msg.scope === 'global' || (msg.scope === 'project' && activeWorkspaceRoot)) {
        requestedScope = msg.scope;
        await renderPanel();
      }
      return;
    }

    if (msg.type === 'copySummary') {
      if (typeof msg.text === 'string' && typeof vscode.env?.clipboard?.writeText === 'function') {
        await vscode.env.clipboard.writeText(msg.text);
        vscode.window.showInformationMessage('VibeLog: Plain-English summary copied to clipboard.');
      }
      return;
    }

    if (msg.type === 'switchTheme') {
      if (
        typeof msg.theme === 'string' &&
        ALLOWED_THEMES.has(msg.theme) &&
        typeof updateUserSettingsFn === 'function'
      ) {
        await updateUserSettingsFn({ ui: { theme: msg.theme } });
        onConfigUpdated?.();
        await renderPanel();
      }
      return;
    }

    if (msg.type === 'toggleOnlineMode') {
      let enabledNext = false;
      if (typeof onToggleOnlineMode === 'function') {
        const res = await onToggleOnlineMode();
        enabledNext = Boolean(res?.enabled);
      } else if (typeof updateUserSettingsFn === 'function') {
        const curr = Boolean(getResolvedConfig()?.config?.online?.enabled);
        enabledNext = !curr;
        await updateUserSettingsFn({ online: { enabled: enabledNext } });
        onConfigUpdated?.();
      }
      await renderPanel();
      await postToWebview({
        type: 'onlineModeChanged',
        enabled: enabledNext,
        label: enabledNext ? 'Mode: Online Enhanced' : 'Mode: Offline (100% Local)',
      });
      return;
    }

    if (msg.type === 'chooseReportsFolder') {
      if (typeof onChooseReportsFolder === 'function') {
        const nextDir = await onChooseReportsFolder();
        if (nextDir) {
          await renderPanel();
          await postToWebview({ type: 'reportsFolderUpdated', visibleDir: nextDir });
        }
      }
      return;
    }

    if (msg.type === 'openReportsFolder') {
      if (typeof onOpenReportsFolder === 'function') {
        await onOpenReportsFolder();
      }
      return;
    }

    if (msg.type === 'openReportFile') {
      if (typeof msg.filePath === 'string' && typeof onOpenReportFile === 'function') {
        await onOpenReportFile(msg.filePath);
      }
      return;
    }

    if (msg.type === 'revealReportInExplorer') {
      if (typeof msg.filePath === 'string' && typeof onRevealReportFile === 'function') {
        await onRevealReportFile(msg.filePath);
      }
      return;
    }

    if (msg.type === 'refreshJourney') {
      cachedHubContext = null;
      requestedTab = 'journey';
      await renderPanel();
      return;
    }

    if (msg.type === 'saveSetupStudio') {
      if (!msg.settings || typeof msg.settings !== 'object' || typeof updateUserSettingsFn !== 'function') {
        await postToWebview({ type: 'setupSaved', ok: false, error: 'Setup settings unavailable.' });
        return;
      }

      const raw = msg.settings;
      const normalizedEndpoint = normalizeEndpointInput(raw.online?.aiEndpoint || '');
      if (normalizedEndpoint && !isValidHttpsEndpoint(normalizedEndpoint)) {
        await postToWebview({
          type: 'setupSaved',
          ok: false,
          error: 'AI endpoint must be a valid https:// URL.',
        });
        return;
      }

      const candidate = {
        ui: raw.ui,
        autopilot: raw.autopilot,
        style: raw.style,
        rules: raw.rules,
        ux: raw.ux,
        scoring: raw.scoring,
        storage: raw.storage,
        ...(raw.reports && typeof raw.reports === 'object' ? { reports: raw.reports } : {}),
        online: {
          enabled: Boolean(raw.online?.enabled),
          allowPluginLookup: Boolean(raw.online?.allowPluginLookup),
          allowAiCoach: Boolean(raw.online?.allowAiCoach),
          aiEndpoint: normalizedEndpoint,
        },
      };

      const check = resolveConfig({ isTrusted: true, userSettings: candidate });
      if (check.warnings.length > 0) {
        await postToWebview({
          type: 'setupSaved',
          ok: false,
          error: check.warnings[0],
        });
        return;
      }

      await updateUserSettingsFn({
        ui: check.config.ui,
        autopilot: check.config.autopilot,
        style: check.config.style,
        rules: check.config.rules,
        ux: check.config.ux,
        scoring: check.config.scoring,
        storage: check.config.storage,
        reports: {
          ...(raw.reports && typeof raw.reports.autoOpenToast === 'boolean'
            ? { autoOpenToast: check.config.reports.autoOpenToast }
            : {}),
        },
        online: check.config.online,
      });
      if (msg.autopilotProfile && typeof onSaveAutopilotProfile === 'function') {
        await onSaveAutopilotProfile(msg.autopilotProfile);
      }
      onConfigUpdated?.();
      requestedTab = 'setup';
      await renderPanel();
      await postToWebview({ type: 'setupSaved', ok: true });
      vscode.window.showInformationMessage('VibeLog: Setup Studio preferences saved to User Settings.');
      return;
    }

    if (msg.type === 'toggleAutopilot') {
      if (typeof onToggleAutopilot === 'function') {
        const nextStatus = await onToggleAutopilot();
        requestedTab = 'setup';
        await renderPanel();
        await postToWebview({
          type: 'autopilotToggled',
          paused: Boolean(nextStatus?.paused),
          label: nextStatus?.effectiveEnabled
            ? nextStatus.paused
              ? 'Paused'
              : 'Live Autopilot Active'
            : 'User Setting Off',
        });
      }
      return;
    }

    if (msg.type === 'startLiveAutopilot') {
      if (typeof onStartLiveAutopilot === 'function') {
        await onStartLiveAutopilot();
      } else {
        requestedTab = 'setup';
        await renderPanel();
      }
      return;
    }

    if (msg.type === 'searchQuery') {
      const { config, capabilities } = getResolvedConfig();
      const liveTrusted = Boolean(vscode.workspace?.isTrusted === true && capabilities.trusted);
      if (!liveTrusted && activeWorkspaceRoot) {
        await postToWebview({ type: 'searchResult', query: '', totalMatches: 0, results: [] });
        return;
      }
      const { entries } = await resolveEntriesAndStore(config);
      if (liveTrusted && !cachedHubContext && activeWorkspaceRoot && typeof collectHubContextFn === 'function') {
        cachedHubContext = await collectHubContextFn({ workspaceRoot: activeWorkspaceRoot, entries });
        cachedHubRoot = activeWorkspaceRoot;
      }
      const res = searchAll(liveTrusted ? cachedHubContext?.searchIndex || null : null, msg.query || '', {
        types: Array.isArray(msg.types) ? msg.types : [],
        limit: 20,
      });
      await postToWebview({ type: 'searchResult', ...res });
      return;
    }

    if (msg.type === 'offlineChatQuery') {
      const { config, capabilities } = getResolvedConfig();
      const liveTrusted = Boolean(vscode.workspace?.isTrusted === true && capabilities.trusted);
      const { entries } = await resolveEntriesAndStore(config);
      const analysis = analyzeEntries(entries, config);
      if (
        liveTrusted &&
        activeWorkspaceRoot &&
        !cachedHubContext &&
        typeof collectHubContextFn === 'function'
      ) {
        cachedHubContext = await collectHubContextFn({ workspaceRoot: activeWorkspaceRoot, entries });
        cachedHubRoot = activeWorkspaceRoot;
      }
      const {
        organizedChats: chatOrganized,
        gapReport: chatGaps,
        behaviorProfile: chatBehavior,
      } = buildMistakeLabState({
        entries,
        config,
        liveTrusted,
        useCached: liveTrusted,
      });
      const res = answerOfflineChat({
        question: typeof msg.question === 'string' ? msg.question : '',
        analysis,
        coachHistory: cachedHubContext?.coachHistory || null,
        config,
        projectXray: liveTrusted ? cachedHubContext?.projectXray || null : null,
        graph: liveTrusted ? cachedHubContext?.graph || null : null,
        searchIndex: liveTrusted ? cachedHubContext?.searchIndex || null : null,
        pluginReport: liveTrusted ? cachedHubContext?.pluginReport || null : null,
        organizedChats: chatOrganized,
        gapReport: chatGaps,
        behaviorProfile: chatBehavior,
      });
      await postToWebview({ type: 'offlineChatResult', ...res });
      return;
    }

    if (msg.type === 'enhanceChatOnline') {
      const { config, capabilities } = getResolvedConfig();
      const liveTrusted = Boolean(vscode.workspace?.isTrusted === true && capabilities.trusted);
      if (!liveTrusted || !config.online?.enabled || !config.online?.allowAiCoach) {
        await postToWebview({
          type: 'offlineChatResult',
          mode: 'offline',
          replyMarkdown:
            'Online AI enhancement is disabled. Enable User Settings `vibelog.online.enabled` and `vibelog.online.allowAiCoach` first.',
        });
        return;
      }
      const apiKey =
        secretStorage && typeof secretStorage.get === 'function'
          ? await secretStorage.get(SECRET_ONLINE_API_KEY)
          : '';
      const { entries } = await resolveEntriesAndStore(config);
      const analysis = analyzeEntries(entries, config);
      const summaryPayload = {
        summary: analysis.summary,
        rolling: analysis.rolling,
        projectType: cachedHubContext?.projectXray?.projectType || null,
        techStack: cachedHubContext?.projectXray?.techStack || [],
        godNodes: (cachedHubContext?.graph?.godNodes || []).slice(0, 5),
      };
      const aiRes = await requestAiDeepCoach({
        onlineEnabled: true,
        allowAiCoach: true,
        question: typeof msg.question === 'string' ? msg.question : '',
        summaryPayload,
        endpoint: config.online.aiEndpoint,
        apiKey,
        redactor,
        fetchFn: fetchFn || undefined,
      });
      await postToWebview({
        type: 'offlineChatResult',
        mode: aiRes.ok ? 'online_ai' : 'offline',
        replyMarkdown: aiRes.ok
          ? aiRes.answer
          : `Online AI Coach unavailable (${aiRes.reason || 'error'}).`,
      });
      return;
    }

    if (msg.type === 'setOnlineApiKey') {
      if (typeof onSetOnlineApiKey === 'function') {
        await onSetOnlineApiKey();
        requestedTab = 'setup';
        await renderPanel();
      }
      return;
    }

    if (msg.type === 'chooseNotepadFile') {
      if (typeof onChooseNotepadFile === 'function') {
        await onChooseNotepadFile();
        requestedTab = 'setup';
        await renderPanel();
      }
      return;
    }

    if (msg.type === 'enrichPluginsOnline') {
      const { config, capabilities } = getResolvedConfig();
      if (!capabilities.trusted) {
        await postToWebview({
          type: 'onlineEnrichResult',
          message: 'Workspace is untrusted; plugin scan and cache writes are disabled.',
        });
        return;
      }
      if (!config.online?.enabled || !config.online?.allowPluginLookup) {
        await postToWebview({
          type: 'onlineEnrichResult',
          message: 'Enable Online Mode and Open VSX Lookup in Setup Studio first.',
        });
        return;
      }
      const installed =
        typeof inspectPluginsFn === 'function' ? await Promise.resolve(inspectPluginsFn()) : [];
      const ids = installed.map((p) => p.id);
      const effectiveGlobalDir =
        config?.storage?.globalStoreEnabled !== false && typeof getGlobalStoreDir === 'function'
          ? getGlobalStoreDir()
          : activeGlobalStoreDir;
      const cachePath = resolvePluginCachePath(effectiveGlobalDir);
      const res = await fetchOpenVsxMetadata(ids, {
        onlineEnabled: true,
        allowPluginLookup: true,
        cachePath,
        clock,
        fetchFn: fetchFn || undefined,
      });
      requestedTab = 'plugins';
      await renderPanel();
      await postToWebview({
        type: 'onlineEnrichResult',
        message: `Enriched ${Object.keys(res.plugins).length} plugin(s) from Open VSX.`,
      });
      return;
    }

    if (msg.type === 'askAiDeepCoach') {
      const { config } = getResolvedConfig();
      if (!config.online?.enabled || !config.online?.allowAiCoach) {
        await postToWebview({ type: 'aiCoachResult', ok: false, reason: 'ai_coach_disabled' });
        return;
      }
      const apiKey =
        secretStorage && typeof secretStorage.get === 'function'
          ? await secretStorage.get(SECRET_ONLINE_API_KEY)
          : '';
      const { entries } = await resolveEntriesAndStore(config);
      const analysis = analyzeEntries(entries, config);
      const summaryPayload = {
        summary: analysis.summary,
        rolling: analysis.rolling,
        beforeAfterLessons: analysis.beforeAfterLessons,
        topProblems: (analysis.pareto?.items || []).slice(0, 5),
      };
      const aiRes = await requestAiDeepCoach({
        onlineEnabled: true,
        allowAiCoach: true,
        question: typeof msg.question === 'string' ? msg.question : '',
        summaryPayload,
        endpoint: config.online.aiEndpoint,
        apiKey,
        redactor,
        fetchFn: fetchFn || undefined,
      });
      await postToWebview({ type: 'aiCoachResult', ...aiRes });
      return;
    }

    if (msg.type === 'copyReportFormat') {
      const { config, capabilities } = getResolvedConfig();
      const liveTrusted = Boolean(vscode.workspace?.isTrusted === true && capabilities.trusted);
      const { entries } = await resolveEntriesAndStore(config);
      const analysis = analyzeEntries(entries, config);
      const activePlugins = liveTrusted ? cachedHubContext?.pluginReport || null : null;
      const {
        activeProjectXray,
        activeGraph,
        organizedChats,
        gapReport,
        behaviorProfile,
      } = buildMistakeLabState({
        entries,
        config,
        liveTrusted,
        useCached: liveTrusted,
      });
        const reports = await buildCopyPasteReport({
        entries,
        analysis,
        projectXray: activeProjectXray,
        graph: activeGraph,
        pluginReport: activePlugins,
        organizedChats,
        gapReport,
        behaviorProfile,
        projectJourney: liveTrusted ? cachedHubContext?.projectJourney || null : null,
        config,
        redactor,
      });
      const fmt =
        msg.format === 'pptOutline' || msg.format === 'plainText' || msg.format === 'htmlFragment'
          ? msg.format
          : 'markdown';
      const text = reports[fmt] || reports.markdown;
      const formatLabel =
        fmt === 'pptOutline'
          ? 'PPT Outline (8 Slides)'
          : fmt === 'plainText'
            ? 'Plain / Slack Report'
            : fmt === 'htmlFragment'
              ? 'HTML Fragment'
              : 'Full Markdown Report';
      if (typeof vscode.env?.clipboard?.writeText === 'function') {
        await vscode.env.clipboard.writeText(text);
      }
      await postToWebview({ type: 'copyReportResult', ok: true, formatLabel, text });
      vscode.window.showInformationMessage(`VibeLog: Copied ${formatLabel} to clipboard.`);
      return;
    }

    if (!vscode.workspace.isTrusted || !activeWorkspaceRoot) {
      if (msg.type === 'importChatTranscript' || msg.type === 'pickImportChatFile') {
        await postToWebview({
          type: 'importChatResult',
          ok: false,
          error: 'Workspace is untrusted or closed; transcript import is disabled.',
        });
      } else if (msg.type === 'exportPptx') {
        await postToWebview({
          type: 'pptxExportResult',
          ok: false,
          error: 'Workspace is untrusted or closed; PPTX export is disabled.',
        });
      } else if (msg.type === 'syncBehaviorAgents') {
        await postToWebview({
          type: 'behaviorSyncResult',
          ok: false,
          message: 'Workspace is untrusted or closed; AGENTS.md sync is disabled.',
        });
      }
      vscode.window.showWarningMessage(
        'VibeLog: Write/export actions are disabled in untrusted workspaces.'
      );
      return;
    }

    try {
      if (msg.type === 'confirmAttachment') {
        const saved = await savePastedPngAttachment(
          activeWorkspaceRoot,
          {
            entry_id: msg.entryId,
            pngData: msg.pngBase64,
            confirmed: true,
          },
          { clock }
        );
        if (typeof onMirrorEvent === 'function') {
          try {
            const entries = await readEntries(activeWorkspaceRoot);
            const target = entries.find((e) => e.entry_id === saved.entry_id) || {
              entry_id: saved.entry_id,
              workspace_name: path.basename(activeWorkspaceRoot),
            };
            await onMirrorEvent({
              entry: target,
              eventType: 'attachment',
              screenshotPaths: [saved.relativePath],
              eventTimestamp: saved.delta?.event_timestamp,
            });
          } catch (mirrorErr) {
            outputChannel.appendLine(`[notepad-error] ${mirrorErr.message}`);
          }
        }
        vscode.window.showInformationMessage(
          `VibeLog: Saved ${saved.relativePath} (${Math.round(saved.bytes / 1024)} KB).`
        );
        await renderPanel();
      } else if (msg.type === 'saveChartAsset') {
        const saved = await saveSingleChartAsset(
          activeWorkspaceRoot,
          {
            chartName: msg.chartName,
            format: msg.format,
            data: msg.data,
          },
          clock
        );
        vscode.window.showInformationMessage(`VibeLog: Saved ${saved.fileName}.`);
      } else if (msg.type === 'exportBundle') {
        const { config } = getResolvedConfig();
        const entries = await readEntries(activeWorkspaceRoot);
        const result = await exportReportBundle(activeWorkspaceRoot, entries, config, {
          clock,
          pngAssets: msg.pngAssets,
          projectJourney: cachedHubContext?.projectJourney || null,
        });
        if (typeof onReportExported === 'function') {
          try {
            const mdText = await fsPromises.readFile(path.join(result.bundleDir, 'report.md'), 'utf8');
            await onReportExported({
              projectName: path.basename(activeWorkspaceRoot),
              type: 'markdown',
              content: mdText,
              sourcePath: path.join(result.bundleDir, 'report.md'),
            });
            await renderPanel();
          } catch {
            // do not fail bundle export if mirror notification throws
          }
        }
        vscode.window.showInformationMessage(
          `VibeLog: Exported ${result.writtenFiles.length} files to ${result.bundleDir}`
        );
      } else if (msg.type === 'saveProjectGoal') {
        const rawGoal = typeof msg.goalText === 'string' ? msg.goalText.trim().slice(0, 2000) : '';
        if (!redactor || typeof redactor.redactText !== 'function') {
          throw new Error('Fail-closed policy: redactor unavailable for GOAL.md write.');
        }
        const scrubbedGoal = rawGoal ? (await redactor.redactText(rawGoal)).text.trim() : '';
        const vibelogDir = assertPathInsideDir(
          path.resolve(activeWorkspaceRoot),
          path.join(path.resolve(activeWorkspaceRoot), '.vibelog')
        );
        const goalPath = assertPathInsideDir(vibelogDir, path.join(vibelogDir, 'GOAL.md'));
        await fsPromises.mkdir(vibelogDir, { recursive: true });
        await fsPromises.writeFile(goalPath, scrubbedGoal ? `${scrubbedGoal}\n` : '', 'utf8');
        cachedHubContext = null;
        requestedTab = 'journey';
        await renderPanel();
        await postToWebview({
          type: 'projectGoalSaved',
          ok: true,
          goalText: scrubbedGoal,
        });
        vscode.window.showInformationMessage('VibeLog: Saved Final End-Product Goal to .vibelog/GOAL.md.');
      } else if (msg.type === 'rebuildGraph') {
        if (typeof collectHubContextFn === 'function') {
          const { entries } = await resolveEntriesAndStore(getResolvedConfig().config);
          cachedHubContext = await collectHubContextFn({
            workspaceRoot: activeWorkspaceRoot,
            entries,
            syncHub: true,
          });
          cachedHubRoot = activeWorkspaceRoot;
          await postToWebview({ type: 'graphUpdated', graph: cachedHubContext?.graph || null });
          await renderPanel();
        }
      } else if (msg.type === 'openFileAtNode') {
        if (typeof msg.filePath === 'string' && msg.filePath.trim()) {
          const rawRel = msg.filePath.trim();
          const candidate = path.resolve(activeWorkspaceRoot, rawRel);
          const realRoot = await fsPromises.realpath(activeWorkspaceRoot);
          const realTarget = await fsPromises.realpath(candidate);
          const cmpRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
          const cmpTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
          const prefix = cmpRoot.endsWith(path.sep) ? cmpRoot : `${cmpRoot}${path.sep}`;
          if (!cmpTarget.startsWith(prefix)) {
            throw new Error('Blocked path traversal outside workspace root');
          }
          if (typeof vscode.workspace?.openTextDocument === 'function' && typeof vscode.window?.showTextDocument === 'function') {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(realTarget));
            await vscode.window.showTextDocument(doc);
          }
        }
      } else if (msg.type === 'importChatTranscript') {
        const res = await importChatTranscript({
          rawText: typeof msg.rawText === 'string' ? msg.rawText : '',
          format: typeof msg.format === 'string' ? msg.format : 'auto',
          chatTitle: typeof msg.chatTitle === 'string' && msg.chatTitle.trim() ? msg.chatTitle.trim() : null,
          sourceLabel: 'webview-paste',
          workspaceRoot: activeWorkspaceRoot,
          redactor,
          clock,
        });
        cachedHubContext = null;
        requestedTab = 'mistakes';
        await renderPanel();
        await postToWebview({ type: 'importChatResult', ok: true, ...res });
        vscode.window.showInformationMessage(
          `VibeLog: Imported ${res.importedCount} turn(s) (${res.skippedDuplicatesCount} duplicate(s) skipped).`
        );
      } else if (msg.type === 'pickImportChatFile') {
        if (typeof vscode.window?.showOpenDialog !== 'function') {
          await postToWebview({
            type: 'importChatResult',
            ok: false,
            error: 'File picker API unavailable.',
          });
          return;
        }
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: 'Import Chat Transcript',
          filters: { 'Chat Transcripts': ['md', 'json', 'jsonl', 'txt'] },
        });
        const filePath = picked && picked[0] && picked[0].fsPath ? picked[0].fsPath : null;
        if (!filePath) {
          return;
        }
        const res = await importChatTranscript({
          filePath,
          workspaceRoot: activeWorkspaceRoot,
          redactor,
          clock,
        });
        cachedHubContext = null;
        requestedTab = 'mistakes';
        await renderPanel();
        await postToWebview({ type: 'importChatResult', ok: true, ...res });
        vscode.window.showInformationMessage(
          `VibeLog: Imported ${res.importedCount} turn(s) from ${path.basename(filePath)}.`
        );
      } else if (msg.type === 'updateExpectedOutcome') {
        const entryId = typeof msg.entryId === 'string' ? msg.entryId.trim() : '';
        if (!entryId) {
          throw new Error('Missing target entryId for expected outcome update.');
        }
        const expectedOutcome = typeof msg.expectedOutcome === 'string' ? msg.expectedOutcome : '';
        const updated = await appendExpectedOutcomeUpdate(activeWorkspaceRoot, entryId, expectedOutcome, {
          redactor,
          clock,
        });
        cachedHubContext = null;
        requestedTab = 'mistakes';
        await renderPanel();
        await postToWebview({
          type: 'expectedOutcomeSaved',
          ok: true,
          entryId: updated.entry_id,
          expectedOutcome: updated.expected_outcome || '',
        });
      } else if (msg.type === 'exportPptx') {
        const { config } = getResolvedConfig();
        const { entries } = await resolveEntriesAndStore(config);
        const analysis = analyzeEntries(entries, config);
        if (!cachedHubContext && typeof collectHubContextFn === 'function') {
          cachedHubContext = await collectHubContextFn({ workspaceRoot: activeWorkspaceRoot, entries });
          cachedHubRoot = activeWorkspaceRoot;
        }
        const activePlugins = cachedHubContext?.pluginReport || null;
        const {
          activeProjectXray,
          activeGraph,
          organizedChats,
          gapReport,
          behaviorProfile,
        } = buildMistakeLabState({
          entries,
          config,
          liveTrusted: true,
          useCached: true,
        });
        const res = await exportPresentationPptx({
          workspaceRoot: activeWorkspaceRoot,
          isTrusted: true,
          entries,
          analysis,
          projectXray: activeProjectXray,
          graph: activeGraph,
          pluginReport: activePlugins,
          organizedChats,
          gapReport,
          behaviorProfile,
          projectJourney: cachedHubContext?.projectJourney || null,
          config,
          redactor,
          clock,
        });
        if (typeof onReportExported === 'function') {
          try {
            const pptxBytes = await fsPromises.readFile(res.outputPath);
            await onReportExported({
              projectName: path.basename(activeWorkspaceRoot),
              type: 'pptx',
              content: pptxBytes,
              sourcePath: res.outputPath,
            });
            await renderPanel();
          } catch {
            // do not fail PPTX export if visible mirror fails
          }
        }
        await postToWebview({
          type: 'pptxExportResult',
          ok: true,
          outputPath: res.outputPath,
          slideCount: res.slideCount,
          bytes: res.bytes,
        });
        vscode.window.showInformationMessage(
          `VibeLog: Exported ${res.slideCount}-slide PowerPoint deck to ${res.outputPath}`
        );
      } else if (msg.type === 'syncBehaviorAgents') {
        if (typeof onSyncBehaviorAgents === 'function') {
          const syncRes = await onSyncBehaviorAgents(activeWorkspaceRoot);
          await postToWebview({
            type: 'behaviorSyncResult',
            ok: Boolean(syncRes?.applied),
            message: syncRes?.message || 'Completed AGENTS.md behavior check.',
          });
        }
      }
    } catch (err) {
      outputChannel.appendLine(`[webview-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog Webview action failed: ${err.message}`);
    }
  }

  async function openDashboard(options = {}) {
    if (options && typeof options.initialTab === 'string') {
      requestedTab = options.initialTab;
    } else {
      requestedTab = 'overview';
    }

    const workspaceRoot = getWorkspaceRoot();
    const resolvedCfg = getResolvedConfig();
    const globalStoreDir =
      resolvedCfg?.config?.storage?.globalStoreEnabled !== false &&
      typeof getGlobalStoreDir === 'function'
        ? getGlobalStoreDir()
        : null;

    if (!workspaceRoot && !globalStoreDir) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    const primaryStoreRoot = workspaceRoot || globalStoreDir;
    const { mediaDir } = getTelemetryPaths(primaryStoreRoot);

    const viewColumnOne = vscode.ViewColumn?.One ?? 1;
    if (
      activePanel &&
      activeWorkspaceRoot === (workspaceRoot || null) &&
      activeGlobalStoreDir === (globalStoreDir || null)
    ) {
      activePanel.reveal(viewColumnOne);
      await renderPanel();
      return;
    }

    if (activePanel) {
      activePanel.dispose();
    }

    requestedScope = null;
    activeWorkspaceRoot = workspaceRoot || null;
    activeGlobalStoreDir = globalStoreDir || null;
    activePanel = vscode.window.createWebviewPanel(
      'vibelog.dashboard',
      'VibeLog Analytics',
      viewColumnOne,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        // Restrict strictly to .vibelog/media only
        localResourceRoots: [vscode.Uri.file(mediaDir)],
      }
    );

    activePanel.onDidDispose(() => {
      activePanel = null;
      activeWorkspaceRoot = null;
      activeGlobalStoreDir = null;
      requestedScope = null;
      requestedTab = 'overview';
    });

    activePanel.webview.onDidReceiveMessage((msg) =>
      handleMessage(msg).catch((err) => {
        outputChannel.appendLine(`[webview-fatal] ${err.message}`);
      })
    );

    await renderPanel();
  }

  async function refreshIfOpen(options = {}) {
    if (options && options.hubContext) {
      cachedHubContext = options.hubContext;
      cachedHubRoot = activeWorkspaceRoot;
    } else if (options && options.invalidateHubCache) {
      cachedHubContext = null;
    }
    if (activePanel) {
      await renderPanel();
    }
  }

  function setHubContext(hubContext, workspaceRoot = null) {
    cachedHubContext = hubContext || null;
    cachedHubRoot = workspaceRoot || activeWorkspaceRoot;
  }

  function dispose() {
    if (activePanel) {
      activePanel.dispose();
      activePanel = null;
      activeWorkspaceRoot = null;
      activeGlobalStoreDir = null;
      cachedHubContext = null;
      cachedHubRoot = null;
      requestedScope = null;
      requestedTab = 'overview';
    }
  }

  return {
    dispose,
    openDashboard,
    refreshIfOpen,
    setHubContext,
  };
}

module.exports = {
  SECRET_ONLINE_API_KEY,
  createDashboardController,
  normalizeEndpointInput,
};
