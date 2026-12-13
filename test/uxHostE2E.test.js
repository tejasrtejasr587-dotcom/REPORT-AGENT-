'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { ERROR_CODES, getErrorMessage } = require('../src/core/errorMessages');
const { generateSummaryText } = require('../src/core/export');
const { generateSeedEntries } = require('../src/core/seed');
const { readEntries } = require('../src/core/telemetry');
const { createTempWorkspace, removeTempDir } = require('./helpers');

function createMemento() {
  const store = new Map();
  return {
    get(key, d) {
      return store.has(key) ? store.get(key) : d;
    },
    async update(key, value) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
  };
}

function createFullExtensionHostMockVscode(wsRoot) {
  const registeredCommands = new Map();
  const inputBoxes = [];
  const statusItems = [];
  const notifications = [];
  const outputLines = [];
  const subscriptions = [];

  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  return {
    registeredCommands,
    inputBoxes,
    statusItems,
    notifications,
    outputLines,
    subscriptions,
    StatusBarAlignment: { Left: 1, Right: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    ThemeColor,
    Uri: { file: (fsPath) => ({ fsPath, scheme: 'file' }) },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    env: { appName: 'Antigravity' },
    languages: {
      getDiagnostics: () => [],
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: wsRoot }, name: path.basename(wsRoot) }],
      getConfiguration: () => ({ inspect: () => undefined }),
      onDidGrantWorkspaceTrust: () => ({ dispose: () => {} }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
      onDidChangeTextDocument: () => ({ dispose: () => {} }),
      createFileSystemWatcher: () => ({
        onDidChange: () => ({ dispose: () => {} }),
        onDidCreate: () => ({ dispose: () => {} }),
        dispose: () => {},
      }),
    },
    window: {
      activeTextEditor: null,
      createOutputChannel(name) {
        return {
          name,
          appendLine: (line) => outputLines.push(line),
          show: () => {},
          dispose: () => {},
        };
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
        statusItems.push(item);
        return item;
      },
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
          async _submit(text) {
            ib.value = text;
            for (const fn of listeners.accept) await fn();
          },
        };
        inputBoxes.push(ib);
        return ib;
      },
      async showInformationMessage(msg, ...rest) {
        const opts = typeof rest[0] === 'object' && rest[0] !== null ? rest.shift() : {};
        notifications.push({ level: 'info', msg, opts, buttons: rest });
        // Simulate Skip on startup onboarding so startup stays instant/clean
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        return undefined;
      },
      async showWarningMessage(msg, ...buttons) {
        notifications.push({ level: 'warn', msg, buttons });
        return undefined;
      },
      async showErrorMessage(msg, ...buttons) {
        notifications.push({ level: 'error', msg, buttons });
        if (buttons.includes('View Fix Steps')) return 'View Fix Steps';
        return undefined;
      },
      async showQuickPick(items) {
        return Array.isArray(items) ? items[items.length - 1] : undefined;
      },
      async showInputBox() {
        return undefined;
      },
    },
    commands: {
      registerCommand(id, fn) {
        registeredCommands.set(id, fn);
        return { dispose: () => registeredCommands.delete(id) };
      },
    },
  };
}

function loadHost(mockVscode) {
  const originalLoad = Module._load;
  for (const modName of [
    '../src/vscode/extensionHost',
    '../src/vscode/webviewPanel',
    '../src/vscode/diagnosticsSnapshot',
    '../src/vscode/pluginInspector',
    '../src/vscode/autopilotRunner',
    '../src/vscode/statusBarHud',
  ]) {
    try {
      delete require.cache[require.resolve(modName)];
    } catch {
      // ignore uncached
    }
  }
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../src/vscode/extensionHost');
  } finally {
    Module._load = originalLoad;
  }
}

