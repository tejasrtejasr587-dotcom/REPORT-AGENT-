'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { suggestLessonFromPattern } = require('../src/core/compounder');
const { createRedactor } = require('../src/core/redactor');
const { readEntries } = require('../src/core/telemetry');
const { ACTIVE_SESSION_KEY, createSessionManager } = require('../src/vscode/sessionManager');
const {
  ONBOARDING_DONE_KEY,
  ONBOARDING_USE_CASE_KEY,
  hasCompletedOnboarding,
  resetOnboardingState,
  runOnboarding,
} = require('../src/vscode/onboarding');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

function createMemento() {
  const store = new Map();
  return {
    _store: store,
    get(key, defaultValue) {
      return store.has(key) ? store.get(key) : defaultValue;
    },
    async update(key, value) {
      if (value === undefined) {
        store.delete(key);
      } else {
        store.set(key, value);
      }
    },
  };
}

function createHostTestVscode({
  infoHandler = async () => undefined,
  quickPickHandler = async () => undefined,
  inputBoxHandler = async () => undefined,
  isTrusted = true,
  workspaceRoot = null,
} = {}) {
  const editListeners = [];
  const fsWatcherHandlers = [];
  const watcherDisposed = [];
  const infoCalls = [];
  const outputLines = [];

  return {
    infoCalls,
    outputLines,
    watcherDisposed,
    workspace: {
      isTrusted,
      workspaceFolders: workspaceRoot ? [{ uri: { fsPath: workspaceRoot }, name: path.basename(workspaceRoot) }] : [],
      onDidChangeTextDocument(fn) {
        editListeners.push(fn);
        return { dispose: () => {} };
      },
      createFileSystemWatcher(pattern) {
        const handlers = { pattern, change: [], create: [] };
        fsWatcherHandlers.push(handlers);
        return {
          onDidChange(fn) {
            handlers.change.push(fn);
            return { dispose: () => {} };
          },
          onDidCreate(fn) {
            handlers.create.push(fn);
            return { dispose: () => {} };
          },
          dispose() {
            watcherDisposed.push(pattern);
          },
        };
      },
    },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    window: {
      async showInformationMessage(msg, ...rest) {
        const opts = typeof rest[0] === 'object' && rest[0] !== null ? rest.shift() : {};
        infoCalls.push({ msg, opts, buttons: rest });
        return infoHandler(msg, opts, rest);
      },
      async showQuickPick(items, opts) {
        return quickPickHandler(items, opts);
      },
      async showInputBox(opts) {
        return inputBoxHandler(opts);
      },
    },
    _emitEdit(scheme) {
      for (const fn of editListeners) {
        fn({ document: { uri: { scheme } } });
      }
    },
    _emitCommitFileChange() {
      for (const h of fsWatcherHandlers) {
        for (const fn of h.change) fn();
      }
    },
  };
}

function loadExtensionHostWithMockVscode(mockVscode) {
  const originalLoad = Module._load;
  const hostPath = require.resolve('../src/vscode/extensionHost');
  delete require.cache[hostPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') {
      return mockVscode;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/vscode/extensionHost');
  } finally {
    Module._load = originalLoad;
  }
}

