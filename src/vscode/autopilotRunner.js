'use strict';

const path = require('node:path');
const {
  cloneDefaultProfile,
  evaluateAutoTriggers,
  executeAutopilotOrder,
  inferAutoRating,
  loadAutopilotProfile,
  matchesAnyIgnoreGlob,
  saveAutopilotProfile,
  shouldSkipEmptyAutopilotSession,
} = require('../core/autopilot');
const { normalizeRelativePath } = require('../core/diagnostics');

const DEFAULT_EDIT_DEBOUNCE_MS = 800;
const DEFAULT_COMMIT_DEBOUNCE_MS = 450;

/**
 * Hands-free Autopilot runner active when:
 *   1. User Setting `vibelog.autopilot.enabled === true`
 *   2. `~/.vibelog/autopilot-profile.json` has `configured === true`
 *   3. `isTrusted === true`
 */
function createAutopilotRunner({
  vscodeApi = null,
  sessionManager,
  outputChannel = null,
  getConfig,
  getIsTrusted,
  getWorkspaceRoot,
  getProfilePath = null,
  redactor = null,
  onRunCycle = null,
  onStatusChanged = null,
  editDebounceMs = DEFAULT_EDIT_DEBOUNCE_MS,
  commitDebounceMs = DEFAULT_COMMIT_DEBOUNCE_MS,
} = {}) {
  const vsc = vscodeApi || require('vscode');
  let profile = cloneDefaultProfile();
  let paused = false;
  let busy = false;
  let disposed = false;
  let lastRunSummary = null;
  let sessionsSinceCompound = 0;
  const savedFilesInSession = new Set();

  let saveTimer = null;
  let idleTimer = null;
  let commitTimer = null;
  let headWatcher = null;
  let saveListener = null;

  function resolveProfileTargetPath() {
    return typeof getProfilePath === 'function' ? getProfilePath() : undefined;
  }

  function getStatus() {
    const cfg = typeof getConfig === 'function' ? getConfig() : null;
    const enabledSetting = Boolean(cfg?.autopilot?.enabled);
    const trusted = typeof getIsTrusted === 'function' ? getIsTrusted() === true : false;
    const effectiveEnabled = Boolean(enabledSetting && profile.configured && trusted);
    return {
      enabledSetting,
      configured: Boolean(profile.configured),
      trusted,
      effectiveEnabled,
      paused,
      busy,
      order: [...(profile.order || [])],
      lastRunSummary,
      sessionsSinceCompound,
    };
  }

  function notifyStatus() {
    if (typeof onStatusChanged === 'function') {
      Promise.resolve(onStatusChanged(getStatus())).catch(() => {});
    }
  }

  async function refreshProfile() {
    try {
      const prevConfigured = Boolean(profile.configured);
      const loaded = await loadAutopilotProfile({ profilePath: resolveProfileTargetPath() });
      profile = loaded.profile;
      syncWatchers();
      if (loaded.exists || profile.configured !== prevConfigured) {
        notifyStatus();
      }
      return profile;
    } catch (err) {
      outputChannel?.appendLine?.(`[autopilot] Could not load profile: ${err.message}`);
      return profile;
    }
  }

  async function updateProfile(nextProfileInput) {
    const saved = await saveAutopilotProfile(nextProfileInput, {
      profilePath: resolveProfileTargetPath(),
      redactor,
    });
    profile = saved.profile;
    syncWatchers();
    notifyStatus();
    return saved;
  }

  function clearTimers() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
  }

  function disposeWatchers() {
    clearTimers();
    if (saveListener && typeof saveListener.dispose === 'function') {
      saveListener.dispose();
      saveListener = null;
    }
    if (headWatcher && typeof headWatcher.dispose === 'function') {
      headWatcher.dispose();
      headWatcher = null;
    }
  }

  function scheduleIdleCheck() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const status = getStatus();
    if (disposed || !status.effectiveEnabled || paused) {
      return;
    }
    const delayMs = Math.max(60_000, (profile.rules?.idleTimeoutMinutes || 15) * 60_000);
    idleTimer = setTimeout(() => {
      handleIdleTrigger().catch(() => {});
    }, delayMs);
    if (typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  async function runAutomatedEnd(reason, triggerContext = {}) {
    const status = getStatus();
    if (disposed || !status.effectiveEnabled || paused || busy) {
      return { ran: false, reason: 'inactive_or_busy' };
    }
    busy = true;
    notifyStatus();
    try {
      const active = sessionManager?.getActiveSessionSummary?.();
      let endedEntry = null;
      if (active) {
        const trackedFiles = Array.from(
          new Set([
            ...(Array.isArray(active.filesTouched) ? active.filesTouched : []),
            ...(active.activeFile ? [active.activeFile] : []),
            ...savedFilesInSession,
          ])
        ).filter((f) => !matchesAnyIgnoreGlob(f, profile.rules?.ignoreGlobs || []));

        const isAutomatedStart =
          active.capture_source === 'autopilot' ||
          String(active.prompt || '').startsWith('Autopilot ') ||
          !String(active.prompt || '').trim();
        const emptyAuto =
          isAutomatedStart &&
          shouldSkipEmptyAutopilotSession({
            prompt: '',
            filesTouched: trackedFiles,
            linesAdded: active.linesAdded || 0,
            linesRemoved: active.linesRemoved || 0,
            errorsFixed: active.liveErrorsDelta?.errors_fixed || 0,
            errorsAdded: active.liveErrorsDelta?.errors_added || 0,
            ignoreGlobs: profile.rules?.ignoreGlobs,
          });

        if (emptyAuto && typeof sessionManager.discardActiveSession === 'function') {
          await sessionManager.discardActiveSession();
          savedFilesInSession.clear();
          lastRunSummary = `${reason}: skipped empty automated session (0 non-ignored changes)`;
          return { ran: true, skippedEmptySession: true, endedEntry: null };
        }

        const autoDecision = profile.rules?.autoRateWhenSilent
          ? inferAutoRating({
              errors_added: active.liveErrorsDelta?.errors_added || 0,
              errors_fixed: active.liveErrorsDelta?.errors_fixed || 0,
              files_touched: trackedFiles,
            })
          : { rating: 'partly', rating_source: 'auto', reason: 'Ended by Autopilot' };

        if (typeof sessionManager.endSession === 'function') {
          endedEntry = await sessionManager.endSession({
            rating: autoDecision.rating,
            rating_source: autoDecision.rating_source,
            summary: `Autopilot (${reason}): ${autoDecision.reason}`,
            output: `Autopilot (${reason}): ${autoDecision.reason}`,
            capture_source: 'autopilot',
          });
          savedFilesInSession.clear();
          sessionsSinceCompound += 1;
        }
      }

      const stageOrderResult = await executeAutopilotOrder({
        profile,
        handlers: typeof onRunCycle === 'function' ? onRunCycle(triggerContext) : {},
        context: { reason, endedEntry, ...triggerContext },
      });

      lastRunSummary = `${reason}: ran [${stageOrderResult.executedOrder.join(' -> ')}]${
        stageOrderResult.errorsCount > 0 ? ` (${stageOrderResult.errorsCount} warning)` : ''
      }`;
      return { ran: true, endedEntry, stageOrderResult };
    } catch (err) {
      lastRunSummary = `${reason} failed: ${err.message}`;
      outputChannel?.appendLine?.(`[autopilot] Run error: ${err.message}`);
      return { ran: false, error: err.message };
    } finally {
      busy = false;
      notifyStatus();
    }
  }

  async function handleSaveDocument(doc) {
    const status = getStatus();
    const workspaceRoot = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : null;
    if (disposed || !status.effectiveEnabled || paused || !workspaceRoot || !doc?.uri?.fsPath) {
      return;
    }
    const relPath = normalizeRelativePath(doc.uri.fsPath, workspaceRoot);
    const trigger = evaluateAutoTriggers({
      profile,
      filePath: relPath,
      eventKind: 'save',
      sessionsSinceCompound,
    });
    if (trigger.shouldIgnore) {
      return;
    }

    if (relPath) {
      savedFilesInSession.add(relPath);
    }

    scheduleIdleCheck();

    if (!trigger.shouldAutoStart) {
      return;
    }
    if (saveTimer) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const st = getStatus();
      if (disposed || !st.effectiveEnabled || paused) return;
      if (sessionManager?.getActiveSessionSummary?.()) {
        return;
      }
      try {
        if (typeof sessionManager?.startSession === 'function') {
          await sessionManager.startSession({
            prompt: `Autopilot coding session on ${relPath}`,
            activeFile: doc.uri.fsPath,
            capture_source: 'autopilot',
          });
          lastRunSummary = `Auto-started session on save (${relPath})`;
          notifyStatus();
        }
      } catch (err) {
        outputChannel?.appendLine?.(`[autopilot] Auto-start skipped: ${err.message}`);
      }
    }, editDebounceMs);
    if (typeof saveTimer.unref === 'function') {
      saveTimer.unref();
    }
  }

  async function handleIdleTrigger() {
    const trigger = evaluateAutoTriggers({
      profile,
      eventKind: 'idle',
      idleMinutes: profile.rules?.idleTimeoutMinutes || 15,
      sessionsSinceCompound,
    });
    if (!trigger.shouldAutoEnd) {
      return;
    }
    if (sessionManager?.getActiveSessionSummary?.()) {
      await runAutomatedEnd('idle_timeout');
    }
  }

  function handleCommitEvent() {
    const status = getStatus();
    if (disposed || !status.effectiveEnabled || paused) {
      return;
    }
    const trigger = evaluateAutoTriggers({
      profile,
      eventKind: 'commit',
      sessionsSinceCompound,
    });
    if (!trigger.shouldAutoEnd) {
      return;
    }
    if (commitTimer) {
      clearTimeout(commitTimer);
    }
    commitTimer = setTimeout(() => {
      commitTimer = null;
      runAutomatedEnd('git_commit').catch(() => {});
    }, commitDebounceMs);
    if (typeof commitTimer.unref === 'function') {
      commitTimer.unref();
    }
  }

  function syncWatchers() {
    disposeWatchers();
    const status = getStatus();
    const workspaceRoot = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : null;
    if (disposed || !status.effectiveEnabled || paused || !workspaceRoot) {
      return;
    }

    if (typeof vsc.workspace?.onDidSaveTextDocument === 'function') {
      saveListener = vsc.workspace.onDidSaveTextDocument((doc) => {
        void handleSaveDocument(doc);
      });
    }

    if (profile.rules?.autoEndOnCommit && typeof vsc.workspace?.createFileSystemWatcher === 'function') {
      try {
        const pattern =
          typeof vsc.RelativePattern === 'function'
            ? new vsc.RelativePattern(path.join(workspaceRoot, '.git', 'logs'), 'HEAD')
            : '**/.git/logs/HEAD';
        headWatcher = vsc.workspace.createFileSystemWatcher(pattern);
        if (headWatcher) {
          headWatcher.onDidChange?.(() => handleCommitEvent());
          headWatcher.onDidCreate?.(() => handleCommitEvent());
        }
      } catch {
        // Non-git or mock test environment without RelativePattern
      }
    }

    scheduleIdleCheck();
  }

  function setPaused(nextPaused) {
    paused = Boolean(nextPaused);
    syncWatchers();
    notifyStatus();
    return getStatus();
  }

  async function flushAndDispose() {
    disposed = true;
    disposeWatchers();
  }

  return {
    flushAndDispose,
    getProfile: () => profile,
    getStatus,
    handleCommitEvent,
    handleIdleTrigger,
    handleSaveDocument,
    refreshProfile,
    runAutomatedEnd,
    setPaused,
    syncWatchers,
    updateProfile,
  };
}

module.exports = {
  createAutopilotRunner,
};
