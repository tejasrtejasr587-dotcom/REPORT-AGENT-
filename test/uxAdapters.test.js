'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const analyzer = require('../src/core/analyzer');
const coach = require('../src/core/coach');
const compounder = require('../src/core/compounder');
const configMod = require('../src/core/config');
const exportMod = require('../src/core/export');
const { createRedactor } = require('../src/core/redactor');
const seed = require('../src/core/seed');
const telemetry = require('../src/core/telemetry');
const { createClock } = require('../src/core/time');
const { ActionRouter } = require('../src/vscode/actionRouter');
const { PromptBar, wrapLineToLength } = require('../src/vscode/promptBar');
const { StatusBarHud, computeDayStreak } = require('../src/vscode/statusBarHud');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

function createMockVscode({
  quickPickHandler = async () => undefined,
  errorHandler = async () => undefined,
  infoHandler = async () => undefined,
} = {}) {
  const notifications = [];
  const quickPickCalls = [];
  const createdInputBoxes = [];
  const createdStatusItems = [];

  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  return {
    notifications,
    quickPickCalls,
    createdInputBoxes,
    createdStatusItems,
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor,
    window: {
      createInputBox() {
        const listeners = { accept: [], hide: [] };
        const ib = {
          title: '',
          placeholder: '',
          prompt: '',
          value: '',
          ignoreFocusOut: false,
          visible: false,
          disposed: false,
          onDidAccept(fn) {
            listeners.accept.push(fn);
            return { dispose: () => {} };
          },
          onDidHide(fn) {
            listeners.hide.push(fn);
            return { dispose: () => {} };
          },
          show() {
            ib.visible = true;
          },
          hide() {
            ib.visible = false;
            for (const fn of listeners.hide) fn();
          },
          dispose() {
            ib.disposed = true;
          },
          async _triggerAccept(text) {
            ib.value = text;
            for (const fn of listeners.accept) await fn();
          },
        };
        createdInputBoxes.push(ib);
        return ib;
      },
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment,
          priority,
          text: '',
          tooltip: '',
          command: '',
          backgroundColor: undefined,
          visible: false,
          disposed: false,
          show() {
            item.visible = true;
          },
          hide() {
            item.visible = false;
          },
          dispose() {
            item.disposed = true;
          },
        };
        createdStatusItems.push(item);
        return item;
      },
      async showQuickPick(items, opts) {
        quickPickCalls.push({ items, opts });
        return quickPickHandler(items, opts);
      },
      async showErrorMessage(message, ...buttons) {
        notifications.push({ level: 'error', message, buttons });
        return errorHandler(message, ...buttons);
      },
      async showInformationMessage(message, ...buttons) {
        notifications.push({ level: 'info', message, buttons });
        return infoHandler(message, ...buttons);
      },
    },
  };
}

function createFakeSessionManager(wsFn, redactor, clock) {
  let active = null;
  let notesCount = 0;

  return {
    setActiveMock(next) {
      active = next;
    },
    getActiveSessionSummary() {
      if (!active) return null;
      return {
        ...active,
        notesCount,
      };
    },
    async startWithPrompt(desc) {
      const ws = wsFn();
      const rec = await telemetry.appendEntry(
        ws,
        {
          entry_id: 'live-sess-1',
          event_type: 'session_start',
          ide: 'antigravity',
          prompt: desc || 'Working on feature',
        },
        { redactor, clock }
      );
      notesCount = 0;
      active = {
        entry_id: rec.entry_id,
        prompt: rec.prompt,
        elapsedSec: 45,
        liveErrorsDelta: { errors_fixed: 0, errors_added: 0 },
        notesCount: 0,
      };
      return active;
    },
    async appendNote(noteText) {
      if (!active) {
        const err = new Error('No active VibeLog session found');
        err.code = 'NO_ACTIVE_SESSION';
        throw err;
      }
      const res = await telemetry.appendNoteUpdate(wsFn(), active.entry_id, noteText, {
        redactor,
        clock,
      });
      notesCount += 1;
      active.notesCount = notesCount;
      return res;
    },
    async endWithOutcome(outcome, note) {
      if (!active) {
        const err = new Error('No active VibeLog session found');
        err.code = 'NO_ACTIVE_SESSION';
        throw err;
      }
      const completed = await telemetry.appendEntry(
        wsFn(),
        {
          entry_id: active.entry_id,
          event_type: 'session_end',
          output: note || `Finished (${outcome})`,
          rating: outcome,
          score: outcome === 'worked' ? 80 : outcome === 'partly' ? 50 : 20,
        },
        { redactor, clock }
      );
      active = null;
      return completed;
    },
  };
}

