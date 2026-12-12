'use strict';

/**
 * Live Status Bar HUD using VS Code ThemeColor tokens, local-offset date-key
 * streaks, Workspace Trust error checks, and an active-session-only 30s timer.
 */

const { analyzeEntries, dateKeyToUtcDays } = require('../core/analyzer');
const { DEFAULT_CONFIG } = require('../core/config');
const { formatIsoLocal, parseIsoWithOffset } = require('../core/time');
const { formatDurationMmSs } = require('./actionRouter');

const ACTIVE_TICK_MS = 30_000;

/**
 * Computes consecutive calendar days with recorded activity using each entry's
 * recorded ISO local offset `dateKey` (never host UTC slice). Counts streaks ending
 * today or yesterday so a streak established yesterday stays active until broken.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {number} [nowMs]
 * @param {number | null} [offsetEastMinutes]
 * @returns {number}
 */
function computeDayStreak(entries = [], nowMs = Date.now(), offsetEastMinutes = null) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return 0;
  }

  const activeDayInts = new Set();
  for (const e of entries) {
    const parsed = parseIsoWithOffset(e?.timestamp || e?.event_timestamp || '');
    if (parsed && parsed.dateKey) {
      activeDayInts.add(dateKeyToUtcDays(parsed.dateKey));
    }
  }
  if (activeDayInts.size === 0) {
    return 0;
  }

  const todayDateKey = formatIsoLocal(nowMs, offsetEastMinutes).slice(0, 10);
  const todayDay = dateKeyToUtcDays(todayDateKey);

  let cursorDay = null;
  if (activeDayInts.has(todayDay)) {
    cursorDay = todayDay;
  } else if (activeDayInts.has(todayDay - 1)) {
    cursorDay = todayDay - 1;
  } else {
    return 0;
  }

  let streak = 0;
  while (activeDayInts.has(cursorDay)) {
    streak += 1;
    cursorDay -= 1;
  }
  return streak;
}

class StatusBarHud {
  /**
   * @param {{
   *   sessionManager: any,
   *   telemetry: any,
   *   workspaceRootFn: () => string | null,
   *   isTrustedFn: () => boolean,
   *   getConfigFn: () => Record<string, any>,
   *   clock?: { nowMs: () => number, offsetEastMinutes?: number | null },
   *   vscodeApi?: any,
   * }} options
   */
  constructor(options = {}) {
    this.sessionManager = options.sessionManager;
    this.telemetry = options.telemetry;
    this.workspaceRootFn = options.workspaceRootFn;
    this.globalStoreDirFn = options.globalStoreDirFn || null;
    this.isTrustedFn = options.isTrustedFn;
    this.getConfigFn = options.getConfigFn;
    this.getAutopilotStatusFn = options.getAutopilotStatusFn || null;
    this.clock = options.clock || { nowMs: () => Date.now() };
    this._vscode = options.vscodeApi || require('vscode');

    this._item = this._vscode.window.createStatusBarItem(
      this._vscode.StatusBarAlignment.Right,
      100
    );
    this._item.command = 'vibelog.start';

    this._apToggleItem =
      options.createAutopilotToggleItem === true
        ? this._vscode.window.createStatusBarItem(this._vscode.StatusBarAlignment.Right, 99)
        : null;
    if (this._apToggleItem) {
      this._apToggleItem.command = 'vibelog.toggleAutopilot';
    }

    this._timer = null;
    this._exporting = false;
    this._errorMessage = null;
    this._disposed = false;
  }