test('Wave 4 E2E: extensionHost.activate registers all 18 commands non-blocking, traces "done it worked", shows friendly errors, and disposes cleanly', async () => {
  const ws = await createTempWorkspace();
  const mockVscode = createFullExtensionHostMockVscode(ws);
  const host = loadHost(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
  };

  try {
    // Non-blocking activation
    const ret = host.activate(context, {
      globalStoreDir: path.join(ws, '.global-test-store'),
    });
    assert.equal(ret, undefined);

    // Let non-blocking startup tasks settle briefly
    await new Promise((r) => setTimeout(r, 30));

    // All 14 commands registered (12 legacy + openPromptBar + resetOnboarding)
    for (const cmd of [
      'vibelog.startSession',
      'vibelog.endSession',
      'vibelog.analyzeWorkspace',
      'vibelog.openDashboard',
      'vibelog.exportBundle',
      'vibelog.askCoach',
      'vibelog.compoundLessons',
      'vibelog.configureMcp',
      'vibelog.migrateLegacy',
      'vibelog.scanLegacySecrets',
      'vibelog.validateConfig',
      'vibelog.proposeGitignore',
      'vibelog.openPromptBar',
      'vibelog.resetOnboarding',
      'vibelog.chooseNotepadFile',
      'vibelog.openNotepadFile',
      'vibelog.openSetupStudio',
      'vibelog.inspectPlugins',
      'vibelog.setOnlineApiKey',
      'vibelog.refreshOnlinePluginInfo',
      'vibelog.start',
      'vibelog.toggleAutopilot',
      'vibelog.revokeMainFolderPermission',
      'vibelog.openMistakeLab',
      'vibelog.importChatHistory',
      'vibelog.copyReport',
      'vibelog.exportPptx',
    ]) {
      assert.equal(mockVscode.registeredCommands.has(cmd), true, `Missing command: ${cmd}`);
    }

    // 1. Open Prompt Bar -> start session -> add note -> "done it worked"
    await mockVscode.registeredCommands.get('vibelog.openPromptBar')();
    assert.equal(mockVscode.inputBoxes.length, 1);
    const ib = mockVscode.inputBoxes[0];

    await ib._submit('start Verify Wave 4 end-to-end flow cleanly');
    let entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event_type, 'session_start');
    assert.equal(entries[0].ide, 'antigravity');

    await ib._submit('note src/vscode/extensionHost.js:10 traced prompt bar');
    await ib._submit('done it worked');
    await new Promise((r) => setTimeout(r, 40));

    entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].rating, 'worked');
    assert.equal(entries[0].score, 80);
    assert.equal(entries[0].notes.length, 1);
    assert.equal(entries[0].notes[0].text, 'src/vscode/extensionHost.js:10 traced prompt bar');

    // StatusBarHud should reflect idle score after "done it worked"
    assert.ok(mockVscode.statusItems[0].text.includes('avg 80'));

    // 2. Friendly error routing on legacy endSession with no active session
    mockVscode.window.showInputBox = async () => 'done';
    mockVscode.window.showQuickPick = async () => 'worked';
    await mockVscode.registeredCommands.get('vibelog.endSession')();
    const friendlyErr = mockVscode.notifications.find((n) => n.level === 'error');
    assert.ok(friendlyErr);
    assert.equal(friendlyErr.msg, getErrorMessage(ERROR_CODES.NO_ACTIVE_SESSION).title);
    assert.deepEqual(friendlyErr.buttons, ['View Fix Steps']);
  } finally {
    await host.deactivate();
    if (mockVscode.statusItems[0]) {
      assert.equal(mockVscode.statusItems[0].disposed, true);
    }
    if (mockVscode.inputBoxes[0]) {
      assert.equal(mockVscode.inputBoxes[0].disposed, true);
    }
    await removeTempDir(ws);
  }
});

