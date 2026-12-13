'use strict';

/**
 * Manages VibeLog session lifecycle (`startSession`, `endSession`, conversational
 * `startWithPrompt`, `endWithOutcome`, `appendNote`, synchronous `getActiveSessionSummary`),
 * plus workspace-trusted Git commit detection and editor idle prompts.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { analyzeEntries, jaccardSimilarity, scoreEntry, tokenizeForRetry } = require('../core/analyzer');
const { DEFAULT_CONFIG } = require('../core/config');
const { diffDiagnosticSnapshots, normalizeRelativePath } = require('../core/diagnostics');
const { appendEntry, appendNoteUpdate, appendRatingUpdate, readActiveLessonVersion, readEntries } = require('../core/telemetry');
const { createClock, parseIsoWithOffset } = require('../core/time');
const { runGit } = require('./gitSnapshot');

const ACTIVE_SESSION_KEY = 'vibelog.activeSession';
const DEFAULT_COMMIT_DEBOUNCE_MS = 800;
const SNOOZE_MS = 10 * 60_000;

async function detectActiveLessonVersion(workspaceRoot) {
  return readActiveLessonVersion(workspaceRoot);
}

/**
 * Manages explicit Start Session / End Session lifecycle with git + diagnostics
 * snapshots at both boundaries and pure core scoring on completion, alongside
 * conversational UX methods and commit/idle monitors.
 */
