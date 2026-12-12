'use strict';

/**
 * Persistent VS Code / Antigravity Prompt Bar controller (`createInputBox` +
 * QuickPick suggestions / multi-line readers / plain-English error steps).
 */

const { CONFIDENCE, INTENTS, parseIntent } = require('../core/intentParser');
const { CASUAL_HIDDEN_FEATURES, LEVELS } = require('../core/userLevel');
const { formatDurationMmSs } = require('./actionRouter');

function wrapLineToLength(line, maxWidth = 80) {
  const str = String(line ?? '');
  if (str.length <= maxWidth) {
    return [str];
  }
  const indentMatch = /^(\s*)/.exec(str);
  const indent = indentMatch ? indentMatch[1].slice(0, 8) : '';
  const words = str.trim().split(/\s+/);
  const wrapped = [];
  let current = indent;

  for (const word of words) {
    if (current.trim().length === 0) {
      if (indent.length + word.length <= maxWidth) {
        current = `${indent}${word}`;
      } else {
        wrapped.push(word.slice(0, maxWidth));
        current = indent;
      }
      continue;
    }

    if (current.length + 1 + word.length <= maxWidth) {
      current = `${current} ${word}`;
    } else {
      wrapped.push(current);
      current = indent + word;
      while (current.length > maxWidth) {
        wrapped.push(current.slice(0, maxWidth));
        current = indent + current.slice(maxWidth);
      }
    }
  }

  if (current.trim().length > 0 || wrapped.length === 0) {
    wrapped.push(current);
  }
  return wrapped;
}

class PromptBar {
  /**
   * @param {{
   *   actionRouter: any,
   *   sessionManager: any,
   *   outputChannel?: { appendLine: (line: string) => void },
   *   getUserLevelFn?: () => Promise<string> | string,
   *   getLastScoreFn?: () => number | null,
   *   vscodeApi?: any,
   * }} options
   */
  constructor(options = {}) {
    this.actionRouter = options.actionRouter;
    this.sessionManager = options.sessionManager;
    this.outputChannel = options.outputChannel;
    this.getUserLevelFn = options.getUserLevelFn;
    this.getLastScoreFn = options.getLastScoreFn;
    this._vscode = options.vscodeApi || require('vscode');
    this._inputBox = null;
    this._disposables = [];
    this._disposed = false;
    this._retrying = false;
  }

  _buildPromptHeader() {
    const active =
      typeof this.sessionManager?.getActiveSessionSummary === 'function'
        ? this.sessionManager.getActiveSessionSummary()
        : null;

    if (active) {
      const mmss = formatDurationMmSs(active.elapsedSec);
      const fixed = active.liveErrorsDelta?.errors_fixed ?? 0;
      const added = active.liveErrorsDelta?.errors_added ?? 0;
      const net = added - fixed;
      const errLabel = net > 0 ? `Err +${net}` : net < 0 ? `Err ${net}` : 'Err 0';
      const projected =
        typeof this.actionRouter?._estimateScore === 'function'
          ? this.actionRouter._estimateScore(active)
          : null;
      const projText = projected ? `Est ~${projected.max}` : '';
      return `Active: ${mmss} | ${errLabel}${projText ? ` | ${projText}` : ''} — Type "done it worked", "note ...", or "?"`;
    }

    const lastScore =
      typeof this.getLastScoreFn === 'function' ? this.getLastScoreFn() : null;
    if (typeof lastScore === 'number' && Number.isFinite(lastScore)) {
      return `Last score: ${Math.round(lastScore)} — Type "start" to begin, "how am I doing", or "?"`;
    }
    return 'Idle — Type "start" to begin, "load demo", or "?" for commands';
  }

  _ensureInputBox() {
    if (this._inputBox) {
      return this._inputBox;
    }

    const ib = this._vscode.window.createInputBox();
    ib.title = 'VibeLog';
    ib.placeholder = "Type 'start', 'done it worked', 'note src/app.js:42 ...', or '?'";
    ib.ignoreFocusOut = false;

    const acceptSub = ib.onDidAccept(async () => {
      const raw = ib.value;
      ib.value = '';
      ib.hide();
      await this.handleInput(raw);
    });

    const hideSub = ib.onDidHide(() => {
      ib.value = '';
    });

    this._disposables.push(acceptSub, hideSub, ib);
    this._inputBox = ib;
    return ib;
  }

  /**
   * Displays the persistent Prompt Bar with a live status header.
   */
  show() {
    if (this._disposed) {
      return;
    }
    const ib = this._ensureInputBox();
    ib.prompt = this._buildPromptHeader();
    ib.value = '';
    ib.show();
  }

  hide() {
    if (this._inputBox) {
      this._inputBox.hide();
    }
  }

  async _resolveCurrentUserLevel() {
    if (typeof this.getUserLevelFn === 'function') {
      return await this.getUserLevelFn();
    }
    return LEVELS.CASUAL;
  }

  async _showMultiLineQuickPick(title, detailText, isCasualHelp = false) {
    const rawLines = String(detailText || '').split(/\r?\n/);
    const hiddenLower = CASUAL_HIDDEN_FEATURES.map((s) => s.toLowerCase());
    const filtered = isCasualHelp
      ? rawLines.filter((l) => !hiddenLower.some((tok) => l.toLowerCase().includes(tok)))
      : rawLines;

    const items = [];
    for (const line of filtered) {
      const chunks = wrapLineToLength(line, 80);
      for (const chunk of chunks) {
        if (chunk.trim().length > 0) {
          items.push({ label: chunk });
        }
      }
    }
    items.push({ label: '$(close) Close', action: 'close' });

    await this._vscode.window.showQuickPick(items, {
      title: String(title || 'VibeLog'),
      placeHolder: 'Press Esc or select Close',
    });
  }