test('Wave 4 manifest, .vscodeignore, zero runtime deps, core isolation, and jargon checks pass', async () => {
  const rootDir = path.join(__dirname, '..');
  const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));

  assert.equal(pkg.version, '0.7.0');
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, 'limited');

  const props = pkg.contributes.configuration.properties;
  assert.equal(props['vibelog.capture.mcpEnabled'].scope, 'application');
  assert.equal(props['vibelog.capture.autoCaptureEnabled'].scope, 'application');
  assert.equal(props['vibelog.autopilot.enabled'].scope, 'application');
  assert.equal(props['vibelog.autopilot.enabled'].default, false);
  assert.equal(props['vibelog.reports.visibleDir'].scope, 'application');
  assert.equal(props['vibelog.reports.autoOpenToast'].scope, 'application');
  assert.equal(props['vibelog.reports.autoOpenToast'].default, true);
  assert.equal(props['vibelog.online.enabled'].scope, 'application');
  assert.equal(props['vibelog.online.enabled'].default, false);
  assert.equal(props['vibelog.online.allowPluginLookup'].scope, 'application');
  assert.equal(props['vibelog.online.allowAiCoach'].scope, 'application');
  assert.equal(props['vibelog.online.aiEndpoint'].scope, 'application');
  assert.deepEqual(props['vibelog.ux.autoDetectCommit'].default, false);
  assert.deepEqual(props['vibelog.ux.idlePromptMinutes'].default, 20);
  assert.deepEqual(props['vibelog.ux.idlePromptMinutes'].minimum, 5);
  assert.deepEqual(props['vibelog.ux.idlePromptMinutes'].maximum, 120);
  assert.deepEqual(props['vibelog.ux.hudEnabled'].default, true);

  assert.ok(pkg.contributes.viewsContainers?.activitybar?.some((v) => v.id === 'vibelog-sidebar'));
  assert.ok(pkg.contributes.views?.['vibelog-sidebar']?.some((v) => v.id === 'vibelog.sidebarView'));
  assert.ok(pkg.contributes.keybindings.some((k) => k.command === 'vibelog.start' && k.key === 'ctrl+alt+v'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.openPromptBar'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.openMistakeLab'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.importChatHistory'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.copyReport'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.exportPptx'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.toggleOnlineMode'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.openProjectJourney'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.openReportsFolder'));
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'vibelog.chooseReportsFolder'));
  assert.equal(pkg.contributes.keybindings.some((k) => k.key === 'ctrl+shift+v'), false);

  const vscodeignore = await fs.readFile(path.join(rootDir, '.vscodeignore'), 'utf8');
  for (const excluded of ['test/**', 'docs/**', '.vibelog/**', '.github/**', '*.vsix']) {
    assert.ok(vscodeignore.includes(excluded), `Missing ${excluded} in .vscodeignore`);
  }

  // Zero vscode imports inside src/core/*
  const coreDir = path.join(rootDir, 'src', 'core');
  for (const f of await fs.readdir(coreDir)) {
    if (!f.endsWith('.js')) continue;
    const text = await fs.readFile(path.join(coreDir, f), 'utf8');
    assert.equal(/require\(['"]vscode['"]\)|from\s+['"]vscode['"]/.test(text), false, `${f} imports vscode`);
  }

  // Zero forbidden jargon in errorMessages.js and generateSummaryText()
  const errSrc = await fs.readFile(path.join(coreDir, 'errorMessages.js'), 'utf8');
  const summaryTxt = generateSummaryText(generateSeedEntries(), undefined);
  for (const term of ['jaccard', 'multiset', 'pareto', 'jsonl', 'telemetry.jsonl', 'schema_version']) {
    assert.equal(errSrc.toLowerCase().includes(term), false, `errorMessages.js leaked ${term}`);
    assert.equal(summaryTxt.toLowerCase().includes(term), false, `summary.txt leaked ${term}`);
  }
});

test('Wave 3 Host E2E: Setup Studio, Plugin Inspector, SecretStorage, and Opt-In Online Enrichment obey trust & scope invariants', async () => {
  const ws = await createTempWorkspace('vibelog-w3-host-');
  const secretsMap = new Map();
  const globalSettingsStore = new Map();
  const webviewListeners = [];
  const postedMessages = [];
  const createdPanels = [];
  let trusted = true;
  let fetchCalls = 0;

  const mockVscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ViewColumn: { One: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    Uri: { file: (fsPath) => ({ fsPath, scheme: 'file' }) },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    env: { appName: 'Antigravity' },
    extensions: {
      all: [
        {
          id: 'vscode.typescript-language-features',
          isActive: true,
          packageJSON: { displayName: 'TypeScript', isBuiltin: true },
        },
        {
          id: 'dbaeumer.vscode-eslint',
          isActive: true,
          packageJSON: {
            displayName: 'ESLint',
            version: '3.0.10',
            publisher: 'dbaeumer',
            categories: ['Linters'],
            activationEvents: ['onLanguage:javascript'],
            contributes: { commands: [{ title: 'Fix all' }], problemMatchers: [{}] },
          },
        },
      ],
    },
    languages: { getDiagnostics: () => [] },
    workspace: {
      get isTrusted() {
        return trusted;
      },
      workspaceFolders: [{ uri: { fsPath: ws }, name: path.basename(ws) }],
      getConfiguration: () => ({
        inspect: (key) =>
          globalSettingsStore.has(key) ? { globalValue: globalSettingsStore.get(key) } : undefined,
        update: async (key, val, target) => {
          assert.equal(target, 1, `Setting ${key} must write strictly to Global User Settings`);
          globalSettingsStore.set(key, val);
        },
      }),
      onDidGrantWorkspaceTrust: () => ({ dispose: () => {} }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
      onDidChangeTextDocument: () => ({ dispose: () => {} }),
      createFileSystemWatcher: () => ({
        onDidChange: () => ({ dispose: () => {} }),
        onDidCreate: () => ({ dispose: () => {} }),
        dispose: () => {},
      }),
    },
    window: {
      activeTextEditor: null,
      createOutputChannel: () => ({ appendLine: () => {}, show: () => {}, dispose: () => {} }),
      createStatusBarItem: () => ({
        text: '',
        tooltip: '',
        command: '',
        show: () => {},
        hide: () => {},
        dispose: () => {},
      }),
      createInputBox: () => ({
        onDidAccept: () => ({ dispose: () => {} }),
        onDidHide: () => ({ dispose: () => {} }),
        show: () => {},
        hide: () => {},
        dispose: () => {},
      }),
      createWebviewPanel: () => {
        const panel = {
          webview: {
            cspSource: 'vscode-webview://w3-e2e',
            html: '',
            asWebviewUri: (u) => ({ toString: () => `vscode-webview://w3-e2e/${path.basename(u.fsPath)}` }),
            onDidReceiveMessage(fn) {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
            postMessage: async (m) => {
              postedMessages.push(m);
              return true;
            },
          },
          reveal: () => {},
          onDidDispose: () => ({ dispose: () => {} }),
          dispose: () => {},
        };
        createdPanels.push(panel);
        return panel;
      },
      showInformationMessage: async (msg) => (msg.includes('Welcome to VibeLog') ? 'Skip Setup' : undefined),
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      showQuickPick: async () => undefined,
      showInputBox: async () => 'sk-test-secret-key-stored-only-in-secrets',
    },
    registeredCommands: new Map(),
    commands: {
      registerCommand(id, fn) {
        mockVscode.registeredCommands.set(id, fn);
        return { dispose: () => mockVscode.registeredCommands.delete(id) };
      },
    },
  };

  const host = loadHost(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
    secrets: {
      get: async (k) => secretsMap.get(k),
      store: async (k, v) => {
        secretsMap.set(k, v);
      },
      delete: async (k) => {
        secretsMap.delete(k);
      },
    },
  };

  try {
    host.activate(context, {
      globalStoreDir: path.join(ws, '.global-store'),
      fetchFn: async (url) => {
        fetchCalls += 1;
        if (url.includes('open-vsx.org')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ displayName: 'ESLint', downloadCount: 5000000, verified: true }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: 'Keep prompts specific.' } }] }),
        };
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    // 1. Set Online API Key -> stored strictly in SecretStorage, never in globalSettingsStore
    await mockVscode.registeredCommands.get('vibelog.setOnlineApiKey')();
    assert.equal(secretsMap.get('vibelog.online.apiKey'), 'sk-test-secret-key-stored-only-in-secrets');
    for (const val of globalSettingsStore.values()) {
      assert.equal(String(val).includes('sk-test-secret'), false);
    }

    // 2. Open Setup Studio directly -> saves preferences into Global User Settings
    await mockVscode.registeredCommands.get('vibelog.openSetupStudio')();
    assert.equal(createdPanels.length, 1);
    assert.ok(createdPanels[0].webview.html.includes('id="tab-btn-setup" class="tab-btn active"'));
    assert.ok(createdPanels[0].webview.html.includes('SecretStorage Key: Configured'));
    // Built-in vscode.* excluded, third-party ESLint included
    assert.equal(createdPanels[0].webview.html.includes('vscode.typescript-language-features'), false);
    assert.ok(createdPanels[0].webview.html.includes('dbaeumer.vscode-eslint'));

    // Offline by default: enrichPluginsOnline must refuse without making fetch calls
    await webviewListeners[0]({ type: 'enrichPluginsOnline' });
    assert.equal(fetchCalls, 0);

    // Save Setup Studio with obsidian-teal, custom accent, and Online Mode opt-ins
    await webviewListeners[0]({
      type: 'saveSetupStudio',
      settings: {
        ui: { theme: 'obsidian-teal', customAccentHex: '#14F1D9', density: 'compact' },
        autopilot: { stages: ['capture', 'redact', 'analyze'] },
        style: { tone: 'coaching', detail: 'comprehensive', focus: 'errors' },
        rules: { autoStartOnEdit: true, autoCompoundPrompt: true },
        ux: { autoDetectCommit: true, hudEnabled: true, idlePromptMinutes: 15 },
        scoring: {
          worked: 85,
          partly: 50,
          failed: 20,
          retryPenalty: 5,
          errorFixedBonusPerError: 2,
          errorFixedCap: 20,
          errorAddedPenaltyPerError: 3,
          errorAddedCap: 30,
        },
        storage: { globalStoreEnabled: true },
        online: {
          enabled: true,
          allowPluginLookup: true,
          allowAiCoach: true,
          aiEndpoint: 'api.example.invalid/v1/chat/completions',
        },
      },
    });
    assert.equal(globalSettingsStore.get('ui.theme'), 'obsidian-teal');
    assert.equal(globalSettingsStore.get('online.enabled'), true);
    assert.equal(globalSettingsStore.get('online.aiEndpoint'), 'https://api.example.invalid/v1/chat/completions');
    assert.ok(createdPanels[0].webview.html.includes('Online Enhanced'));

    // Now opt-in Open VSX enrichment and AI Deep Coach execute safely
    await webviewListeners[0]({ type: 'enrichPluginsOnline' });
    assert.equal(fetchCalls, 1);
    const cacheRaw = JSON.parse(await fs.readFile(path.join(ws, '.vibelog', 'plugin-cache.json'), 'utf8'));
    assert.equal(cacheRaw.plugins['dbaeumer.vscode-eslint'].downloadCount, 5000000);

    await webviewListeners[0]({ type: 'askAiDeepCoach', question: 'Analyze my error trends' });
    assert.equal(fetchCalls, 2);
    const aiMsg = postedMessages.find((m) => m.type === 'aiCoachResult');
    assert.equal(aiMsg.ok, true);
    assert.equal(aiMsg.source, 'online_ai');

    // Untrusted workspace blocks plugin inspection cleanly
    trusted = false;
    await mockVscode.registeredCommands.get('vibelog.inspectPlugins')();
    assert.equal(createdPanels[0].webview.html.includes('dbaeumer.vscode-eslint'), false);
  } finally {
    await host.deactivate();
    await removeTempDir(ws);
  }
});

