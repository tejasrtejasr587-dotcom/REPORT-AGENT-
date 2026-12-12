'use strict';

/**
 * Unified command router connecting PromptBar / StatusBarHud / Onboarding to
 * VibeLog's pure core engines (`telemetry`, `analyzer`, `coach`, `export`, `compounder`,
 * `errorMessages`, `userLevel`) without throwing raw errors to UI callers.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { ERROR_CODES, getErrorMessage } = require('../core/errorMessages');
const { INTENTS } = require('../core/intentParser');
const { createRedactor } = require('../core/redactor');
const { CASUAL_HIDDEN_FEATURES, LEVELS, getMilestoneMessage, getUserLevel } = require('../core/userLevel');

const COACH_INTENT_TO_INDEX = Object.freeze({
  [INTENTS.COACH_WHY_DROP]: 0,
  [INTENTS.COACH_RECURRING]: 1,
  [INTENTS.COACH_BEST_WORST_TIME]: 2,
  [INTENTS.COACH_LESSONS_CORRELATION]: 3,
  [INTENTS.COACH_RETRY_FILES]: 4,
});

function formatDurationMmSs(durationSec) {
  const safe = typeof durationSec === 'number' && Number.isFinite(durationSec) ? Math.max(0, Math.round(durationSec)) : 0;
  const mins = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function clampScore(value) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

class ActionRouter {
  /**
   * @param {{
   *   sessionManager: any,
   *   telemetry: any,
   *   analyzer: any,
   *   coach: any,
   *   compounder: any,
   *   config: any,
   *   seed: any,
   *   exportMod: any,
   *   openDashboardFn: () => Promise<any>,
   *   outputChannel: { appendLine: (line: string) => void },
   *   workspaceRootFn: () => string | null,
   *   isTrustedFn: () => boolean,
   *   confirmFn?: (message: string) => Promise<boolean>,
   *   getUserSettingsFn?: () => Record<string, any>,
   *   clock?: any,
   *   redactor?: any,
   *   onSessionChanged?: () => void,
   *   onMirrorEvent?: (payload: Record<string, any>) => Promise<void> | void,
   * }} deps
   */
  constructor(deps = {}) {
    this.sessionManager = deps.sessionManager;
    this.telemetry = deps.telemetry;
    this.analyzer = deps.analyzer;
    this.coach = deps.coach;
    this.compounder = deps.compounder;
    this.config = deps.config;
    this.seed = deps.seed;
    this.exportMod = deps.exportMod;
    this.openDashboardFn = deps.openDashboardFn;
    this.outputChannel = deps.outputChannel;
    this.workspaceRootFn = deps.workspaceRootFn;
    this.globalStoreDirFn = deps.globalStoreDirFn;
    this.isTrustedFn = deps.isTrustedFn;
    this.confirmFn = deps.confirmFn;
    this.getUserSettingsFn = deps.getUserSettingsFn;
    this.clock = deps.clock;
    this.redactor = deps.redactor;
    this.onSessionChanged = deps.onSessionChanged;
    this.onMirrorEvent = deps.onMirrorEvent;
  }

  _logTechnical(tag, errOrMsg) {
    if (!this.outputChannel || typeof this.outputChannel.appendLine !== 'function') {
      return;
    }
    const text = errOrMsg instanceof Error ? errOrMsg.stack || errOrMsg.message : String(errOrMsg || '');
    this.outputChannel.appendLine(`[${tag}] ${text}`);
  }

  _makeErrorResponse(errorCode, err = null, extraAction = 'retry') {
    if (err) {
      this._logTechnical(`error:${errorCode}`, err);
    }
    const friendly = getErrorMessage(errorCode);
    return {
      type: 'error',
      message: friendly.title,
      detail: friendly.body,
      error: friendly,
      action: extraAction,
      citations: [],
    };
  }

  _mapThrownError(err, fallbackCode = ERROR_CODES.TELEMETRY_WRITE_FAILED) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    const msg = err && typeof err.message === 'string' ? err.message : '';

    if (code === 'NO_ACTIVE_SESSION' || /no active vibelog session/i.test(msg) || /unknown entry_id/i.test(msg)) {
      return this._makeErrorResponse(ERROR_CODES.NO_ACTIVE_SESSION, err, 'start');
    }
    if (code === 'SESSION_ALREADY_ACTIVE' || /already active/i.test(msg)) {
      return this._makeErrorResponse(ERROR_CODES.SESSION_ALREADY_ACTIVE, err, 'status');
    }
    if (code === 'VIBELOG_REDACTION_FAILED') {
      if (/timed out/i.test(msg)) {
        return this._makeErrorResponse(ERROR_CODES.REDACTION_TIMEOUT, err);
      }
      if (/crashed|terminated|exited/i.test(msg)) {
        return this._makeErrorResponse(ERROR_CODES.WORKER_CRASHED, err);
      }
      return this._makeErrorResponse(ERROR_CODES.REDACTION_FAILED, err);
    }
    if (code === 'VIBELOG_LOCK_TIMEOUT') {
      return this._makeErrorResponse(ERROR_CODES.LOCK_TIMEOUT, err);
    }
    if (/untrusted/i.test(msg)) {
      return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, err, 'trust_workspace');
    }
    if (fallbackCode === ERROR_CODES.EXPORT_FOLDER_CREATE_FAILED && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
      return this._makeErrorResponse(ERROR_CODES.EXPORT_FOLDER_CREATE_FAILED, err);
    }
    if (/escapes target directory|invalid entry_id|unsupported chart name/i.test(msg)) {
      return this._makeErrorResponse(ERROR_CODES.PATH_TRAVERSAL_BLOCKED, err);
    }
    return this._makeErrorResponse(fallbackCode, err);
  }

  _getWorkspaceRoot() {
    return typeof this.workspaceRootFn === 'function' ? this.workspaceRootFn() : null;
  }

  _getGlobalStoreDir(resolved = null) {
    const globalEnabled = resolved ? resolved.config?.storage?.globalStoreEnabled !== false : true;
    if (!globalEnabled || typeof this.globalStoreDirFn !== 'function') {
      return null;
    }
    return this.globalStoreDirFn() || null;
  }

  async _readBestAvailableEntries(workspaceRoot, resolved = null) {
    if (workspaceRoot) {
      const wsEntries = await this.telemetry.readEntries(workspaceRoot);
      if (wsEntries.length > 0) {
        return { entries: wsEntries, scope: 'project', root: workspaceRoot };
      }
    }
    const globalDir = this._getGlobalStoreDir(resolved);
    if (globalDir) {
      const globalEntries = await this.telemetry.readEntries(globalDir).catch(() => []);
      if (globalEntries.length > 0 || !workspaceRoot) {
        return { entries: globalEntries, scope: 'global', root: globalDir };
      }
    }
    return { entries: [], scope: 'project', root: workspaceRoot };
  }

  _isTrusted() {
    return typeof this.isTrustedFn === 'function' ? this.isTrustedFn() === true : false;
  }

  _resolveEffectiveConfig(workspaceRoot) {
    const userSettings =
      typeof this.getUserSettingsFn === 'function' ? this.getUserSettingsFn() : {};
    return this.config.resolveConfig({
      workspaceRoot,
      isTrusted: this._isTrusted(),
      userSettings,
    });
  }

  _noWorkspaceError() {
    return {
      type: 'error',
      message: 'Open a folder workspace first',
      detail: 'VibeLog tracks session telemetry per project folder.',
      error: {
        title: 'Open a folder workspace first',
        body: 'No workspace folder is currently open.',
        steps: [
          'Open a project folder in your editor.',
          'Run your VibeLog command again inside that workspace.',
        ],
        severity: 'warning',
        canRetry: true,
      },
      action: 'open_workspace',
      citations: [],
    };
  }

  /**
   * Estimates live projected score bounds (`min`, `likely`, `max`) synchronously
   * from an active session summary and scoring configuration.
   *
   * @param {{ liveErrorsDelta?: { errors_fixed?: number, errors_added?: number }, isRetryLikely?: boolean } | null} activeSummary
   * @param {Record<string, any> | null} [resolvedConfig]
   * @returns {{ min: number, likely: number, max: number, fixedDelta: number, addedDelta: number }}
   */
  _estimateScore(activeSummary, resolvedConfig = null) {
    const defaultScoring = this.config?.DEFAULT_CONFIG?.scoring || {
      worked: 80,
      partly: 50,
      failed: 20,
      retryPenalty: 5,
      errorFixedBonusPerError: 2,
      errorFixedCap: 20,
      errorAddedPenaltyPerError: 3,
      errorAddedCap: 30,
    };
    const scoring = {
      ...defaultScoring,
      ...(resolvedConfig?.config?.scoring || resolvedConfig?.scoring || {}),
    };

    const diag = activeSummary?.liveErrorsDelta || activeSummary?.diagnostics || {};
    const fixed = Math.max(0, Number(diag.errors_fixed) || 0);
    const added = Math.max(0, Number(diag.errors_added) || 0);

    const fixedDelta = Math.min(scoring.errorFixedCap, scoring.errorFixedBonusPerError * fixed);
    const addedDelta = -Math.min(scoring.errorAddedCap, scoring.errorAddedPenaltyPerError * added);
    const retryDelta = activeSummary?.isRetryLikely ? -scoring.retryPenalty : 0;
    const netAdjust = fixedDelta + addedDelta + retryDelta;

    return {
      min: clampScore(scoring.failed + netAdjust),
      likely: clampScore(scoring.partly + netAdjust),
      max: clampScore(scoring.worked + netAdjust),
      fixedDelta,
      addedDelta,
    };
  }

  /**
   * Starts a new VibeLog session in a trusted workspace.
   *
   * @param {string} [workDescription]
   */
  async startSession(workDescription = '') {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();
      if (!this._isTrusted()) {
        return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, null, 'trust_workspace');
      }

      const active =
        typeof this.sessionManager?.getActiveSessionSummary === 'function'
          ? this.sessionManager.getActiveSessionSummary()
          : null;
      if (active) {
        return this._makeErrorResponse(ERROR_CODES.SESSION_ALREADY_ACTIVE, null, 'status');
      }

      const prompt = typeof workDescription === 'string' ? workDescription.trim() : '';
      const started =
        typeof this.sessionManager.startWithPrompt === 'function'
          ? await this.sessionManager.startWithPrompt(prompt)
          : await this.sessionManager.startSession({
              workspaceRoot,
              isTrusted: true,
              prompt,
            });

      this.onSessionChanged?.();

      return {
        type: 'session_started',
        message: 'Session started',
        detail: started.prompt
          ? `Tracking "${started.prompt}". Type "note ..." or "done it worked" anytime.`
          : 'Tracking started. Type "note ..." to record progress or "done it worked" when done.',
        action: 'status',
        citations: [started.entry_id],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Ends the active VibeLog session with an explicit outcome (`worked`, `partly`, `failed`).
   *
   * @param {'worked' | 'partly' | 'failed' | null} [outcome='worked']
   * @param {string} [note='']
   */
  async endSession(outcome = 'worked', note = '') {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();
      if (!this._isTrusted()) {
        return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, null, 'trust_workspace');
      }

      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      const beforeEntries = await this.telemetry.readEntries(workspaceRoot);
      const prevCount = beforeEntries.length;

      const safeOutcome =
        outcome === 'worked' || outcome === 'partly' || outcome === 'failed' ? outcome : 'worked';
      const safeNote = typeof note === 'string' ? note.trim() : '';

      const completed =
        typeof this.sessionManager.endWithOutcome === 'function'
          ? await this.sessionManager.endWithOutcome(safeOutcome, safeNote)
          : await this.sessionManager.endSession({
              workspaceRoot,
              isTrusted: true,
              config: resolved.config,
              output: safeNote || `Finished session (${safeOutcome})`,
              rating: safeOutcome,
            });

      const afterEntries = await this.telemetry.readEntries(workspaceRoot);
      const milestone = getMilestoneMessage(prevCount, afterEntries.length);

      this.onSessionChanged?.();

      const scoreLabel =
        completed.score !== null && completed.score !== undefined ? `${completed.score}/100` : 'unrated';
      return {
        type: 'session_ended',
        message: `Session saved (${safeOutcome}, ${scoreLabel})`,
        detail: milestone
          ? `${milestone}`
          : 'Run "how am I doing" for trends or "show charts" to view the dashboard.',
        milestone,
        score: completed.score,
        action: 'summary',
        citations: [completed.entry_id],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Attaches a redacted timestamped note to the active session.
   *
   * @param {string} noteText
   */
  async addNote(noteText) {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();
      if (!this._isTrusted()) {
        return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, null, 'trust_workspace');
      }

      const cleanNote = typeof noteText === 'string' ? noteText.trim() : '';
      if (!cleanNote) {
        return {
          type: 'error',
          message: 'Note text cannot be empty',
          detail: 'Type "note " followed by at least 3 characters.',
          error: {
            title: 'Note text is too short',
            body: 'Provide a brief note after "note " (at least 3 characters).',
            steps: [
              'Type "note " followed by the file or detail you want to save.',
              'Example: note src/app.js:42 checked guard condition.',
            ],
            severity: 'warning',
            canRetry: true,
          },
          action: 'prompt',
          citations: [],
        };
      }

      let result;
      if (typeof this.sessionManager?.appendNote === 'function') {
        result = await this.sessionManager.appendNote(cleanNote);
      } else {
        const active =
          typeof this.sessionManager?.getActiveSessionSummary === 'function'
            ? this.sessionManager.getActiveSessionSummary()
            : null;
        if (!active || !active.entry_id) {
          return this._makeErrorResponse(ERROR_CODES.NO_ACTIVE_SESSION, null, 'start');
        }
        const resolved = this._resolveEffectiveConfig(workspaceRoot);
        const ownedRedactor = this.redactor
          ? null
          : createRedactor({
              customPatterns: resolved.config.redaction.customPatterns,
              workerTimeoutMs: resolved.config.redaction.workerTimeoutMs,
            });
        try {
          result = await this.telemetry.appendNoteUpdate(workspaceRoot, active.entry_id, cleanNote, {
            redactor: this.redactor || ownedRedactor,
            clock: this.clock,
          });
          if (typeof this.onMirrorEvent === 'function') {
            try {
              await this.onMirrorEvent({
                entry: {
                  ...active,
                  workspace_name: path.basename(workspaceRoot),
                },
                eventType: 'note',
                noteText: result?.note_text || cleanNote,
                eventTimestamp: result?.event_timestamp,
              });
            } catch (mirrorErr) {
              this._logTechnical('notepad-error', mirrorErr);
            }
          }
        } finally {
          if (ownedRedactor) {
            await ownedRedactor.dispose().catch(() => {});
          }
        }
      }

      this.onSessionChanged?.();

      return {
        type: 'note_added',
        message: 'Note saved to active session',
        detail: result?.note_text || cleanNote,
        action: 'status',
        citations: result?.entry_id ? [result.entry_id] : [],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Returns current active session progress or idle workspace overview.
   */
  async getStatus() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      if (!workspaceRoot && !this._getGlobalStoreDir(resolved)) {
        return this._noWorkspaceError();
      }
      const summary =
        typeof this.sessionManager?.getActiveSessionSummary === 'function'
          ? this.sessionManager.getActiveSessionSummary()
          : null;

      if (summary) {
        const projected = this._estimateScore(summary, resolved);
        const duration = formatDurationMmSs(summary.elapsedSec);
        const fixed = summary.liveErrorsDelta?.errors_fixed ?? 0;
        const added = summary.liveErrorsDelta?.errors_added ?? 0;
        const lines = [
          `Active Session (${duration})`,
          `Task: ${summary.prompt || '(no description)'}`,
          this._isTrusted()
            ? `Live errors: ${fixed} fixed, ${added} added`
            : 'Live errors: paused while workspace is untrusted',
          `Notes attached: ${summary.notesCount ?? 0}`,
          `Projected score range: ${projected.min} (failed) / ${projected.likely} (partly) / ${projected.max} (worked)`,
        ];
        return {
          type: 'status',
          message: `Active session (${duration})`,
          detail: lines.join('\n'),
          projectedScore: projected,
          active: true,
          action: 'end_session',
          citations: summary.entry_id ? [summary.entry_id] : [],
        };
      }

      const { entries, scope } = await this._readBestAvailableEntries(workspaceRoot, resolved);
      const scored = entries.filter((e) => typeof e.score === 'number');
      const last = entries[entries.length - 1] || null;
      const levelInfo = getUserLevel(entries.length);

      return {
        type: 'status',
        message: 'No active session running',
        detail:
          entries.length > 0
            ? `${scope === 'global' ? 'Global sessions across all projects' : 'Recorded sessions'}: ${entries.length} (${scored.length} rated) | Level: ${levelInfo.level}. ${workspaceRoot ? 'Type "start" to begin.' : 'Type "show charts" or "how am I doing".'}`
            : 'No sessions recorded yet in this workspace. Type "start" to begin or "load demo" to explore.',
        active: false,
        action: workspaceRoot ? 'start' : 'dashboard',
        citations: last?.entry_id ? [last.entry_id] : [],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Executes one of the 5 deterministic evidence-cited Coach queries.
   *
   * @param {string} intentOrQuestion
   */
  async runCoach(intentOrQuestion) {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      if (!workspaceRoot && !this._getGlobalStoreDir(resolved)) {
        return this._noWorkspaceError();
      }

      const { entries } = await this._readBestAvailableEntries(workspaceRoot, resolved);

      const questions = this.coach.SUPPORTED_QUESTIONS || [];
      let question = intentOrQuestion;
      if (Object.prototype.hasOwnProperty.call(COACH_INTENT_TO_INDEX, intentOrQuestion)) {
        question = questions[COACH_INTENT_TO_INDEX[intentOrQuestion]] || intentOrQuestion;
      }

      const res = this.coach.askCoach(question, entries, resolved.config);
      const citedSet = new Set();
      for (const claim of res.claims || []) {
        for (const id of claim.cited_entry_ids || []) {
          citedSet.add(id);
        }
      }

      const detailLines = [res.answer];
      for (const claim of res.claims || []) {
        if (claim.summary) {
          detailLines.push(`- ${claim.summary}`);
        }
      }

      return {
        type: 'coach',
        message: res.question || question,
        detail: detailLines.join('\n'),
        status: res.status,
        claims: res.claims || [],
        action: 'dashboard',
        citations: Array.from(citedSet),
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Generates a plain-English session summary report via `exportMod.generateSummaryText`.
   */
  async getSummary() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      if (!workspaceRoot && !this._getGlobalStoreDir(resolved)) {
        return this._noWorkspaceError();
      }

      const { entries } = await this._readBestAvailableEntries(workspaceRoot, resolved);
      const analysis = this.analyzer.analyzeEntries(entries, resolved.config);
      const summaryText = this.exportMod.generateSummaryText(entries, analysis);
      const levelInfo = getUserLevel(entries.length);

      return {
        type: 'summary',
        message: `VibeLog Summary (${entries.length} session(s), ${levelInfo.level})`,
        detail: summaryText,
        levelInfo,
        action: workspaceRoot ? 'export' : 'dashboard',
        citations: analysis.entries.slice(-5).map((e) => e.entry_id),
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Opens the strict-CSP VibeLog Analytics Webview dashboard.
   */
  async openDashboard() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      if (!workspaceRoot && !this._getGlobalStoreDir(resolved)) {
        return this._noWorkspaceError();
      }

      if (typeof this.openDashboardFn === 'function') {
        await this.openDashboardFn();
      }
      return {
        type: 'dashboard',
        message: 'Opened VibeLog Analytics Dashboard',
        detail: '',
        action: 'opened',
        citations: [],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Exports a full timestamped report bundle inside `.vibelog/exports/`.
   */
  async runExport() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();
      if (!this._isTrusted()) {
        return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, null, 'trust_workspace');
      }

      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      const entries = await this.telemetry.readEntries(workspaceRoot);
      const bundle = await this.exportMod.exportReportBundle(workspaceRoot, entries, resolved.config, {
        clock: this.clock,
      });

      return {
        type: 'export',
        message: `Exported ${bundle.writtenFiles.length} report files`,
        detail: 'Saved summary text, Markdown report, CSV, JSON, and SVG charts in the workspace export folder.',
        bundleDir: bundle.bundleDir,
        writtenFiles: bundle.writtenFiles,
        action: 'done',
        citations: [],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.EXPORT_FOLDER_CREATE_FAILED);
    }
  }

  /**
   * Displays active `.vibelog/LESSONS.md` rules and before/after correlation summary.
   */
  async showLessons() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();

      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      const entries = await this.telemetry.readEntries(workspaceRoot);
      const analysis = this.analyzer.analyzeEntries(entries, resolved.config);
      const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');

      let rawLessons = null;
      try {
        rawLessons = await fs.readFile(lessonsPath, 'utf8');
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw err;
        }
      }

      const ba = analysis.beforeAfterLessons;
      const lines = [];
      if (rawLessons) {
        const cleaned = rawLessons
          .replace(/<!--[\s\S]*?-->/g, '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        lines.push(...cleaned.slice(0, 16));
      } else {
        lines.push('No saved LESSONS.md rules in this workspace yet.');
        lines.push('Record sessions or run "VibeLog: Compound Lessons" to create starter guidelines.');
      }

      lines.push('');
      if (ba.eligible && ba.delta !== null && ba.beforeMean !== null && ba.afterMean !== null) {
        lines.push(
          `Comparison (association, not proof): before=${ba.beforeMean.toFixed(1)} (n=${ba.beforeCount}) vs after=${ba.afterMean.toFixed(1)} (n=${ba.afterCount}), change=${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(1)} pts.`
        );
      } else {
        lines.push(
          `Needs at least ${ba.minEntriesPerSide} rated sessions before and after LESSONS.md (currently before=${ba.beforeCount}, after=${ba.afterCount}).`
        );
      }

      return {
        type: 'lessons',
        message: rawLessons ? 'Your LESSONS.md Rules' : 'No LESSONS.md Created Yet',
        detail: lines.join('\n'),
        action: 'coach_lessons',
        citations: [...(ba.beforeEntryIds || []), ...(ba.afterEntryIds || [])].slice(0, 10),
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Loads the deterministic 30-entry / 14-day demo dataset safely after verifying
   * whether real non-demo sessions already exist in the workspace.
   */
  async loadDemo() {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      if (!workspaceRoot) return this._noWorkspaceError();
      if (!this._isTrusted()) {
        return this._makeErrorResponse(ERROR_CODES.WORKSPACE_UNTRUSTED, null, 'trust_workspace');
      }

      const existing = await this.telemetry.readEntries(workspaceRoot);
      const nonDemoEntries = existing.filter((e) => !String(e.entry_id || '').startsWith('seed-'));

      if (nonDemoEntries.length > 0) {
        const confirmed =
          typeof this.confirmFn === 'function'
            ? await this.confirmFn(
                `This workspace already has ${nonDemoEntries.length} recorded session(s). Add the 30 sample demo sessions alongside them?`
              )
            : false;
        if (!confirmed) {
          return {
            type: 'cancelled',
            message: 'Demo data load canceled',
            detail: `Kept your ${nonDemoEntries.length} existing workspace session(s) untouched.`,
            action: 'status',
            citations: [],
          };
        }
      }

      const existingIds = new Set(existing.map((e) => e.entry_id));
      const seedEntries = this.seed.generateSeedEntries();
      const missingEntries = seedEntries.filter((e) => !existingIds.has(e.entry_id));

      if (missingEntries.length === 0) {
        return {
          type: 'demo_loaded',
          message: 'Sample demo data is already loaded',
          detail: 'Try "how am I doing", "why did my score drop", or "show charts".',
          action: 'summary',
          citations: seedEntries.slice(0, 5).map((e) => e.entry_id),
        };
      }

      const resolved = this._resolveEffectiveConfig(workspaceRoot);
      const ownedRedactor = this.redactor
        ? null
        : createRedactor({
            customPatterns: resolved.config.redaction.customPatterns,
            workerTimeoutMs: resolved.config.redaction.workerTimeoutMs,
          });
      const redactorToUse = this.redactor || ownedRedactor;

      try {
        for (const entry of missingEntries) {
          await this.telemetry.appendEntry(workspaceRoot, entry, {
            redactor: redactorToUse,
            clock: this.clock,
          });
        }
      } finally {
        if (ownedRedactor) {
          await ownedRedactor.dispose().catch(() => {});
        }
      }

      this.onSessionChanged?.();

      return {
        type: 'demo_loaded',
        message: `Loaded ${missingEntries.length} sample demo sessions`,
        detail: 'Try "how am I doing", "why did my score drop", or "show charts".',
        action: 'summary',
        citations: missingEntries.slice(0, 5).map((e) => e.entry_id),
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Returns available natural-language Prompt Bar commands filtered progressively
   * so CASUAL users never see hidden advanced config/MCP entries.
   *
   * @param {string | null} [userLevelOverride]
   */
  async showHelp(userLevelOverride = null) {
    try {
      const workspaceRoot = this._getWorkspaceRoot();
      const { entries } = await this._readBestAvailableEntries(workspaceRoot);
      const entryCount = entries.length;

      const levelInfo = getUserLevel(entryCount);
      const effectiveLevel = userLevelOverride || levelInfo.level;
      const isCasual = effectiveLevel === LEVELS.CASUAL;

      const lines = [
        'Session Tracking:',
        '  start                  - Begin tracking a coding task',
        '  done it worked         - Finish & mark task worked (or ✓)',
        '  done partly worked     - Finish & mark partly worked (or ~)',
        '  done it failed         - Finish & mark failed (or ✗)',
        '  note <message>         - Attach a timestamped note to active session',
        '  status                 - Check elapsed time and live projected score',
        '',
        'Insights & Reports:',
        '  how am I doing         - View plain-English session summary',
        '  show charts            - Open analytics dashboard',
        '  export                 - Export charts, CSV, JSON, and summary text',
        '  show lessons           - View saved LESSONS.md guidelines',
        '  load demo              - Load 30 sample sessions to explore VibeLog',
        '',
        'Coach Questions:',
        '  why did my score drop  - Explain recent score changes with evidence',
        '  top 3 problems         - Show biggest point-loss error categories',
        '  best and worst time    - Compare hours and IDEs across sessions',
        '  which files cause retries - Find files linked to back-to-back retries',
      ];

      if (!isCasual) {
        lines.push(
          '',
          'Advanced Topics:',
          '  help config            - Scoring weights, UX cadence, and trust rules',
          '  help mcp               - Local AI agent stdio logging setup'
        );
      }

      const hiddenLower = CASUAL_HIDDEN_FEATURES.map((f) => f.toLowerCase());
      const finalLines = isCasual
        ? lines.filter((line) => !hiddenLower.some((tok) => line.toLowerCase().includes(tok)))
        : lines;

      return {
        type: 'help',
        message: `VibeLog Commands (${effectiveLevel})`,
        detail: finalLines.join('\n'),
        level: effectiveLevel,
        action: 'prompt',
        citations: [],
      };
    } catch (err) {
      return this._mapThrownError(err, ERROR_CODES.TELEMETRY_WRITE_FAILED);
    }
  }

  /**
   * Returns topic-specific plain-English guidance (`config` or `mcp`).
   *
   * @param {'config' | 'mcp' | string} topic
   */
  async showHelpTopic(topic = '') {
    const key = String(topic || '').trim().toLowerCase();
    if (key === 'config') {
      return {
        type: 'help',
        message: 'VibeLog Configuration Guide',
        detail: [
          'Where settings live:',
          '  1. Built-in safe defaults',
          '  2. Editor User Settings (apply to all trusted workspaces)',
          '  3. Workspace preferences file (ignored when workspace is untrusted)',
          '',
          'Useful settings:',
          '  vibelog.ux.autoDetectCommit   - Prompt when a Git commit lands during a session',
          '  vibelog.ux.idlePromptMinutes  - Idle reminder delay in minutes (5 to 120)',
          '  vibelog.ux.hudEnabled         - Toggle the status bar indicator',
          '  vibelog.scoring.*             - Adjust worked/partly/failed points and error bonuses',
          '',
          'Security note: capture opt-ins stay in User Settings only.',
        ].join('\n'),
        action: 'prompt',
        citations: [],
      };
    }

    if (key === 'mcp') {
      return {
        type: 'help',
        message: 'Local Agent Logging (MCP) Setup',
        detail: [
          'Connect compatible AI coding agents locally:',
          '  1. Open Editor User Settings and enable "vibelog.capture.mcpEnabled": true.',
          '  2. Confirm the current workspace folder is trusted.',
          '  3. Run Command Palette -> "VibeLog: Configure Local MCP Server".',
          '  4. Review the preview diff carefully before confirming any config write.',
          '',
          'All incoming agent entries run fail-closed secret redaction before saving.',
        ].join('\n'),
        action: 'prompt',
        citations: [],
      };
    }

    return this.showHelp();
  }
}

module.exports = {
  ActionRouter,
  COACH_INTENT_TO_INDEX,
  formatDurationMmSs,
};