  async _presentError(res, rawInput) {
    const err = res.error || {
      title: res.message || 'VibeLog could not complete that request',
      body: res.detail || '',
      steps: ['Open the VibeLog output panel.', 'Retry your action.'],
      severity: 'error',
      canRetry: true,
    };

    const buttons = err.canRetry ? ['View Fix Steps', 'Retry'] : ['View Fix Steps'];
    const choice = await this._vscode.window.showErrorMessage(err.title, ...buttons);

    if (choice === 'View Fix Steps') {
      const stepLines = [];
      if (err.body) {
        stepLines.push(err.body, '');
      }
      for (let i = 0; i < (err.steps || []).length; i += 1) {
        stepLines.push(`${i + 1}. ${err.steps[i]}`);
      }
      if (this.outputChannel && typeof this.outputChannel.appendLine === 'function') {
        this.outputChannel.appendLine(`[help-steps] ${err.title}`);
        for (const l of stepLines) {
          this.outputChannel.appendLine(`  ${l}`);
        }
      }
      await this._showMultiLineQuickPick(`VibeLog — ${err.title}`, stepLines.join('\n'), false);
    } else if (choice === 'Retry' && rawInput && !this._retrying) {
      this._retrying = true;
      try {
        await this.handleInput(rawInput);
      } finally {
        this._retrying = false;
      }
    }
  }

  /**
   * Parses raw user input, routes it via ActionRouter, and renders the response
   * in VS Code UI controls.
   *
   * @param {string} rawInput
   */
  async handleInput(rawInput) {
    if (this._disposed) {
      return null;
    }

    const parsed = parseIntent(rawInput);

    if (parsed.intent === INTENTS.UNKNOWN && parsed.confidence === CONFIDENCE.LOW) {
      const suggestionItems = [
        ...(parsed.suggestions || []).map((s) => ({ label: s, kindType: 'suggestion' })),
        { label: '$(keyboard) Type again', kindType: 'reopen' },
      ];
      const picked = await this._vscode.window.showQuickPick(suggestionItems, {
        title: 'VibeLog — Did you mean:',
        placeHolder: 'Pick a command or type again',
      });
      if (!picked) {
        return null;
      }
      if (picked.kindType === 'reopen') {
        this.show();
        return null;
      }
      return this.handleInput(picked.label);
    }

    let res;
    switch (parsed.intent) {
      case INTENTS.SESSION_START: {
        const cleanedTask = parsed.raw
          .replace(/^(?:start|begin)(?:\s+new|\s+coding|\s+tracking|\s+session)*\s*/i, '')
          .trim();
        res = await this.actionRouter.startSession(cleanedTask);
        break;
      }
      case INTENTS.SESSION_END_WORKED:
      case INTENTS.SESSION_END_PARTLY:
      case INTENTS.SESSION_END_FAILED:
        res = await this.actionRouter.endSession(parsed.params.outcome, '');
        break;
      case INTENTS.SESSION_ADD_NOTE:
        res = await this.actionRouter.addNote(parsed.params.note);
        break;
      case INTENTS.SESSION_STATUS:
        res = await this.actionRouter.getStatus();
        break;
      case INTENTS.COACH_WHY_DROP:
      case INTENTS.COACH_RECURRING:
      case INTENTS.COACH_BEST_WORST_TIME:
      case INTENTS.COACH_LESSONS_CORRELATION:
      case INTENTS.COACH_RETRY_FILES:
        res = await this.actionRouter.runCoach(parsed.intent);
        break;
      case INTENTS.STATS_SUMMARY:
        res = await this.actionRouter.getSummary();
        break;
      case INTENTS.DASHBOARD_OPEN:
        res = await this.actionRouter.openDashboard();
        break;
      case INTENTS.EXPORT_RUN:
        res = await this.actionRouter.runExport();
        break;
      case INTENTS.LESSONS_SHOW:
        res = await this.actionRouter.showLessons();
        break;
      case INTENTS.DEMO_LOAD:
        res = await this.actionRouter.loadDemo();
        break;
      case INTENTS.HELP_CONFIG:
        res = await this.actionRouter.showHelpTopic('config');
        break;
      case INTENTS.HELP_MCP:
        res = await this.actionRouter.showHelpTopic('mcp');
        break;
      case INTENTS.HELP_SHOW:
      default: {
        const level = await this._resolveCurrentUserLevel();
        res = await this.actionRouter.showHelp(level);
        break;
      }
    }

    if (!res) {
      return null;
    }

    if (res.type === 'error') {
      await this._presentError(res, rawInput);
      return res;
    }

    const isMultiLineType =
      res.type === 'coach' ||
      res.type === 'summary' ||
      res.type === 'help' ||
      res.type === 'lessons' ||
      (res.detail && res.detail.includes('\n'));

    if (isMultiLineType) {
      const level = res.level || (await this._resolveCurrentUserLevel());
      const filterCasual = res.type === 'help' && level === LEVELS.CASUAL;
      await this._showMultiLineQuickPick(res.message, res.detail || res.message, filterCasual);
      return res;
    }

    const toastText = res.detail ? `VibeLog: ${res.message} — ${res.detail}` : `VibeLog: ${res.message}`;
    await this._vscode.window.showInformationMessage(toastText);
    if (res.milestone) {
      await this._vscode.window.showInformationMessage(`VibeLog: ${res.milestone}`);
    }
    return res;
  }

  dispose() {
    this._disposed = true;
    while (this._disposables.length > 0) {
      const d = this._disposables.pop();
      if (d && typeof d.dispose === 'function') {
        d.dispose();
      }
    }
    this._inputBox = null;
  }
}

module.exports = {
  PromptBar,
  wrapLineToLength,
};