  _startActiveTimer() {
    if (this._timer || this._disposed) {
      return;
    }
    this._timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, ACTIVE_TICK_MS);
    if (typeof this._timer.unref === 'function') {
      this._timer.unref();
    }
  }

  _stopActiveTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async setExportingState(isExporting) {
    this._exporting = Boolean(isExporting);
    await this.refresh();
  }

  async setErrorState(messageOrNull) {
    this._errorMessage = messageOrNull ? String(messageOrNull) : null;
    await this.refresh();
  }

  /**
   * Evaluates current active/idle state, UX config toggle, Workspace Trust,
   * diagnostics delta, and rolling streak to update StatusBarItem text and ThemeColor.
   */
  async refresh() {
    if (this._disposed) {
      return null;
    }

    const cfg = typeof this.getConfigFn === 'function' ? this.getConfigFn() : null;
    const hudEnabled = cfg?.ux?.hudEnabled !== false;
    if (!hudEnabled) {
      this._stopActiveTimer();
      this._item.hide();
      return { visible: false };
    }

    const isTrusted = typeof this.isTrustedFn === 'function' ? this.isTrustedFn() === true : false;
    const active =
      typeof this.sessionManager?.getActiveSessionSummary === 'function'
        ? this.sessionManager.getActiveSessionSummary()
        : null;
    const apStatus =
      typeof this.getAutopilotStatusFn === 'function' ? this.getAutopilotStatusFn() : null;

    if (this._apToggleItem) {
      if (apStatus && apStatus.enabledSetting && apStatus.configured && isTrusted) {
        this._apToggleItem.text = apStatus.paused ? '$(play) Resume Auto' : '$(debug-pause) Pause Auto';
        this._apToggleItem.tooltip = apStatus.paused
          ? 'VibeLog Autopilot is paused. Click to resume.'
          : 'VibeLog Autopilot is active. Click to pause.';
        this._apToggleItem.show();
      } else {
        this._apToggleItem.hide();
      }
    }

    let stateName = 'idle_empty';

    if (this._errorMessage) {
      stateName = 'error';
      this._item.text = '$(alert) VibeLog: Attention';
      this._item.tooltip = this._errorMessage;
      this._item.backgroundColor = new this._vscode.ThemeColor('statusBarItem.errorBackground');
      this._stopActiveTimer();
    } else if (this._exporting || (apStatus && apStatus.busy)) {
      stateName = apStatus && apStatus.busy && !this._exporting ? 'autopilot_working' : 'exporting';
      this._item.text =
        stateName === 'autopilot_working'
          ? '$(sync~spin) VibeLog: Working...'
          : '$(sync~spin) VibeLog: Exporting';
      this._item.tooltip =
        stateName === 'autopilot_working'
          ? 'VibeLog Autopilot is running your configured pipeline stages...'
          : 'Exporting VibeLog report bundle...';
      this._item.backgroundColor = new this._vscode.ThemeColor('statusBarItem.prominentBackground');
    } else if (active) {
      this._startActiveTimer();
      const mmss = formatDurationMmSs(active.elapsedSec);
      const elapsedSec = Math.max(0, Number(active.elapsedSec) || 0);

      let netErrDelta = 0;
      if (isTrusted && active.liveErrorsDelta) {
        const added = Math.max(0, Number(active.liveErrorsDelta.errors_added) || 0);
        const fixed = Math.max(0, Number(active.liveErrorsDelta.errors_fixed) || 0);
        netErrDelta = added - fixed;
      }

      if (isTrusted && netErrDelta > 0) {
        stateName = 'errors_increased';
        this._item.text = `$(warning) ${mmss} | +${netErrDelta} Err`;
        this._item.tooltip = `VibeLog active (${mmss}) — ${netErrDelta} new error(s). Click to open Prompt Bar.`;
        this._item.backgroundColor = new this._vscode.ThemeColor('statusBarItem.warningBackground');
      } else if (isTrusted && netErrDelta < 0) {
        stateName = 'errors_cleared';
        this._item.text = `$(pass) ${mmss} | ${Math.abs(netErrDelta)} Fixed`;
        this._item.tooltip = `VibeLog active (${mmss}) — ${Math.abs(netErrDelta)} error(s) cleared. Click to open Prompt Bar.`;
        this._item.backgroundColor = undefined;
      } else if (elapsedSec >= 300) {
        stateName = 'active_ge_5m';
        this._item.text = `$(clock) VibeLog ${mmss}`;
        this._item.tooltip = `VibeLog active (${mmss}). Click to open Prompt Bar.`;
        this._item.backgroundColor = undefined;
      } else {
        stateName = 'active_lt_5m';
        this._item.text = `$(record) VibeLog ${mmss}`;
        this._item.tooltip = `VibeLog session started (${mmss}). Click to open Prompt Bar.`;
        this._item.backgroundColor = undefined;
      }
    } else {
      // Idle state: never run background interval timers while idle
      this._stopActiveTimer();
      this._item.backgroundColor = undefined;

      const workspaceRoot =
        typeof this.workspaceRootFn === 'function' ? this.workspaceRootFn() : null;
      let entries = workspaceRoot ? await this.telemetry.readEntries(workspaceRoot) : [];
      if (
        entries.length === 0 &&
        cfg?.storage?.globalStoreEnabled !== false &&
        typeof this.globalStoreDirFn === 'function'
      ) {
        const globalStoreRoot = this.globalStoreDirFn();
        if (globalStoreRoot) {
          entries = await this.telemetry.readEntries(globalStoreRoot).catch(() => []);
        }
      }

      if (apStatus && apStatus.effectiveEnabled && apStatus.paused) {
        stateName = 'autopilot_paused';
        this._item.text = '$(debug-pause) VibeLog: Paused';
        this._item.tooltip = 'VibeLog Autopilot is paused. Click to open VibeLog Hub.';
      } else if (apStatus && apStatus.effectiveEnabled && !apStatus.paused) {
        stateName = 'autopilot_auto';
        this._item.text = '$(sparkle) VibeLog: Auto';
        this._item.tooltip =
          entries.length > 0
            ? `VibeLog Autopilot active (${entries.length} logged sessions). Click to open VibeLog Hub.`
            : 'VibeLog Autopilot active. Click to open VibeLog Hub.';
      } else if (entries.length > 0) {
        stateName = 'idle_history';
        const analysis = analyzeEntries(entries, cfg || DEFAULT_CONFIG);
        const avg =
          analysis.summary.overallMeanScore !== null &&
          Number.isFinite(analysis.summary.overallMeanScore)
            ? Math.round(analysis.summary.overallMeanScore)
            : null;
        const streak = computeDayStreak(
          entries,
          this.clock.nowMs(),
          this.clock.offsetEastMinutes ?? null
        );
        this._item.text =
          avg !== null
            ? `$(pulse) avg ${avg} | ${streak}d streak`
            : `$(pulse) ${entries.length} logs | ${streak}d streak`;
        this._item.tooltip = `VibeLog idle (${entries.length} logged sessions, ${streak}-day streak). Click to run VibeLog: Start.`;
      } else {
        stateName = 'idle_empty';
        this._item.text = '$(rocket) VibeLog: Ready';
        this._item.tooltip = 'Click to run VibeLog: Start (Project X-Ray, Knowledge Graph & Hub).';
      }
    }

    this._item.show();
    return {
      visible: true,
      state: stateName,
      text: this._item.text,
      hasActiveTimer: Boolean(this._timer),
    };
  }

  dispose() {
    this._disposed = true;
    this._stopActiveTimer();
    this._item.dispose();
    if (this._apToggleItem) {
      this._apToggleItem.dispose();
    }
  }
}

module.exports = {
  ACTIVE_TICK_MS,
  StatusBarHud,
  computeDayStreak,
};