test('ActionRouter executes start, note, end, coach, summary, export, demo safety guard, and error mapping without throwing', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-29T10:00:00+05:30', 60_000);
  const outputLines = [];
  let trusted = true;
  let dashboardOpens = 0;
  let confirmAnswer = false;

  const sessionManager = createFakeSessionManager(() => ws, redactor, clock);
  const router = new ActionRouter({
    sessionManager,
    telemetry,
    analyzer,
    coach,
    compounder,
    config: configMod,
    seed,
    exportMod,
    openDashboardFn: async () => {
      dashboardOpens += 1;
    },
    outputChannel: { appendLine: (line) => outputLines.push(line) },
    workspaceRootFn: () => ws,
    isTrustedFn: () => trusted,
    confirmFn: async () => confirmAnswer,
    clock,
  });

  try {
    // Live score estimate calculation check
    const est = router._estimateScore({
      liveErrorsDelta: { errors_fixed: 3, errors_added: 1 },
      isRetryLikely: true,
    });
    // fixedDelta = +6, addedDelta = -3, retryDelta = -5 -> net = -2 -> min=18, likely=48, max=78
    assert.deepEqual({ min: est.min, likely: est.likely, max: est.max }, { min: 18, likely: 48, max: 78 });

    // 1. Add note with no active session -> maps gracefully to NO_ACTIVE_SESSION
    const noSess = await router.addNote('checked file');
    assert.equal(noSess.type, 'error');
    assert.ok(noSess.error.title.includes('No active session'));
    assert.ok(noSess.error.steps.length >= 2);

    // 2. Start session, add note, check status, end session
    const started = await router.startSession('Build UX router');
    assert.equal(started.type, 'session_started');
    assert.equal(started.citations[0], 'live-sess-1');

    const dupStart = await router.startSession('Duplicate');
    assert.equal(dupStart.type, 'error');
    assert.ok(dupStart.error.title.includes('already in progress'));

    const noted = await router.addNote('src/vscode/actionRouter.js:12 verified');
    assert.equal(noted.type, 'note_added');

    const status = await router.getStatus();
    assert.equal(status.type, 'status');
    assert.equal(status.active, true);
    assert.ok(status.detail.includes('Notes attached: 1'));

    const ended = await router.endSession('worked', 'Completed');
    assert.equal(ended.type, 'session_ended');
    assert.equal(ended.score, 80);

    // 3. loadDemo must ask confirmation when non-demo logs already exist!
    confirmAnswer = false;
    const canceledDemo = await router.loadDemo();
    assert.equal(canceledDemo.type, 'cancelled');
    assert.equal((await telemetry.readEntries(ws)).length, 1);

    confirmAnswer = true;
    const confirmedDemo = await router.loadDemo();
    assert.equal(confirmedDemo.type, 'demo_loaded');
    assert.equal((await telemetry.readEntries(ws)).length, 31);

    // 4. Summary, Coach, Export, Dashboard, Lessons, Help
    const summaryRes = await router.getSummary();
    assert.equal(summaryRes.type, 'summary');
    assert.ok(summaryRes.detail.includes('VIBELOG SESSION SUMMARY'));

    const coachRes = await router.runCoach('COACH_RECURRING');
    assert.equal(coachRes.type, 'coach');
    assert.ok(coachRes.citations.length > 0);

    const exportRes = await router.runExport();
    assert.equal(exportRes.type, 'export');
    assert.ok(exportRes.writtenFiles.includes('summary.txt'));

    const dashRes = await router.openDashboard();
    assert.equal(dashRes.type, 'dashboard');
    assert.equal(dashboardOpens, 1);

    const lessonsRes = await router.showLessons();
    assert.equal(lessonsRes.type, 'lessons');

    const helpCasual = await router.showHelp('casual');
    assert.equal(helpCasual.detail.includes('help mcp'), false);
    const helpPower = await router.showHelp('power');
    assert.ok(helpPower.detail.includes('help mcp'));
    const helpConfig = await router.showHelpTopic('config');
    assert.ok(helpConfig.detail.includes('vibelog.ux.autoDetectCommit'));

    // 5. Untrusted workspace blocks writes cleanly without throwing
    trusted = false;
    const untrustedStart = await router.startSession('Blocked');
    assert.equal(untrustedStart.type, 'error');
    assert.ok(untrustedStart.error.title.includes('restricted'));
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('PromptBar handles dynamic header, UNKNOWN QuickPick, line wrapping, casual Help filter, and View Fix Steps', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-29T10:00:00+05:30', 1000);
  const outputLines = [];
  let userLevelOverride = 'casual';
  let quickPickSelectionMode = 'first_suggestion';

  const vsc = createMockVscode({
    quickPickHandler: async (items) => {
      if (quickPickSelectionMode === 'view_only') return items[items.length - 1];
      return items[0];
    },
    errorHandler: async () => 'View Fix Steps',
  });

  const sessionManager = createFakeSessionManager(() => ws, redactor, clock);
  const router = new ActionRouter({
    sessionManager,
    telemetry,
    analyzer,
    coach,
    compounder,
    config: configMod,
    seed,
    exportMod,
    openDashboardFn: async () => {},
    outputChannel: { appendLine: (l) => outputLines.push(l) },
    workspaceRootFn: () => ws,
    isTrustedFn: () => true,
    clock,
    redactor,
  });

  const bar = new PromptBar({
    actionRouter: router,
    sessionManager,
    outputChannel: { appendLine: (l) => outputLines.push(l) },
    getUserLevelFn: () => userLevelOverride,
    getLastScoreFn: () => 82,
    vscodeApi: vsc,
  });

  try {
    bar.show();
    const ib = vsc.createdInputBoxes[0];
    assert.ok(ib.prompt.includes('Last score: 82'));

    // Unknown command triggers "VibeLog — Did you mean:" and routes picked suggestion ('start')
    quickPickSelectionMode = 'first_suggestion';
    await ib._triggerAccept('glorp xyz');
    assert.equal(vsc.quickPickCalls[0].opts.title, 'VibeLog — Did you mean:');
    assert.ok(vsc.notifications.some((n) => n.message.includes('Session started')));

    // Active header updates dynamically when shown again
    bar.show();
    assert.ok(ib.prompt.includes('Active: 00:45'));

    // Help for CASUAL excludes help mcp / help config and wraps <= 80 chars
    quickPickSelectionMode = 'view_only';
    await bar.handleInput('help');
    const helpCall = vsc.quickPickCalls[vsc.quickPickCalls.length - 1];
    assert.ok(helpCall.items.every((it) => it.label.length <= 80));
    assert.equal(helpCall.items.some((it) => it.label.includes('help mcp')), false);

    // Duplicate start fails -> showErrorMessage only gets View Fix Steps (not step strings) -> opens QuickPick
    await bar.handleInput('start');
    const errNotif = vsc.notifications.find((n) => n.level === 'error');
    assert.deepEqual(errNotif.buttons, ['View Fix Steps']);
    assert.ok(outputLines.some((l) => l.includes('[help-steps]')));

    // Long line wrapper check
    const wrapped = wrapLineToLength('word '.repeat(30), 80);
    assert.ok(wrapped.length >= 2);
    assert.ok(wrapped.every((l) => l.length <= 80));
  } finally {
    bar.dispose();
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('StatusBarHud covers all 8 ThemeColor states, local-offset streak, trust gate, and zero idle timers', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const vsc = createMockVscode();
  let trusted = true;
  let hudEnabled = true;
  let activeMock = null;
  // Local fixed clock at 2026-11-29 10:00:00+05:30
  const clock = createFixedClock('2026-11-29T10:00:00+05:30', 0);

  const hud = new StatusBarHud({
    sessionManager: { getActiveSessionSummary: () => activeMock },
    telemetry,
    workspaceRootFn: () => ws,
    isTrustedFn: () => trusted,
    getConfigFn: () => ({ ...configMod.DEFAULT_CONFIG, ux: { hudEnabled } }),
    clock: { ...clock, offsetEastMinutes: 330 },
    vscodeApi: vsc,
  });

  try {
    // 1. Idle empty
    let st = await hud.refresh();
    assert.equal(st.state, 'idle_empty');
    assert.equal(st.hasActiveTimer, false);
    assert.ok(st.text.includes('Ready'));

    // 2. Active < 5m -> timer starts ONLY when active
    activeMock = { entry_id: 'a1', elapsedSec: 120, liveErrorsDelta: { errors_fixed: 0, errors_added: 0 } };
    st = await hud.refresh();
    assert.equal(st.state, 'active_lt_5m');
    assert.equal(st.hasActiveTimer, true);

    // 3. Active >= 5m
    activeMock.elapsedSec = 360;
    st = await hud.refresh();
    assert.equal(st.state, 'active_ge_5m');

    // 4. Errors cleared
    activeMock.liveErrorsDelta = { errors_fixed: 2, errors_added: 0 };
    st = await hud.refresh();
    assert.equal(st.state, 'errors_cleared');
    assert.ok(st.text.includes('2 Fixed'));

    // 5. Errors increased -> warningBackground ThemeColor
    activeMock.liveErrorsDelta = { errors_fixed: 0, errors_added: 3 };
    st = await hud.refresh();
    assert.equal(st.state, 'errors_increased');
    assert.equal(vsc.createdStatusItems[0].backgroundColor.id, 'statusBarItem.warningBackground');

    // Untrusted workspace must ignore error deltas safely!
    trusted = false;
    st = await hud.refresh();
    assert.equal(st.state, 'active_ge_5m');
    assert.equal(vsc.createdStatusItems[0].backgroundColor, undefined);
    trusted = true;

    // 6. Exporting -> prominentBackground
    await hud.setExportingState(true);
    assert.ok(vsc.createdStatusItems[0].text.includes('Exporting'));
    assert.equal(vsc.createdStatusItems[0].backgroundColor.id, 'statusBarItem.prominentBackground');
    await hud.setExportingState(false);

    // 7. Error -> errorBackground
    await hud.setErrorState('Simulated failure');
    assert.equal(vsc.createdStatusItems[0].backgroundColor.id, 'statusBarItem.errorBackground');
    await hud.setErrorState(null);

    // 8. Idle with seeded history -> timer STOPPED cleanly + computes avg & 4-day streak (Nov 25..28 -> today Nov 29)
    activeMock = null;
    for (const entry of seed.generateSeedEntries()) {
      await telemetry.appendEntry(ws, entry, { redactor, clock });
    }
    st = await hud.refresh();
    assert.equal(st.state, 'idle_history');
    assert.equal(st.hasActiveTimer, false);
    assert.ok(st.text.includes('avg 55'));
    assert.ok(st.text.includes('4d streak'));

    // Streak math across -07:00 offset preserves recorded dateKey vs host timezone
    const negOffsetEntries = [
      { timestamp: '2026-11-28T23:30:00-07:00' }, // dateKey 2026-11-28 (even though UTC is Nov 29!)
      { timestamp: '2026-11-27T23:30:00-07:00' },
    ];
    assert.equal(
      computeDayStreak(negOffsetEntries, Date.parse('2026-11-29T05:00:00Z'), -420),
      2
    );

    // Config hudEnabled=false hides bar cleanly
    hudEnabled = false;
    const hidden = await hud.refresh();
    assert.equal(hidden.visible, false);
    assert.equal(vsc.createdStatusItems[0].visible, false);
  } finally {
    hud.dispose();
    assert.equal(vsc.createdStatusItems[0].disposed, true);
    await redactor.dispose();
    await removeTempDir(ws);
  }
});