function createSessionManager({
  workspaceState,
  redactor,
  clock = createClock(),
  captureGitStart,
  captureGitEnd,
  collectDiagnosticsSnapshot,
  detectIde,
  getWorkspaceRoot,
  getWorkspaceName,
  getIsTrusted,
  getConfig,
  getActiveEditorContext,
  getActivePluginIds = null,
  readHeadSha,
  onSessionChanged,
  onMirrorEvent = null,
  vscodeApi,
  commitDebounceMs = DEFAULT_COMMIT_DEBOUNCE_MS,
  snoozeMs = SNOOZE_MS,
  idleTimeoutMs = null,
}) {
  let _monitorsStarted = false;
  let _disposed = false;
  let _idleTimer = null;
  let _commitDebounceTimer = null;
  let _commitPromptInFlight = false;
  let _idlePromptInFlight = false;
  let _hostDisposables = [];

  function resolveVscode() {
    if (vscodeApi) return vscodeApi;
    try {
      return require('vscode');
    } catch {
      return null;
    }
  }

  function resolveWorkspaceRoot(explicit) {
    if (explicit !== undefined) return explicit;
    if (typeof getWorkspaceRoot === 'function') return getWorkspaceRoot();
    const vsc = resolveVscode();
    const folders = vsc?.workspace?.workspaceFolders;
    return folders && folders.length > 0 ? folders[0].uri.fsPath : null;
  }

  function resolveWorkspaceName(explicit, workspaceRoot) {
    if (explicit !== undefined) return explicit;
    if (typeof getWorkspaceName === 'function') return getWorkspaceName();
    return workspaceRoot ? path.basename(workspaceRoot) : null;
  }

  function resolveIsTrusted(explicit) {
    if (explicit !== undefined) return explicit === true;
    if (typeof getIsTrusted === 'function') return getIsTrusted() === true;
    const vsc = resolveVscode();
    return vsc?.workspace?.isTrusted === true;
  }

  function resolveConfigValue(explicit) {
    if (explicit !== undefined) return explicit;
    if (typeof getConfig === 'function') return getConfig();
    return null;
  }

  function clearIdleTimer() {
    if (_idleTimer) {
      clearTimeout(_idleTimer);
      _idleTimer = null;
    }
  }

  function clearCommitTimer() {
    if (_commitDebounceTimer) {
      clearTimeout(_commitDebounceTimer);
      _commitDebounceTimer = null;
    }
  }

  async function readCurrentHeadSha(workspaceRoot) {
    if (typeof readHeadSha === 'function') {
      return readHeadSha(workspaceRoot);
    }
    const res = await runGit(['rev-parse', 'HEAD'], workspaceRoot);
    return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
  }

  function scheduleIdleTimer(customDelayMs = null) {
    clearIdleTimer();
    if (_disposed || !_monitorsStarted) {
      return;
    }
    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      return;
    }

    const cfg = resolveConfigValue();
    const idleMinutes = Math.max(5, Math.min(120, Number(cfg?.ux?.idlePromptMinutes) || 20));
    const delayMs =
      typeof customDelayMs === 'number' && customDelayMs > 0
        ? customDelayMs
        : typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0
          ? idleTimeoutMs
          : idleMinutes * 60_000;

    _idleTimer = setTimeout(() => {
      handleIdleTimeout().catch(() => {});
    }, delayMs);
    if (typeof _idleTimer.unref === 'function') {
      _idleTimer.unref();
    }
  }

  async function handleIdleTimeout() {
    if (_disposed || _idlePromptInFlight) {
      return;
    }
    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      return;
    }
    const vsc = resolveVscode();
    if (!vsc || !vsc.window || typeof vsc.window.showInformationMessage !== 'function') {
      return;
    }

    _idlePromptInFlight = true;
    try {
      const choice = await vsc.window.showInformationMessage(
        'VibeLog: No edits detected recently. Still working on this session?',
        'Still going',
        'End: Worked',
        'End: Failed',
        'Snooze 10min'
      );

      if (_disposed) return;

      if (choice === 'End: Worked') {
        await endWithOutcome('worked', 'Ended after idle check');
        onSessionChanged?.();
      } else if (choice === 'End: Failed') {
        await endWithOutcome('failed', 'Ended after idle check');
        onSessionChanged?.();
      } else if (choice === 'Snooze 10min') {
        scheduleIdleTimer(snoozeMs);
      } else {
        // "Still going" or dismissed
        scheduleIdleTimer();
      }
    } finally {
      _idlePromptInFlight = false;
    }
  }

  async function checkCommitTransition() {
    if (_disposed || _commitPromptInFlight) {
      return;
    }
    const workspaceRoot = resolveWorkspaceRoot();
    const isTrusted = resolveIsTrusted();
    const cfg = resolveConfigValue();
    if (!workspaceRoot || !isTrusted || cfg?.ux?.autoDetectCommit !== true) {
      return;
    }

    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      return;
    }

    const latestHeadSha = await readCurrentHeadSha(workspaceRoot);
    if (!latestHeadSha || latestHeadSha === active.lastSeenHeadSha) {
      return;
    }

    // Record seen SHA before showing prompt so one commit never triggers duplicate dialogs
    const updatedActive = { ...active, lastSeenHeadSha: latestHeadSha };
    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, updatedActive);
    }

    const vsc = resolveVscode();
    if (!vsc || !vsc.window || typeof vsc.window.showInformationMessage !== 'function') {
      return;
    }

    _commitPromptInFlight = true;
    try {
      const choice = await vsc.window.showInformationMessage(
        'VibeLog: Commit detected. End session now?',
        'Worked',
        'Partly Worked',
        'Failed',
        'Keep Going'
      );

      if (_disposed) return;

      if (choice === 'Worked') {
        await endWithOutcome('worked', 'Auto-ended after Git commit');
        onSessionChanged?.();
      } else if (choice === 'Partly Worked') {
        await endWithOutcome('partly', 'Auto-ended after Git commit');
        onSessionChanged?.();
      } else if (choice === 'Failed') {
        await endWithOutcome('failed', 'Auto-ended after Git commit');
        onSessionChanged?.();
      }
    } finally {
      _commitPromptInFlight = false;
    }
  }

  function scheduleCommitCheck() {
    if (_disposed || !_monitorsStarted) return;
    clearCommitTimer();
    _commitDebounceTimer = setTimeout(() => {
      checkCommitTransition().catch(() => {});
    }, commitDebounceMs);
    if (typeof _commitDebounceTimer.unref === 'function') {
      _commitDebounceTimer.unref();
    }
  }

  function teardownHostWatchers() {
    clearCommitTimer();
    clearIdleTimer();
    while (_hostDisposables.length > 0) {
      const d = _hostDisposables.pop();
      if (d && typeof d.dispose === 'function') {
        d.dispose();
      }
    }
  }

  /**
   * Synchronizes Git commit watchers and editor text-edit idle listeners with
   * current Workspace Trust, active session status, and UX settings.
   */
  function syncMonitors() {
    teardownHostWatchers();
    if (_disposed) return;

    const vsc = resolveVscode();
    if (!vsc || !vsc.workspace) return;

    _monitorsStarted = true;
    const workspaceRoot = resolveWorkspaceRoot();
    const isTrusted = resolveIsTrusted();
    const cfg = resolveConfigValue();
    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;

    if (active && typeof vsc.workspace.onDidChangeTextDocument === 'function') {
      const editSub = vsc.workspace.onDidChangeTextDocument((event) => {
        if (event?.document?.uri?.scheme === 'file') {
          scheduleIdleTimer();
        }
      });
      _hostDisposables.push(editSub);
      scheduleIdleTimer();
    }

    if (
      active &&
      workspaceRoot &&
      isTrusted &&
      cfg?.ux?.autoDetectCommit === true &&
      typeof vsc.workspace.createFileSystemWatcher === 'function'
    ) {
      const makePattern = (rel) =>
        typeof vsc.RelativePattern === 'function'
          ? new vsc.RelativePattern(workspaceRoot, rel)
          : path.join(workspaceRoot, rel);

      for (const rel of ['.git/logs/HEAD', '.git/HEAD']) {
        const watcher = vsc.workspace.createFileSystemWatcher(makePattern(rel));
        if (watcher) {
          if (typeof watcher.onDidChange === 'function') {
            _hostDisposables.push(watcher.onDidChange(() => scheduleCommitCheck()));
          }
          if (typeof watcher.onDidCreate === 'function') {
            _hostDisposables.push(watcher.onDidCreate(() => scheduleCommitCheck()));
          }
          _hostDisposables.push(watcher);
        }
      }
    }
  }

  async function startSession(opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    const workspaceName = resolveWorkspaceName(opts.workspaceName, workspaceRoot);
    const prompt = opts.prompt || '';
    const tags = Array.isArray(opts.tags) ? opts.tags : [];
    const model = opts.model ?? null;
    const activeFile = opts.activeFile ?? null;
    const language = opts.language ?? null;
    const captureSource =
      typeof opts.capture_source === 'string' && opts.capture_source.trim()
        ? opts.capture_source.trim()
        : 'session';
    if (!isTrusted) {
      throw new Error('Cannot start VibeLog session in an untrusted workspace');
    }
    if (!workspaceRoot) {
      throw new Error('Open a workspace folder before starting a VibeLog session');
    }

    const entryId = `vl_${crypto.randomUUID()}`;
    const sessionId = `sess_${crypto.randomUUID()}`;
    const startedAt = clock.nowIso();

    const [gitStart, diagBefore, lessonVersion] = await Promise.all([
      captureGitStart(workspaceRoot, { isTrusted }),
      Promise.resolve(collectDiagnosticsSnapshot(workspaceRoot)),
      detectActiveLessonVersion(workspaceRoot),
    ]);

    const normalizedActiveFile = activeFile
      ? normalizeRelativePath(activeFile, workspaceRoot)
      : null;

    const activePluginsStart =
      typeof getActivePluginIds === 'function' ? getActivePluginIds() : [];

    const record = await appendEntry(
      workspaceRoot,
      {
        entry_id: entryId,
        event_type: 'session_start',
        timestamp: startedAt,
        event_timestamp: startedAt,
        session_id: sessionId,
        ide: detectIde(),
        model: model && model.trim() ? model.trim() : null,
        workspace_name: workspaceName || path.basename(workspaceRoot),
        active_file: normalizedActiveFile,
        language,
        capture_source: captureSource,
        git: gitStart,
        diagnostics: {
          before: diagBefore,
          after: [],
          errors_fixed: 0,
          errors_added: 0,
          error_codes_added: [],
          diagnostic_sources_fixed: {},
          diagnostic_sources_added: {},
        },
        plugins: {
          active_at_start: activePluginsStart,
          active_at_end: activePluginsStart,
          activated_in_session: [],
        },
        prompt: prompt || '',
        output: null,
        tags,
        lesson_version: lessonVersion,
      },
      { redactor, clock }
    );

    const activeState = {
      entry_id: entryId,
      session_id: sessionId,
      started_at: startedAt,
      gitStart,
      diagBefore,
      activePluginsStart,
      prompt: record.prompt,
      tags: record.tags,
      ide: record.ide,
      model: record.model,
      capture_source: captureSource,
      workspace_name: record.workspace_name,
      active_file: record.active_file,
      language: record.language,
      lesson_version: lessonVersion,
      notesCount: 0,
      lastSeenHeadSha: gitStart?.head_before || null,
    };

    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, activeState);
    }
    if (_monitorsStarted) {
      syncMonitors();
    }
    return activeState;
  }

  /**
   * Starts a session from conversational prompt input while guarding against
   * overwriting an already-active session.
   *
   * @param {string} [workDescription]
   * @param {Record<string, any>} [opts]
   */
  async function startWithPrompt(workDescription = '', opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    if (!isTrusted) {
      throw new Error('Cannot start VibeLog session in an untrusted workspace');
    }
    if (!workspaceRoot) {
      throw new Error('Open a workspace folder before starting a VibeLog session');
    }

    const existingActive = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (existingActive) {
      const err = new Error('A VibeLog session is already active');
      err.code = 'SESSION_ALREADY_ACTIVE';
      throw err;
    }

    const editorCtx =
      typeof getActiveEditorContext === 'function' ? getActiveEditorContext() : {};

    return startSession({
      workspaceRoot,
      workspaceName: resolveWorkspaceName(opts.workspaceName, workspaceRoot),
      isTrusted,
      prompt: typeof workDescription === 'string' ? workDescription.trim() : '',
      tags: Array.isArray(opts.tags) ? opts.tags : [],
      model: opts.model ?? null,
      activeFile: opts.activeFile ?? editorCtx?.activeFile ?? null,
      language: opts.language ?? editorCtx?.language ?? null,
    });
  }

  async function endSession(opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    const config = resolveConfigValue(opts.config);
    const output = opts.output !== undefined ? opts.output : opts.summary || '';
    const rating = opts.rating !== undefined ? opts.rating : null;
    const ratingSource = opts.rating_source ?? 'user';
    const summary = typeof opts.summary === 'string' && opts.summary.trim() ? opts.summary.trim() : null;
    const tags = opts.tags !== undefined ? opts.tags : null;
    if (!isTrusted) {
      throw new Error('Cannot end VibeLog session in an untrusted workspace');
    }
    if (!workspaceRoot) {
      throw new Error('Open a workspace folder before ending a VibeLog session');
    }

    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      const err = new Error('No active VibeLog session found. Run "VibeLog: Start Session" first.');
      err.code = 'NO_ACTIVE_SESSION';
      throw err;
    }

    const endedAt = clock.nowIso();
    const startParsed = parseIsoWithOffset(active.started_at);
    const endParsed = parseIsoWithOffset(endedAt);
    const durationSec =
      startParsed && endParsed
        ? Math.max(0, Math.round((endParsed.epochMs - startParsed.epochMs) / 1000))
        : null;

    const [gitEnd, diagAfter, existingEntries] = await Promise.all([
      captureGitEnd(workspaceRoot, active.gitStart, { isTrusted }),
      Promise.resolve(collectDiagnosticsSnapshot(workspaceRoot)),
      readEntries(workspaceRoot),
    ]);

    const diagDiff = diffDiagnosticSnapshots(active.diagBefore, diagAfter, workspaceRoot);

    // Determine retry chain against the most recent prior entry (excluding current session)
    const priorEntries = existingEntries
      .filter((e) => e.entry_id !== active.entry_id)
      .sort((a, b) => {
        const pa = parseIsoWithOffset(a.timestamp || '')?.epochMs ?? 0;
        const pb = parseIsoWithOffset(b.timestamp || '')?.epochMs ?? 0;
        return pa - pb;
      });

    let retriesCount = 0;
    let isRetry = false;
    let retryChainId = null;

    if (priorEntries.length > 0 && endParsed) {
      const priorAnalysis = analyzeEntries(priorEntries, config);
      const last = priorAnalysis.entries[priorAnalysis.entries.length - 1];
      const lastParsed = parseIsoWithOffset(last.timestamp || '');
      const windowMs = (config?.detectors?.retryWindowMinutes ?? 30) * 60_000;
      if (lastParsed && endParsed.epochMs - lastParsed.epochMs <= windowMs && endParsed.epochMs >= lastParsed.epochMs) {
        const prefixChars = config?.detectors?.retryPrefixChars ?? 2000;
        const sim = jaccardSimilarity(
          tokenizeForRetry(active.prompt || '', prefixChars),
          tokenizeForRetry(last.prompt || '', prefixChars)
        );
        if (sim >= (config?.detectors?.retryJaccardThreshold ?? 0.7)) {
          isRetry = true;
          let prevRetries = 0;
          for (let k = priorAnalysis.entries.length - 1; k >= 0; k -= 1) {
            if (priorAnalysis.entries[k].flags?.retry) {
              prevRetries += 1;
            } else {
              break;
            }
          }
          retriesCount = prevRetries + 1;
          retryChainId = last.retry_chain_id || `chain_${last.entry_id}`;
        }
      }
    }

    const isVague = (active.prompt || '').length < (config?.detectors?.vaguePromptChars ?? 30);
    const scored = scoreEntry(
      { rating, diagnostics: diagDiff },
      config.scoring,
      retriesCount
    );

    const activePluginsStart = Array.isArray(active.activePluginsStart)
      ? active.activePluginsStart
      : [];
    const activePluginsEnd =
      typeof getActivePluginIds === 'function' ? getActivePluginIds() : activePluginsStart;
    const activatedInSession = Array.from(
      new Set([...activePluginsStart, ...activePluginsEnd])
    ).sort();

    const completed = await appendEntry(
      workspaceRoot,
      {
        entry_id: active.entry_id,
        event_type: 'session_end',
        timestamp: endedAt,
        event_timestamp: endedAt,
        duration_sec: durationSec,
        session_id: active.session_id,
        retry_chain_id: retryChainId,
        ide: active.ide,
        model: active.model,
        workspace_name: active.workspace_name,
        active_file: active.active_file,
        language: active.language,
        capture_source: opts.capture_source || active.capture_source || 'session',
        git: gitEnd,
        diagnostics: diagDiff,
        plugins: {
          active_at_start: activePluginsStart,
          active_at_end: activePluginsEnd,
          activated_in_session: activatedInSession,
        },
        output,
        summary,
        rating,
        rating_source: ratingSource,
        score: scored.score,
        score_breakdown: scored.score_breakdown,
        flags: { vague: isVague, retry: isRetry },
        tags: tags !== null ? tags : active.tags,
        lesson_version: active.lesson_version,
      },
      { redactor, clock }
    );

    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, undefined);
    }
    clearCommitTimer();
    clearIdleTimer();
    if (_monitorsStarted) {
      syncMonitors();
    }

    if (typeof onMirrorEvent === 'function') {
      try {
        await onMirrorEvent({
          entry: {
            ...completed,
            prompt: completed.prompt ?? active.prompt,
          },
          eventType: 'session_end',
          eventTimestamp: completed.event_timestamp || endedAt,
          rating: completed.rating,
          score: completed.score,
        });
      } catch {
        // Mirror write failures must never abort session completion
      }
    }

    return completed;
  }

  /**
   * Ends the active session with a normalized rating outcome (`worked`, `partly`,
   * `failed`, or `null`) and optional summary note.
   *
   * @param {'worked' | 'partly' | 'failed' | null} [outcome]
   * @param {string} [note]
   * @param {Record<string, any>} [opts]
   */
  async function endWithOutcome(outcome = 'worked', note = '', opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    const cfg = resolveConfigValue(opts.config);
    const safeOutcome =
      outcome === 'worked' || outcome === 'partly' || outcome === 'failed' ? outcome : null;
    const safeNote = typeof note === 'string' && note.trim() ? note.trim() : '';

    return endSession({
      workspaceRoot,
      isTrusted,
      config: cfg || { scoring: { worked: 80, partly: 50, failed: 20, retryPenalty: 5, errorFixedBonusPerError: 2, errorFixedCap: 20, errorAddedPenaltyPerError: 3, errorAddedCap: 30 }, detectors: {} },
      output: safeNote || (safeOutcome ? `Completed session (${safeOutcome})` : ''),
      rating: safeOutcome,
      tags: opts.tags ?? null,
    });
  }

  /**
   * Appends a redacted timestamped note delta to the currently active session.
   *
   * @param {string} noteText
   * @param {Record<string, any>} [opts]
   */
  async function appendNote(noteText, opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    if (!isTrusted) {
      throw new Error('Cannot add note in an untrusted workspace');
    }
    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      const err = new Error('No active VibeLog session found');
      err.code = 'NO_ACTIVE_SESSION';
      throw err;
    }

    const delta = await appendNoteUpdate(workspaceRoot, active.entry_id, noteText, {
      redactor,
      clock,
    });

    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, {
        ...active,
        notesCount: (active.notesCount || 0) + 1,
      });
    }

    if (typeof onMirrorEvent === 'function') {
      try {
        await onMirrorEvent({
          entry: {
            entry_id: active.entry_id,
            session_id: active.session_id,
            prompt: active.prompt,
            workspace_name: active.workspace_name,
            git: active.gitStart ? { branch: active.gitStart.branch } : undefined,
          },
          eventType: 'note',
          noteText: delta.note_text,
          eventTimestamp: delta.event_timestamp,
        });
      } catch {
        // Mirror write failures must never abort note persistence
      }
    }

    return delta;
  }

  /**
   * Appends a rating/score delta for an existing session entry and notifies
   * the plain-English Notepad mirror when enabled in a trusted workspace.
   *
   * @param {string} entryId
   * @param {'worked' | 'partly' | 'failed' | null | Record<string, any>} [update]
   * @param {Record<string, any>} [opts]
   */
  async function updateRating(entryId, update = {}, opts = {}) {
    const workspaceRoot = resolveWorkspaceRoot(opts.workspaceRoot);
    const isTrusted = resolveIsTrusted(opts.isTrusted);
    const cfg = resolveConfigValue(opts.config);
    if (!isTrusted) {
      throw new Error('Cannot update rating in an untrusted workspace');
    }
    if (!workspaceRoot) {
      throw new Error('Open a workspace folder before updating a rating');
    }

    const existingEntries = await readEntries(workspaceRoot);
    const target = existingEntries.find((e) => e.entry_id === entryId);
    if (!target) {
      const err = new Error(`Cannot rate unknown entry_id: ${entryId}`);
      err.code = 'NO_ACTIVE_SESSION';
      throw err;
    }

    const updateObj =
      typeof update === 'string' || update === null ? { rating: update } : { ...(update || {}) };
    const nextRating = updateObj.rating !== undefined ? updateObj.rating : target.rating;
    let nextScore = updateObj.score;
    let nextBreakdown = updateObj.score_breakdown;

    if (nextScore === undefined && nextRating !== undefined) {
      const scoringCfg = cfg?.scoring || DEFAULT_CONFIG.scoring;
      const scored = scoreEntry(
        { rating: nextRating, diagnostics: target.diagnostics || {} },
        scoringCfg,
        target.flags?.retry ? 1 : 0
      );
      nextScore = scored.score;
      nextBreakdown = scored.score_breakdown;
    }

    const delta = await appendRatingUpdate(
      workspaceRoot,
      {
        entry_id: entryId,
        rating: nextRating,
        ...(nextScore !== undefined ? { score: nextScore } : {}),
        ...(nextBreakdown !== undefined ? { score_breakdown: nextBreakdown } : {}),
        ...(updateObj.tags !== undefined ? { tags: updateObj.tags } : {}),
        ...(updateObj.flags !== undefined ? { flags: updateObj.flags } : {}),
      },
      { clock }
    );

    if (typeof onMirrorEvent === 'function') {
      try {
        await onMirrorEvent({
          entry: {
            ...target,
            rating: delta.rating !== undefined ? delta.rating : target.rating,
            score: delta.score !== undefined ? delta.score : target.score,
          },
          eventType: 'rating',
          eventTimestamp: delta.event_timestamp,
          rating: delta.rating !== undefined ? delta.rating : target.rating,
          score: delta.score !== undefined ? delta.score : target.score,
        });
      } catch {
        // Mirror write failures must never abort rating persistence
      }
    }

    return delta;
  }

  /**
   * Synchronously returns active session elapsed duration, note count, and
   * trusted live diagnostics delta without blocking on disk/git I/O.
   */
  function getActiveSessionSummary() {
    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      return null;
    }

    const startParsed = parseIsoWithOffset(active.started_at || '');
    const elapsedSec = startParsed
      ? Math.max(0, Math.round((clock.nowMs() - startParsed.epochMs) / 1000))
      : 0;

    let liveErrorsDelta = null;
    const workspaceRoot = resolveWorkspaceRoot();
    const isTrusted = resolveIsTrusted();
    if (isTrusted && workspaceRoot && typeof collectDiagnosticsSnapshot === 'function') {
      try {
        const currentDiag = collectDiagnosticsSnapshot(workspaceRoot);
        const diff = diffDiagnosticSnapshots(active.diagBefore || [], currentDiag, workspaceRoot);
        liveErrorsDelta = {
          errors_fixed: diff.errors_fixed,
          errors_added: diff.errors_added,
        };
      } catch {
        liveErrorsDelta = null;
      }
    }

    return {
      entry_id: active.entry_id,
      session_id: active.session_id,
      started_at: active.started_at,
      prompt: active.prompt || '',
      capture_source: active.capture_source || 'session',
      activeFile: active.active_file || null,
      elapsedSec,
      liveErrorsDelta,
      notesCount: active.notesCount || 0,
      lastSeenHeadSha: active.lastSeenHeadSha || null,
      isRetryLikely: false,
    };
  }

  async function discardActiveSession() {
    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, undefined);
    }
    clearCommitTimer();
    clearIdleTimer();
    if (_monitorsStarted) {
      syncMonitors();
    }
  }

  function dispose() {
    _disposed = true;
    _monitorsStarted = false;
    teardownHostWatchers();
  }

  return {
    appendNote,
    discardActiveSession,
    dispose,
    endSession,
    endWithOutcome,
    getActiveSessionSummary,
    startSession,
    startWithPrompt,
    syncMonitors,
    updateRating,
  };
}

module.exports = {
  ACTIVE_SESSION_KEY,
  DEFAULT_COMMIT_DEBOUNCE_MS,
  SNOOZE_MS,
  createSessionManager,
  detectActiveLessonVersion,
};