test('v0.5.0 Host E2E: VibeLog: Start permission gating, 0-session X-Ray + Graph + Chat, traversal defense & Autopilot toggle', async () => {
  const ws = await createTempWorkspace();
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.writeFile(path.join(ws, 'src', 'main.js'), 'const a = require("./lib");\nmodule.exports = { a };\n', 'utf8');
  await fs.writeFile(path.join(ws, 'src', 'lib.js'), 'function computeX() { return 42; }\nmodule.exports = { computeX };\n', 'utf8');

  const outsideFile = path.join(path.dirname(ws), `outside-${Date.now()}.txt`);
  await fs.writeFile(outsideFile, 'secret', 'utf8');

  const baseMock = createFullExtensionHostMockVscode(ws);
  const createdPanels = [];
  const postedMessages = [];
  const webviewListeners = [];
  const openedDocs = [];
  const globalSettingsStore = new Map();
  let nextPermAnswer = 'Cancel';

  const mockVscode = {
    ...baseMock,
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { One: 1 },
    Uri: { file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }) },
    extensions: { all: [] },
    workspace: {
      ...baseMock.workspace,
      onDidSaveTextDocument: () => ({ dispose: () => {} }),
      async openTextDocument(uri) {
        openedDocs.push(uri.fsPath);
        return { uri };
      },
      getConfiguration() {
        return {
          inspect(key) {
            return { globalValue: globalSettingsStore.get(key) };
          },
          async update(key, value) {
            globalSettingsStore.set(key, value);
          },
        };
      },
    },
    window: {
      ...baseMock.window,
      async showTextDocument() {
        return {};
      },
      async showInformationMessage(msg, ...rest) {
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        if (msg.includes('create VIBELOG.html')) return nextPermAnswer;
        return undefined;
      },
      createWebviewPanel(_id, title) {
        const panel = {
          title,
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            asWebviewUri: (uri) => uri,
            postMessage: async (m) => {
              postedMessages.push(m);
              return true;
            },
            onDidReceiveMessage: (fn) => {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
          },
          reveal() {},
          onDidDispose() {},
          dispose() {},
        };
        createdPanels.push(panel);
        return panel;
      },
    },
  };

  const host = loadHost(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
  };

  try {
    host.activate(context, { globalStoreDir: path.join(ws, '.global-v05-test') });
    await new Promise((r) => setTimeout(r, 30));

    // 1. Cancel permission -> writes ZERO root files
    nextPermAnswer = 'Cancel';
    await mockVscode.registeredCommands.get('vibelog.start')();
    assert.equal(createdPanels.length, 0);
    assert.deepEqual((await fs.readdir(ws)).includes('VIBELOG.html'), false);

    // 2. Allow permission -> generates VIBELOG.html & vibelog-data/* and opens Dashboard with 0-session X-Ray + Graph + Search/Chat tabs
    nextPermAnswer = 'Allow (Recommended)';
    await mockVscode.registeredCommands.get('vibelog.start')();
    assert.equal(createdPanels.length, 1);
    const html = createdPanels[0].webview.html;
    assert.ok(html.includes('Completed-Project X-Ray'));
    assert.ok(html.includes('id="tab-btn-graph"'));
    assert.ok(html.includes('id="tab-btn-chat"'));
    assert.ok(await fs.stat(path.join(ws, 'VIBELOG.html')));
    assert.ok(await fs.stat(path.join(ws, 'vibelog-data', 'graph.json')));

    // 3. Offline Chat & Search queries work over Webview messages
    await webviewListeners[0]({ type: 'offlineChatQuery', question: 'Explain this completed project' });
    const chatReply = postedMessages.find((m) => m.type === 'offlineChatResult');
    assert.ok(chatReply);
    assert.equal(chatReply.mode, 'offline');
    assert.ok(chatReply.replyMarkdown.includes('lib.js'));

    await webviewListeners[0]({ type: 'searchQuery', query: 'computeX' });
    const searchReply = postedMessages.find((m) => m.type === 'searchResult');
    assert.ok(searchReply && searchReply.results.length >= 1);

    // 4. openFileAtNode opens valid relative workspace files and blocks path traversal outside ws
    await webviewListeners[0]({ type: 'openFileAtNode', filePath: 'src/lib.js' });
    assert.equal(openedDocs.length, 1);
    assert.ok(openedDocs[0].endsWith('lib.js'));

    await webviewListeners[0]({ type: 'openFileAtNode', filePath: `../${path.basename(outsideFile)}` });
    assert.equal(openedDocs.length, 1); // unchanged!

    // 5. Toggle Autopilot updates setting & profile safely
    const apStatus = await mockVscode.registeredCommands.get('vibelog.toggleAutopilot')();
    assert.ok(apStatus);
    assert.equal(globalSettingsStore.get('autopilot.enabled'), true);
    assert.equal(apStatus.paused, false);
  } finally {
    await host.deactivate();
    await fs.unlink(outsideFile).catch(() => {});
    await removeTempDir(ws);
  }
});