test('sessionManager startWithPrompt, synchronous getActiveSessionSummary, appendNote (fail-closed), endWithOutcome, and trust gate', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  let nowMs = Date.parse('2026-11-29T10:00:00+05:30');
  const workspaceState = createMemento();
  let trusted = true;
  let liveDiags = [];

  const sm = createSessionManager({
    workspaceState,
    redactor,
    clock: {
      nowMs: () => nowMs,
      nowIso: () => '2026-11-29T10:00:00+05:30',
    },
    captureGitStart: async () => ({
      branch: 'main',
      head_before: 'sha-1',
      dirty_baseline: false,
      untracked_before: [],
    }),
    captureGitEnd: async (_ws, start) => ({
      ...start,
      head_after: 'sha-2',
      files_touched: ['src/app.js'],
      lines_added: 5,
      lines_removed: 1,
    }),
    collectDiagnosticsSnapshot: () => liveDiags,
    detectIde: () => 'antigravity',
    getWorkspaceRoot: () => ws,
    getWorkspaceName: () => 'demo-ws',
    getIsTrusted: () => trusted,
    getConfig: () => DEFAULT_CONFIG,
  });

  try {
    assert.equal(sm.getActiveSessionSummary(), null);

    await sm.startWithPrompt('Fix auth token check safely');
    nowMs += 95_000;
    liveDiags = [{ relativePath: 'src/a.js', code: 'TS2322', severity: 'error', message: 'Type err' }];

    // Strictly synchronous active summary with live diagnostics
    const activeSummary = sm.getActiveSessionSummary();
    assert.equal(activeSummary.elapsedSec, 95);
    assert.deepEqual(activeSummary.liveErrorsDelta, { errors_fixed: 0, errors_added: 1 });
    assert.equal(activeSummary.notesCount, 0);

    // Duplicate startWithPrompt throws SESSION_ALREADY_ACTIVE
    await assert.rejects(
      () => sm.startWithPrompt('Overlap'),
      (err) => err.code === 'SESSION_ALREADY_ACTIVE'
    );

    // Untrusted diagnostics must stay disabled even synchronously
    trusted = false;
    assert.equal(sm.getActiveSessionSummary().liveErrorsDelta, null);
    trusted = true;

    // appendNote redacts secrets cleanly and increments notesCount
    await sm.appendNote('Checked secret ghp_1234567890abcdefghij1234567890ab in auth.js');
    assert.equal(sm.getActiveSessionSummary().notesCount, 1);

    // endWithOutcome completes and clears ACTIVE_SESSION_KEY
    const completed = await sm.endWithOutcome('worked', 'Resolved cleanly');
    assert.equal(completed.rating, 'worked');
    assert.equal(workspaceState.get(ACTIVE_SESSION_KEY, null), null);

    const replayed = await readEntries(ws);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].notes.length, 1);
    assert.equal(replayed[0].notes[0].text.includes('ghp_'), false);
    assert.ok(replayed[0].notes[0].text.includes('[REDACTED:API_KEY]'));
  } finally {
    sm.dispose();
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('sessionManager debounced Git commit watcher and file-only idle detector dispose cleanly', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const workspaceState = createMemento();
  let currentSha = 'sha-initial';
  let sessionChanges = 0;
  let idleReplies = ['Snooze 10min', 'End: Failed'];

  const vsc = createHostTestVscode({
    workspaceRoot: ws,
    isTrusted: true,
    infoHandler: async (msg) => {
      if (msg.includes('Commit detected')) return 'Worked';
      if (msg.includes('No edits detected')) return idleReplies.shift() || 'Still going';
      return 'Still going';
    },
  });

  const sm = createSessionManager({
    workspaceState,
    redactor,
    clock: createFixedClock('2026-11-29T12:00:00+05:30', 5000),
    captureGitStart: async () => ({ branch: 'main', head_before: 'sha-initial', dirty_baseline: false }),
    captureGitEnd: async () => ({ branch: 'main', head_before: 'sha-initial', head_after: currentSha }),
    collectDiagnosticsSnapshot: () => [],
    detectIde: () => 'antigravity',
    getWorkspaceRoot: () => ws,
    getIsTrusted: () => true,
    getConfig: () => ({ ...DEFAULT_CONFIG, ux: { autoDetectCommit: true, idlePromptMinutes: 20, hudEnabled: true } }),
    readHeadSha: async () => currentSha,
    onSessionChanged: () => {
      sessionChanges += 1;
    },
    vscodeApi: vsc,
    commitDebounceMs: 25,
    idleTimeoutMs: 45,
    snoozeMs: 45,
  });

  try {
    await sm.startWithPrompt('Test commit detection debounce');
    sm.syncMonitors();

    // Non-file output edits do not reset idle timer; real file edit does
    vsc._emitEdit('output');
    vsc._emitEdit('file');

    // Simulate single commit touching both .git/HEAD and .git/logs/HEAD rapidly
    currentSha = 'sha-commit-2';
    vsc._emitCommitFileChange();
    vsc._emitCommitFileChange();
    const deadline1 = Date.now() + 2000;
    while ((sessionChanges < 1 || sm.getActiveSessionSummary() !== null) && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    // Only ONE prompt shown despite two watcher notifications, and session auto-ended as worked!
    assert.equal(vsc.infoCalls.filter((c) => c.msg.includes('Commit detected')).length, 1);
    assert.equal(sessionChanges, 1);
    assert.equal(sm.getActiveSessionSummary(), null);

    // Start second session to verify output-channel events do not keep idle timer alive
    await sm.startWithPrompt('Test file-only idle detector');
    await new Promise((r) => setTimeout(r, 25));
    vsc._emitEdit('output'); // must be ignored so idle fires on schedule (~45ms -> Snooze -> 45ms -> End: Failed)
    const deadline2 = Date.now() + 2000;
    while (sm.getActiveSessionSummary() !== null && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const idlePrompts = vsc.infoCalls.filter((c) => c.msg.includes('No edits detected'));
    assert.ok(idlePrompts.length >= 2);
    assert.equal(sm.getActiveSessionSummary(), null);
  } finally {
    sm.dispose();
    assert.ok(vsc.watcherDisposed.length >= 2);
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('onboarding runs 5-step flow cleanly, skips workspace config write when untrusted, and delegates demo guard', async () => {
  const ws = await createTempWorkspace();
  const context = { globalState: createMemento() };
  let loadDemoCalls = 0;
  let promptOpened = false;

  const vscUntrusted = createHostTestVscode({
    workspaceRoot: ws,
    isTrusted: false,
    infoHandler: async (msg) => (msg.includes('Welcome') ? 'Get Started' : 'Open Prompt Bar'),
    quickPickHandler: async (items, opts) => {
      if (opts.title.includes('2/5')) return items[0];
      if (opts.title.includes('3/5')) return items[1]; // pick autoDetectCommit: true
      if (opts.title.includes('4/5')) return items[1]; // pick loadDemo: true
      return items[0];
    },
  });

  try {
    const res = await runOnboarding(
      context,
      {
        loadDemo: async () => {
          loadDemoCalls += 1;
          return { type: 'demo_loaded' };
        },
      },
      {
        vscodeApi: vscUntrusted,
        workspaceRootFn: () => ws,
        isTrustedFn: () => false,
        onOpenPromptBar: () => {
          promptOpened = true;
        },
      }
    );

    assert.equal(res.completed, true);
    assert.equal(res.commitSettingWritten, false);
    assert.equal(hasCompletedOnboarding(context), true);
    assert.equal(context.globalState.get(ONBOARDING_USE_CASE_KEY), 'session_tracking');
    assert.equal(loadDemoCalls, 1);
    assert.equal(promptOpened, true);
    // Verify .vibelog/config.json was NOT created in untrusted workspace
    await assert.rejects(() => fs.access(path.join(ws, '.vibelog', 'config.json')), { code: 'ENOENT' });

    // Second run without force must skip automatically
    const skipped = await runOnboarding(context, null, { vscodeApi: vscUntrusted });
    assert.equal(skipped.skipped, true);

    // Trusted run after resetOnboardingState writes autoDetectCommit cleanly
    await resetOnboardingState(context);
    assert.equal(hasCompletedOnboarding(context), false);

    const trustedRes = await runOnboarding(context, { loadDemo: async () => ({ type: 'cancelled' }) }, {
      vscodeApi: vscUntrusted,
      workspaceRootFn: () => ws,
      isTrustedFn: () => true,
    });
    assert.equal(trustedRes.commitSettingWritten, true);
    const cfgJson = JSON.parse(await fs.readFile(path.join(ws, '.vibelog', 'config.json'), 'utf8'));
    assert.equal(cfgJson.ux.autoDetectCommit, true);
    assert.equal(context.globalState.get(ONBOARDING_DONE_KEY), true);
  } finally {
    await removeTempDir(ws);
  }
});

test('promptLessonApproval saves edited rule to LESSONS.md, respects Never pattern ignore, and preserves AGENTS.md safety on Sync', async () => {
  const ws = await createTempWorkspace();
  const context = { globalState: createMemento() };
  const suggestion = suggestLessonFromPattern({
    type: 'retry_chain',
    count: 3,
    sessionCount: 16,
    topFile: 'src/core/lock.js',
    exampleEntryIds: ['seed-19'],
  });

  const agentsPath = path.join(ws, 'AGENTS.md');
  const initialAgents = '# Repo Rules\r\n<!-- VIBELOG:START -->\r\nold rule\r\n<!-- VIBELOG:END -->\r\nKeep external notes.\r\n';
  await fs.writeFile(agentsPath, initialAgents, 'utf8');

  const vsc = createHostTestVscode({
    workspaceRoot: ws,
    isTrusted: true,
    infoHandler: async (msg) => {
      if (msg.includes('spotted a repeating habit')) return 'See Suggestion';
      if (msg.includes('Save this rule')) return 'Save Rule';
      if (msg.includes('Sync rules into AGENTS.md')) return 'Sync to AGENTS.md';
      if (msg.includes('Update the managed VIBELOG block')) return 'Approve & Apply';
      return undefined;
    },
    quickPickHandler: async (items) => items.find((i) => i.action === 'edit_title'),
    inputBoxHandler: async () => 'Always attach stack traces in lock.js edits',
  });

  const host = loadExtensionHostWithMockVscode(vsc);

  try {
    const outLines = [];
    const res = await host.promptLessonApproval(context, suggestion, {
      workspaceRoot: ws,
      isTrusted: true,
      vscodeApi: vsc,
      outputChannel: { appendLine: (l) => outLines.push(l), show: () => {} },
    });

    assert.equal(res.saved, true);
    assert.equal(res.agentsSynced, true);

    const lessonsContent = await fs.readFile(path.join(ws, '.vibelog', 'LESSONS.md'), 'utf8');
    assert.ok(lessonsContent.includes('Always attach stack traces in lock.js edits'));
    assert.ok(lessonsContent.includes(res.lessonVersion));

    const updatedAgents = await fs.readFile(agentsPath, 'utf8');
    assert.ok(updatedAgents.startsWith('# Repo Rules\r\n<!-- VIBELOG:START -->'));
    assert.ok(updatedAgents.endsWith('<!-- VIBELOG:END -->\r\nKeep external notes.\r\n'));

    // Never-for-pattern choice persists per patternType safely
    const vagueSuggestion = suggestLessonFromPattern({ type: 'vague_prompt', count: 4, sessionCount: 16 });
    const neverVsc = createHostTestVscode({
      workspaceRoot: ws,
      isTrusted: true,
      infoHandler: async () => 'Never for this pattern',
    });
    const r1 = await host.promptLessonApproval(context, vagueSuggestion, {
      workspaceRoot: ws,
      isTrusted: true,
      vscodeApi: neverVsc,
    });
    assert.equal(r1.dismissed, 'never');
    const r2 = await host.promptLessonApproval(context, vagueSuggestion, {
      workspaceRoot: ws,
      isTrusted: true,
      vscodeApi: neverVsc,
    });
    assert.equal(r2.skipped, true);
  } finally {
    await removeTempDir(ws);
  }
});