test('v0.6.0 Host E2E: Mistake Lab, Multi-Chat Import, Edit Expected, Copy Report, PPTX Export & Behavior AGENTS.md Sync', async () => {
  const ws = await createTempWorkspace();
  const baseMock = createFullExtensionHostMockVscode(ws);
  const agentsPath = path.join(ws, 'AGENTS.md');
  const existingAgents = 'User Custom Team Rule\r\nDo not delete.\r\n';
  await fs.writeFile(agentsPath, existingAgents, 'utf8');

  const createdPanels = [];
  const postedMessages = [];
  const webviewListeners = [];
  const clipboardWrites = [];
  let trusted = true;
  let approveAgentsSync = true;

  const mockVscode = {
    ...baseMock,
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { One: 1 },
    Uri: { file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }) },
    extensions: { all: [] },
    env: {
      appName: 'Antigravity',
      clipboard: {
        async writeText(txt) {
          clipboardWrites.push(txt);
        },
      },
    },
    workspace: {
      ...baseMock.workspace,
      get isTrusted() {
        return trusted;
      },
      onDidSaveTextDocument: () => ({ dispose: () => {} }),
      getConfiguration() {
        return {
          inspect: () => undefined,
          async update() {},
        };
      },
    },
    window: {
      ...baseMock.window,
      async showQuickPick(items) {
        return items[1] || items[0];
      },
      async showInformationMessage(msg, ...rest) {
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        if (msg.includes('AGENTS.md')) {
          return approveAgentsSync ? 'Approve & Apply' : undefined;
        }
        return undefined;
      },
      createWebviewPanel(_id, title) {
        const panel = {
          title,
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            asWebviewUri: (uri) => uri,
            postMessage: async (m) => {
              postedMessages.push(m);
              return true;
            },
            onDidReceiveMessage: (fn) => {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
          },
          reveal() {},
          onDidDispose() {},
          dispose() {},
        };
        createdPanels.push(panel);
        return panel;
      },
    },
  };

  const host = loadHost(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
  };

  try {
    host.activate(context, {
      globalStoreDir: path.join(ws, '.global-v06-test'),
      visibleReportsDir: path.join(ws, '.reports-v06-test'),
    });
    await new Promise((r) => setTimeout(r, 30));

    // 1. Open Mistake Lab tab
    await mockVscode.registeredCommands.get('vibelog.openMistakeLab')();
    assert.equal(createdPanels.length, 1);
    assert.ok(createdPanels[0].webview.html.includes('id="tab-btn-mistakes"'));

    // 2. Import multi-chat transcript with secret + duplicate check
    const rawChat = [
      'User: Fix auth timeout with sk-proj-1234567890abcdef123456 on src/auth.js',
      'Assistant: Applied timeout guard but hit TypeError in auth.js.',
    ].join('\n');
    await webviewListeners[0]({
      type: 'importChatTranscript',
      rawText: rawChat,
      format: 'turns',
      chatTitle: 'Auth Debug Chat',
    });
    const impReply = postedMessages.find((m) => m.type === 'importChatResult');
    assert.ok(impReply && impReply.ok);
    assert.equal(impReply.importedCount, 1);
    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].prompt.includes('sk-proj-'), false);
    assert.ok(entries[0].prompt.includes('[REDACTED:API_KEY]'));
    assert.equal(entries[0].chat_title, 'Auth Debug Chat');

    // Duplicate re-import skipped via content_hash
    await webviewListeners[0]({
      type: 'importChatTranscript',
      rawText: rawChat,
      format: 'turns',
      chatTitle: 'Auth Debug Chat',
    });
    const dupReply = postedMessages.filter((m) => m.type === 'importChatResult')[1];
    assert.ok(dupReply && dupReply.ok);
    assert.equal(dupReply.importedCount, 0);
    assert.equal(dupReply.skippedDuplicatesCount, 1);

    // 3. Edit Expected Outcome inline via updateExpectedOutcome
    await webviewListeners[0]({
      type: 'updateExpectedOutcome',
      entryId: entries[0].entry_id,
      expectedOutcome: 'Auth timeout passes strictly under sk-proj-1234567890abcdef123456 removal and unit tests pass',
    });
    const expSaved = postedMessages.find((m) => m.type === 'expectedOutcomeSaved');
    assert.ok(expSaved && expSaved.ok);
    assert.equal(expSaved.expectedOutcome.includes('sk-proj-'), false);
    assert.ok(expSaved.expectedOutcome.includes('[REDACTED:API_KEY]'));

    // 4. Copy 8-Slide PPT Outline & Full Report via clipboard
    await webviewListeners[0]({ type: 'copyReportFormat', format: 'pptOutline' });
    const copyRes = postedMessages.find((m) => m.type === 'copyReportResult');
    assert.ok(copyRes && copyRes.ok);
    assert.ok(copyRes.text.includes('## Slide 1:'));
    assert.ok(clipboardWrites[0].includes('## Slide 8:'));
    assert.equal(clipboardWrites[0].includes('sk-proj-'), false);

    // Also test direct Command Palette copyReport command
    const cmdCopyRes = await mockVscode.registeredCommands.get('vibelog.copyReport')('plainText');
    assert.ok(cmdCopyRes && cmdCopyRes.text.includes('VIBELOG SESSION SUMMARY'));

    // 5. Export valid OOXML .pptx binary inside .vibelog/exports/
    await webviewListeners[0]({ type: 'exportPptx' });
    const pptxRes = postedMessages.find((m) => m.type === 'pptxExportResult');
    assert.ok(pptxRes && pptxRes.ok);
    assert.ok(pptxRes.outputPath.endsWith('.pptx'));
    const pptxBytes = await fs.readFile(pptxRes.outputPath);
    assert.equal(pptxBytes[0], 0x50); // P
    assert.equal(pptxBytes[1], 0x4b); // K

    // 6. Sync Behavior Rules to AGENTS.md (preserves external CRLF + text)
    await webviewListeners[0]({ type: 'syncBehaviorAgents' });
    const syncRes = postedMessages.find((m) => m.type === 'behaviorSyncResult');
    assert.ok(syncRes && syncRes.ok);
    const updatedAgents = await fs.readFile(agentsPath, 'utf8');
    assert.ok(updatedAgents.startsWith(existingAgents));
    assert.ok(updatedAgents.includes('<!-- VIBELOG:START -->'));
    assert.ok(updatedAgents.includes('How to Work With This User'));

    // 7. Untrusted workspace refuses PPTX export, transcript import & AGENTS.md sync
    trusted = false;
    const cmdPptxUntrusted = await mockVscode.registeredCommands.get('vibelog.exportPptx')();
    assert.equal(cmdPptxUntrusted, null);
    await webviewListeners[0]({ type: 'exportPptx' });
    const blockedPptx = postedMessages.filter((m) => m.type === 'pptxExportResult').pop();
    assert.equal(blockedPptx.ok, false);
  } finally {
    await host.deactivate();
    await removeTempDir(ws);
  }
});

test('v0.7.0 Host E2E: Sidebar TreeView, MCP Live Enrichment Bridge, Online Toggle, GOAL.md, Visible Reports Hub, and VSIX Noise Filter', async () => {
  const { execFileSync } = require('node:child_process');
  const { createRedactor } = require('../src/core/redactor');
  const { buildPluginIntelligenceReport } = require('../src/core/pluginAnalyzer');
  const { appendEntry, readEntries: readTel } = require('../src/core/telemetry');
  const { saveAutopilotProfile } = require('../src/core/autopilot');

  const ws = await createTempWorkspace('vibelog-v07-e2e-');
  const visibleReportsDir = path.join(ws, '.visible-reports-hub');
  const outsideFile = path.join(path.dirname(ws), `outside-v07-${Date.now()}.txt`);
  await fs.writeFile(outsideFile, 'forbidden', 'utf8');

  // Set up real local Git repo with 1 commit and a stray .vsix clutter file + edited source file
  execFileSync('git', ['init'], { cwd: ws, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'dev@vibelog.local'], { cwd: ws, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'VibeLog Dev'], { cwd: ws, windowsHide: true });
  await fs.mkdir(path.join(ws, 'src'), { recursive: true });
  await fs.writeFile(path.join(ws, 'package.json'), JSON.stringify({ name: 'v07-demo', version: '0.7.0', main: 'src/app.js' }), 'utf8');
  await fs.writeFile(path.join(ws, 'src', 'app.js'), 'const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: ws, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'Genesis v0.7 commit'], { cwd: ws, windowsHide: true });
  await fs.writeFile(path.join(ws, 'src', 'app.js'), 'const x = 2;\n', 'utf8');
  await fs.writeFile(path.join(ws, 'vibelog-0.2.0.vsix'), 'binary-clutter', 'utf8');

  // Pre-seed one unenriched MCP entry lacking plugins/diagnostics/files
  const preRedactor = createRedactor();
  try {
    await appendEntry(
      ws,
      {
        entry_id: 'mcp-unenriched-1',
        event_type: 'session_end',
        capture_source: 'mcp',
        prompt: 'Update src/app.js and capture live plugins',
        output: 'Completed edit via MCP',
        rating: 'worked',
        score: 80,
      },
      { redactor: preRedactor }
    );
  } finally {
    await preRedactor.dispose();
  }

  // Configure autopilot profile upfront so save events can test empty/vsix noise guard
  const globalStoreDir = path.join(ws, '.global-v07-store');
  await saveAutopilotProfile(
    {
      configured: true,
      order: ['capture', 'redact', 'analyze'],
      rules: { autoStartOnSave: true, idleTimeoutMinutes: 10, autoEndOnCommit: true, autoRateWhenSilent: true },
    },
    { profilePath: path.join(globalStoreDir, 'autopilot-profile.json') }
  );

  const baseMock = createFullExtensionHostMockVscode(ws);
  const globalSettingsStore = new Map([['autopilot.enabled', true]]);
  const treeProviders = new Map();
  const openedExternal = [];
  const executedCommands = [];
  const createdPanels = [];
  const postedMessages = [];
  const webviewListeners = [];
  const notifications = [];
  const saveListeners = [];
  const activePlugins = [
    {
      id: 'dbaeumer.vscode-eslint',
      isActive: true,
      packageJSON: {
        displayName: 'ESLint',
        version: '3.0.10',
        publisher: 'dbaeumer',
        categories: ['Linters'],
        contributes: { problemMatchers: [{ name: '$eslint-stylish' }] },
      },
    },
  ];

  const mockVscode = {
    ...baseMock,
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ViewColumn: { One: 1 },
    Uri: { file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }) },
    TreeItem: class TreeItem {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class ThemeIcon {
      constructor(id) {
        this.id = id;
      }
    },
    EventEmitter: class EventEmitter {
      constructor() {
        this._listeners = new Set();
        this.event = (fn) => {
          this._listeners.add(fn);
          return { dispose: () => this._listeners.delete(fn) };
        };
      }
      fire(v) {
        for (const fn of this._listeners) fn(v);
      }
      dispose() {
        this._listeners.clear();
      }
    },
    extensions: { all: activePlugins },
    languages: {
      getDiagnostics: () => [
        [
          { fsPath: path.join(ws, 'src', 'app.js') },
          [{ severity: 0, source: 'eslint', code: 'no-unused-vars', message: 'Unused var' }],
        ],
      ],
    },
    env: {
      appName: 'Antigravity',
      async openExternal(uri) {
        openedExternal.push(uri.fsPath);
        return true;
      },
    },
    commands: {
      registerCommand: baseMock.commands.registerCommand,
      async executeCommand(cmd, ...args) {
        executedCommands.push({ cmd, args });
      },
    },
    workspace: {
      ...baseMock.workspace,
      onDidSaveTextDocument: (fn) => {
        saveListeners.push(fn);
        return { dispose: () => {} };
      },
      getConfiguration() {
        return {
          inspect(key) {
            return { globalValue: globalSettingsStore.get(key) };
          },
          async update(key, value) {
            globalSettingsStore.set(key, value);
          },
        };
      },
    },
    window: {
      ...baseMock.window,
      registerTreeDataProvider(viewId, provider) {
        treeProviders.set(viewId, provider);
        return { dispose: () => {} };
      },
      async showInformationMessage(msg, ...rest) {
        notifications.push({ msg, rest });
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        if (msg.includes('create VIBELOG.html')) return 'Allow (Recommended)';
        return undefined;
      },
      createWebviewPanel(_id, title) {
        const panel = {
          title,
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            asWebviewUri: (uri) => uri,
            postMessage: async (m) => {
              postedMessages.push(m);
              return true;
            },
            onDidReceiveMessage: (fn) => {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
          },
          reveal() {},
          onDidDispose() {},
          dispose() {},
        };
        createdPanels.push(panel);
        return panel;
      },
    },
  };

  const host = loadHost(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
  };

  try {
    host.activate(context, { globalStoreDir, visibleReportsDir });

    // 1. Live Enrichment Bridge enriches the pre-existing MCP entry automatically on startup!
    let enrichedEntries = [];
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      enrichedEntries = await readTel(ws);
      if (enrichedEntries[0]?.git?.branch && enrichedEntries[0]?.plugins?.active_plugins?.length) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(enrichedEntries.length, 1);
    assert.equal(enrichedEntries[0].prompt, 'Update src/app.js and capture live plugins');
    assert.equal(enrichedEntries[0].score, 80); // Score preserved on worked entry
    assert.ok(enrichedEntries[0].git.branch, `Expected branch; logs=${mockVscode.outputLines.join(' | ')}`);
    assert.ok(enrichedEntries[0].git.files_touched.includes('src/app.js'));
    assert.ok(enrichedEntries[0].plugins.active_plugins.includes('dbaeumer.vscode-eslint'));
    const plugReport = buildPluginIntelligenceReport({
      installedPlugins: [{ id: 'dbaeumer.vscode-eslint', displayName: 'ESLint', version: '3.0.10', isActive: true }],
      entries: enrichedEntries,
    });
    assert.equal(plugReport.plugins[0].sessionsActiveCount, 1);

    // 2. Sidebar Activity Bar TreeView registered & populated
    const sidebar = treeProviders.get('vibelog.sidebarView');
    assert.ok(sidebar, 'Missing Activity Bar sidebar provider');
    const rootSections = await sidebar.getChildren();
    assert.equal(rootSections.length, 3);
    const quickItems = await sidebar.getChildren(rootSections[0]);
    assert.ok(quickItems.some((it) => it.label.includes('Mode: Offline Local')));

    // 3. Toggle Online/Offline via command & webview pill
    await mockVscode.registeredCommands.get('vibelog.toggleOnlineMode')();
    assert.equal(globalSettingsStore.get('online.enabled'), true);
    const quickItemsOnline = await sidebar.getChildren(rootSections[0]);
    assert.ok(quickItemsOnline.some((it) => it.label.includes('Mode: Online Enhanced')));

    // 4. Open Dashboard -> Project Focus & Journey tab -> Save End-Product Goal
    await mockVscode.registeredCommands.get('vibelog.start')();
    assert.equal(createdPanels.length, 1);
    assert.ok(createdPanels[0].webview.html.includes('id="tab-btn-journey"'));
    assert.ok(createdPanels[0].webview.html.includes('vibelog-0.2.0.vsix'));

    await webviewListeners[0]({
      type: 'saveProjectGoal',
      goalText: 'Deliver offline-first analytics hub with secret sk-proj-1234567890abcdef123456 redacted',
    });
    const goalTextDisk = await fs.readFile(path.join(ws, '.vibelog', 'GOAL.md'), 'utf8');
    assert.equal(goalTextDisk.includes('sk-proj-'), false);
    assert.ok(goalTextDisk.includes('Deliver offline-first analytics hub'));

    // 5. Export PPTX -> mirrors into Visible Reports Hub, appears in Sidebar & fires Open File / Folder toast
    const pptxRes = await mockVscode.registeredCommands.get('vibelog.exportPptx')();
    assert.ok(pptxRes && pptxRes.visibleReportPath);
    assert.ok(await fs.stat(pptxRes.visibleReportPath));
    const reportNodes = await sidebar.getChildren(rootSections[2]);
    assert.ok(reportNodes.some((n) => n.label.endsWith('_Deck.pptx')));
    assert.ok(notifications.some((n) => n.msg.includes('Saved') && n.rest.includes('Open File')));

    // Opening a valid saved report works; opening a path outside Visible Hub / .vibelog is blocked
    await mockVscode.registeredCommands.get('vibelog.openSavedReport')(pptxRes.visibleReportPath);
    assert.equal(openedExternal[openedExternal.length - 1], pptxRes.visibleReportPath);
    await webviewListeners[0]({ type: 'openReportFile', filePath: outsideFile });
    assert.equal(openedExternal.includes(outsideFile), false);

    // 6. Autopilot ignores binary .vsix save cleanly without starting an empty session
    for (const fn of saveListeners) {
      await fn({ uri: { fsPath: path.join(ws, 'vibelog-0.2.0.vsix') } });
    }
    await new Promise((r) => setTimeout(r, 40));
    const afterVsixEntries = await readTel(ws);
    assert.equal(afterVsixEntries.length, 1); // No new empty/vsix entry created!
  } finally {
    await host.deactivate();
    await fs.unlink(outsideFile).catch(() => {});
    await removeTempDir(ws);
  }
});
