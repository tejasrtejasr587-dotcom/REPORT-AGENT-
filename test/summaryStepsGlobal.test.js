'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const analyzer = require('../src/core/analyzer');
const { analyzeEntries } = analyzer;
const { renderAllCharts } = require('../src/core/charts');
const coach = require('../src/core/coach');
const configMod = require('../src/core/config');
const { DEFAULT_CONFIG, getGlobalStoreDir, resolveConfig } = configMod;
const { buildDashboardCsp, buildDashboardHtml, classifyEntryCategory, escapeHtml } = require('../src/core/dashboardHtml');
const exportMod = require('../src/core/export');
const { appendToNotepadMirror, formatNotepadBlock } = require('../src/core/notepadMirror');
const { createRedactor } = require('../src/core/redactor');
const telemetry = require('../src/core/telemetry');
const {
  appendEntry,
  appendNoteUpdate,
  appendRatingUpdate,
  getTelemetryPaths,
  readEntries,
  replayTelemetryRecords,
  syncWorkspaceToGlobalStore,
} = telemetry;
const { createMcpServer, parseCliArgs, validateWorkspacePath } = require('../src/mcp/server');
const { ActionRouter } = require('../src/vscode/actionRouter');
const { StatusBarHud } = require('../src/vscode/statusBarHud');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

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

function sendJsonRpc(stream, obj) {
  stream.write(`${JSON.stringify(obj)}\n`);
}

function collectJsonLines(stream) {
  const out = [];
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) out.push(JSON.parse(line));
    }
  });
  return out;
}

function createHostMockVscode(wsRootOrNull, options = {}) {
  const registeredCommands = new Map();
  const webviewListeners = [];
  const createdPanels = [];
  const statusItems = [];
  const inputBoxes = [];
  const notifications = [];
  const outputLines = [];
  let workspaceFolders = wsRootOrNull
    ? [{ uri: { fsPath: wsRootOrNull }, name: path.basename(wsRootOrNull) }]
    : [];
  let isTrusted = options.isTrusted !== undefined ? options.isTrusted : true;

  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  return {
    registeredCommands,
    webviewListeners,
    createdPanels,
    statusItems,
    inputBoxes,
    notifications,
    outputLines,
    setWorkspaceRoot(nextRoot) {
      workspaceFolders = nextRoot
        ? [{ uri: { fsPath: nextRoot }, name: path.basename(nextRoot) }]
        : [];
    },
    setTrusted(val) {
      isTrusted = Boolean(val);
    },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ViewColumn: { One: 1 },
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
      get isTrusted() {
        return isTrusted;
      },
      get workspaceFolders() {
        return workspaceFolders;
      },
      getConfiguration: () => ({
        inspect: (key) => {
          if (key === 'storage.globalStoreEnabled' && options.globalStoreEnabled !== undefined) {
            return { globalValue: options.globalStoreEnabled };
          }
          if (key === 'notepad.filePath' && options.globalNotepadPath) {
            return { globalValue: options.globalNotepadPath };
          }
          return undefined;
        },
        update: async () => {},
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
      createOutputChannel(name) {
        return {
          name,
          appendLine: (line) => outputLines.push(line),
          show: () => {},
          dispose: () => {},
        };
      },
      createStatusBarItem() {
        const item = {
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
          onDidAccept(fn) {
            listeners.accept.push(fn);
            return { dispose: () => {} };
          },
          onDidHide(fn) {
            listeners.hide.push(fn);
            return { dispose: () => {} };
          },
          show: () => {},
          hide: () => {
            for (const fn of listeners.hide) fn();
          },
          dispose: () => {},
          async _submit(text) {
            ib.value = text;
            for (const fn of listeners.accept) await fn();
          },
        };
        inputBoxes.push(ib);
        return ib;
      },
      createWebviewPanel() {
        const panel = {
          webview: {
            cspSource: 'vscode-webview://global-test',
            html: '',
            asWebviewUri: (u) => ({ toString: () => `vscode-webview://global-test/${path.basename(u.fsPath)}` }),
            onDidReceiveMessage(fn) {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
          },
          reveal: () => {},
          onDidDispose: () => ({ dispose: () => {} }),
          dispose: () => {},
        };
        createdPanels.push(panel);
        return panel;
      },
      showInformationMessage: async (msg) => {
        notifications.push({ level: 'info', msg });
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        return undefined;
      },
      showWarningMessage: async (msg) => {
        notifications.push({ level: 'warn', msg });
        return undefined;
      },
      showErrorMessage: async (msg) => {
        notifications.push({ level: 'error', msg });
        return undefined;
      },
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
    },
    commands: {
      registerCommand(id, fn) {
        registeredCommands.set(id, fn);
        return { dispose: () => registeredCommands.delete(id) };
      },
    },
  };
}

function loadHostWithMock(mockVscode) {
  const originalLoad = Module._load;
  for (const modName of [
    '../src/vscode/extensionHost',
    '../src/vscode/webviewPanel',
    '../src/vscode/diagnosticsSnapshot',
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

test('telemetry: redacts summary & steps fail-closed, logs CATEGORY/SUMMARY/STEPS, and replays without clobbering', async () => {
  const ws = await createTempWorkspace('vibelog-steps-tel-');
  const redactor = createRedactor();
  const badRedactor = createRedactor({ customPatterns: ['(a+)+$'], workerTimeoutMs: 60 });
  const clock = createFixedClock('2026-12-03T18:00:00+05:30', 60_000);

  try {
    const fakeSecret = 'sk-' + '1234567890abcdefghijklmnopqrstuvwxyz';
    const created = await appendEntry(
      ws,
      {
        entry_id: 'step-sess-1',
        event_type: 'session_start',
        ide: 'antigravity',
        prompt: 'Fix auth token handling',
        category: 'ISSUE',
        summary: `Fixed token leak involving ${fakeSecret} cleanly.`,
        steps: [
          `Audited header parsing near ${fakeSecret}`,
          'Added fail-closed redaction guard before lock acquisition',
        ],
      },
      { redactor, clock }
    );

    assert.equal(created.schema_version, 1);
    assert.equal(created.category, 'issue');
    assert.equal(created.summary.includes(fakeSecret), false);
    assert.ok(created.summary.includes('[REDACTED:'));
    assert.equal(created.steps.length, 2);
    assert.equal(created.steps[0].includes(fakeSecret), false);
    assert.ok(created.steps[0].includes('[REDACTED:'));

    // Later session_end / rating / note / attachment deltas must NOT clobber category, summary, or steps
    await appendEntry(
      ws,
      {
        entry_id: 'step-sess-1',
        event_type: 'session_end',
        output: 'Completed auth fix and verified unit tests',
        rating: 'worked',
        score: 80,
        category: null,
        summary: null,
        steps: [],
      },
      { redactor, clock }
    );
    await appendNoteUpdate(ws, 'step-sess-1', 'Verified locally on Windows 11', { redactor, clock });
    await appendRatingUpdate(ws, { entry_id: 'step-sess-1', rating: 'worked', score: 85 }, { redactor, clock });

    const replayed = await readEntries(ws);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].category, 'issue');
    assert.ok(replayed[0].summary.includes('Fixed token leak involving [REDACTED:'));
    assert.equal(replayed[0].steps.length, 2);
    assert.equal(replayed[0].notes.length, 1);
    assert.equal(replayed[0].score, 85);

    const logText = await fs.readFile(getTelemetryPaths(ws).logPath, 'utf8');
    assert.ok(logText.includes('CATEGORY: issue'));
    assert.ok(logText.includes('SUMMARY:\nFixed token leak'));
    assert.ok(logText.includes('STEPS:\n1. '));
    assert.ok(logText.includes('2. Added fail-closed redaction guard'));

    // Legacy record lacking category/summary/steps replays cleanly
    const legacyReplayed = replayTelemetryRecords([
      {
        schema_version: 1,
        entry_id: 'legacy-1',
        event_type: 'session_end',
        timestamp: '2026-12-03T17:00:00+05:30',
        prompt: 'Old session',
        output: 'Done',
      },
    ]);
    assert.equal(legacyReplayed[0].category, null);
    assert.equal(legacyReplayed[0].summary, null);
    assert.deepEqual(legacyReplayed[0].steps, []);

    // Fail-closed redaction aborts if a step triggers ReDoS timeout
    const badWs = await createTempWorkspace('vibelog-steps-fail-');
    try {
      await assert.rejects(
        () =>
          appendEntry(
            badWs,
            {
              entry_id: 'fail-step',
              prompt: 'Safe prompt',
              summary: 'Safe summary',
              steps: [`${'a'.repeat(35)}!`],
            },
            { redactor: badRedactor, clock }
          ),
        (err) => err && err.code === 'VIBELOG_REDACTION_FAILED'
      );
      await assert.rejects(() => fs.access(getTelemetryPaths(badWs).telemetryPath), { code: 'ENOENT' });
    } finally {
      await removeTempDir(badWs);
    }
  } finally {
    await redactor.dispose();
    await badRedactor.dispose();
    await removeTempDir(ws);
  }
});

test('dashboardHtml: renders tabs, Plain-English Summary, filters, Scope switcher, legacy fallback, expandable prompts, and escapes XSS under strict CSP', () => {
  const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const longPrompt = `Refactor telemetry pipeline ${'x'.repeat(150)} ${xss}`;
  const entries = [
    {
      entry_id: 'e-issue',
      timestamp: '2026-12-03T10:00:00+05:30',
      ide: 'antigravity',
      workspace_name: 'repo-alpha',
      rating: 'worked',
      score: 86,
      prompt: longPrompt,
      output: `Resolved bug safely ${xss}`,
      category: 'issue',
      summary: `Solved XSS bug cleanly ${xss}`,
      steps: [`Inspected DOM sink ${xss}`, 'Wrapped output in escapeHtml()'],
      git: { files_touched: ['src/core/dashboardHtml.js', xss] },
      diagnostics: { errors_fixed: 2, errors_added: 0, error_codes_added: [] },
    },
    {
      entry_id: 'e-legacy-upgrade',
      timestamp: '2026-12-03T09:00:00+05:30',
      ide: 'vscode',
      workspace_name: 'repo-beta',
      rating: 'partly',
      score: 60,
      prompt: 'Upgrade build pipeline and add caching support',
      output: 'Legacy output summary without explicit steps',
      notes: [{ ts: '2026-12-03T09:05:00+05:30', text: 'Followed up with smoke check' }],
      diagnostics: { errors_fixed: 0, errors_added: 1, error_codes_added: ['TS2304'] },
    },
    {
      entry_id: 'e-legacy-fix',
      timestamp: '2026-12-03T08:00:00+05:30',
      ide: 'antigravity',
      prompt: 'Fix broken startup crash error on Windows',
      output: 'Repaired spawn path',
    },
  ];

  // Category inference check for legacy entries
  assert.equal(classifyEntryCategory(entries[0]).filterGroup, 'issue');
  assert.equal(classifyEntryCategory(entries[1]).filterGroup, 'upgrade');
  assert.equal(classifyEntryCategory(entries[2]).filterGroup, 'issue');

  const analysis = analyzeEntries(entries, DEFAULT_CONFIG);
  const charts = renderAllCharts(analysis);
  const nonce = 'nonceScopeTest123';
  const cspSource = 'vscode-webview://test-panel';

  const html = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    isTrusted: true,
    scopeState: {
      activeScope: 'global',
      hasWorkspace: true,
      projectCount: 0,
      globalCount: 3,
      fallbackBanner: `No sessions logged in this folder yet — showing All Projects (3 entries) ${xss}`,
    },
  });

  // Strict CSP & zero inline handlers / unescaped XSS / raw URLs
  assert.ok(html.includes(escapeHtml(buildDashboardCsp(cspSource, nonce))));
  const htmlWithoutEscapedTags = html.replace(/&lt;[\s\S]*?&gt;/g, '');
  assert.equal(/<[a-z][^>]*\son(?:click|error|load|change)\s*=/i.test(htmlWithoutEscapedTags), false);
  assert.equal(html.includes('onclick='), false);
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x onerror=alert(2)>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  const withoutSvgNs = html
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvgNs), false);

  // Tabs, Summary Card, Filters, Scope Switcher, Expandable details & Legacy Fallback
  assert.ok(html.includes('Overview &amp; Charts'));
  assert.ok(html.includes('Summary &amp; Detailed Steps'));
  assert.ok(html.includes('Plain-English Summary'));
  assert.ok(html.includes('VIBELOG SESSION SUMMARY'));
  assert.ok(html.includes('id="btn-copy-summary"'));
  assert.ok(html.includes('data-filter="all">All (3)</button>'));
  assert.ok(html.includes('data-filter="issue">Issues Solved (2)</button>'));
  assert.ok(html.includes('data-filter="upgrade">Upgrades (1)</button>'));
  assert.ok(html.includes('data-filter="other">Other (0)</button>'));
  assert.ok(html.includes('id="scope-btn-project"'));
  assert.ok(html.includes('This Project (0)'));
  assert.ok(html.includes('All Projects (3)'));
  assert.ok(html.includes('No sessions logged in this folder yet — showing All Projects (3 entries)'));
  assert.ok(html.includes('<details class="prompt-details">'));
  assert.ok(html.includes('<details class="step-card"'));
  assert.ok(html.includes('Wrapped output in escapeHtml()'));
  assert.ok(html.includes('Legacy output summary without explicit steps'));
  assert.ok(html.includes('Followed up with smoke check'));
  assert.ok(html.includes('repo-alpha'));
  assert.ok(html.includes('repo-beta'));
});

test('notepadMirror: formats CATEGORY, SUMMARY, STEPS TAKEN in CRLF and redacts fail-closed', async () => {
  const dir = await createTempWorkspace('vibelog-np-steps-');
  const redactor = createRedactor();
  const clock = createFixedClock('2026-12-03T19:00:00+05:30');
  try {
    const fakeSecret = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    const preview = formatNotepadBlock(
      {
        eventType: 'session_end',
        entry: {
          workspace_name: 'AGENTIC REPORT',
          rating: 'worked',
          score: 80,
          category: 'upgrade',
          prompt: 'Add Summary tab',
          summary: 'Added Summary & Detailed Steps tab to Dashboard.',
          steps: ['Updated telemetry.js schema', 'Added dashboard tab and filters'],
          output: 'Done',
        },
      },
      clock
    );
    assert.equal(preview.replace(/\r\n/g, '').includes('\n'), false);
    assert.ok(preview.includes('CATEGORY: Upgrade\r\n'));
    assert.ok(preview.includes('SUMMARY:\r\nAdded Summary & Detailed Steps tab to Dashboard.\r\n'));
    assert.ok(
      preview.includes(
        'STEPS TAKEN:\r\n1. Updated telemetry.js schema\r\n2. Added dashboard tab and filters\r\n'
      )
    );

    const outPath = path.join(dir, 'Steps-Log.txt');
    await appendToNotepadMirror({
      filePath: outPath,
      eventType: 'session_end',
      entry: {
        workspace_name: 'AGENTIC REPORT',
        category: 'issue',
        prompt: 'Scrub token leak',
        summary: `Fixed token ${fakeSecret}`,
        steps: [`Removed token ${fakeSecret} from fixture`],
        output: 'Clean',
      },
      redactor,
      clock,
    });
    const written = await fs.readFile(outPath, 'utf8');
    assert.equal(written.includes(fakeSecret), false);
    assert.ok(written.includes('CATEGORY: Issue Solved\r\n'));
    assert.ok(written.includes('[REDACTED:'));
  } finally {
    await redactor.dispose();
    await removeTempDir(dir);
  }
});

test('config & telemetry: vibelog.storage.globalStoreEnabled application scope, getGlobalStoreDir, and .vibelog path handling', async () => {
  const ws = await createTempWorkspace('vibelog-cfg-global-');
  try {
    const pkgRaw = await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const prop = pkg.contributes.configuration.properties['vibelog.storage.globalStoreEnabled'];
    assert.equal(prop.type, 'boolean');
    assert.equal(prop.default, true);
    assert.equal(prop.scope, 'application');
    assert.equal(DEFAULT_CONFIG.storage.globalStoreEnabled, true);

    const gDir = getGlobalStoreDir(ws);
    assert.equal(gDir, path.join(path.resolve(ws), '.vibelog'));
    assert.equal(getTelemetryPaths(gDir).telemetryPath, path.join(gDir, 'telemetry.jsonl'));

    // Reject .vibelog/config.json attempts to override storage.globalStoreEnabled
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({ storage: { globalStoreEnabled: false } }),
      'utf8'
    );
    const res = resolveConfig({ workspaceRoot: ws, isTrusted: true, userSettings: {} });
    assert.equal(res.config.storage.globalStoreEnabled, true);
    assert.ok(res.warnings.some((w) => w.includes('storage settings cannot be set')));
  } finally {
    await removeTempDir(ws);
  }
});

test('MCP server: dynamic workspace_path routing, invalid path rejection, standalone global fallback, global & notepad mirroring', async () => {
  const rootDir = await createTempWorkspace('vibelog-mcp-multi-');
  const projA = path.join(rootDir, 'project-alpha');
  const projB = path.join(rootDir, 'project-beta');
  const globalDir = path.join(rootDir, 'home', '.vibelog');
  const notepadPath = path.join(rootDir, 'Desktop', 'VibeLog-Notepad.txt');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });

  try {
    // Path validator checks
    assert.equal((await validateWorkspacePath('relative/dir')).valid, false);
    assert.equal((await validateWorkspacePath(`${projA}\0evil`)).valid, false);
    assert.equal((await validateWorkspacePath(path.join(rootDir, 'missing-folder'))).valid, false);
    await fs.writeFile(path.join(rootDir, 'a-file.txt'), 'hi', 'utf8');
    assert.equal((await validateWorkspacePath(path.join(rootDir, 'a-file.txt'))).valid, false);
    assert.equal((await validateWorkspacePath(projA)).valid, true);

    const cli = parseCliArgs([
      '--trusted',
      '--mcp-enabled',
      '--global-store',
      '--notepad-file',
      notepadPath,
    ]);
    assert.equal(cli.globalStoreEnabled, true);
    assert.equal(cli.workspaceRoot, getGlobalStoreDir());

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const responses = collectJsonLines(stdout);

    const server = createMcpServer({
      workspaceRoot: globalDir,
      isTrusted: true,
      globalStoreEnabled: true,
      globalStoreDir: globalDir,
      userSettings: {
        capture: { mcpEnabled: true },
        storage: { globalStoreEnabled: true },
        notepad: { filePath: notepadPath },
      },
      clock: createFixedClock('2026-12-03T20:00:00+05:30', 60_000),
      stdin,
      stdout,
      stderr,
    });
    server.start();

    sendJsonRpc(stdin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    // Invalid workspace_path must reject fail-closed without writing anywhere
    sendJsonRpc(stdin, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'vibelog_log_interaction',
        arguments: {
          workspace_path: 'relative/bad/path',
          prompt: 'Bad path test',
          output: 'Should fail',
        },
      },
    });
    // Call 1: Project A with structured steps
    sendJsonRpc(stdin, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'vibelog_log_interaction',
        arguments: {
          workspace_path: projA,
          prompt: 'Implement rate limiter in Project A',
          output: 'Added sliding window rate limiter and tests.',
          rating: 'worked',
          category: 'feature',
          summary: 'Added rate limiter to API gateway in Project A.',
          steps: ['Added limiter middleware', 'Added unit tests'],
          ide: 'antigravity',
        },
      },
    });
    // Call 2: Project B
    sendJsonRpc(stdin, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'vibelog_log_interaction',
        arguments: {
          workspace_path: projB,
          prompt: 'Fix crash in Project B parser',
          output: 'Guarded null AST node safely.',
          rating: 'worked',
          category: 'issue',
          summary: 'Fixed null-dereference crash in Project B.',
          steps: ['Reproduced null AST crash', 'Added null guard and regression test'],
          ide: 'antigravity',
        },
      },
    });
    // Call 3: Omitted workspace_path (standalone loose file -> writes directly to globalDir, no duplicate)
    sendJsonRpc(stdin, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'vibelog_log_interaction',
        arguments: {
          prompt: 'Clean up standalone PowerShell script',
          output: 'Added parameter validation to standalone script.',
          rating: 'worked',
          category: 'other',
          summary: 'Hardened standalone script parameters.',
          steps: ['Added ValidateNotNullOrEmpty attributes'],
          ide: 'antigravity',
        },
      },
    });

    await new Promise((resolve) => {
      const iv = setInterval(() => {
        if (responses.some((r) => r.id === 5)) {
          clearInterval(iv);
          resolve();
        }
      }, 25);
    });
    await server.whenIdle();
    await server.shutdown();

    const invalidRes = responses.find((r) => r.id === 2);
    assert.equal(invalidRes.result.isError, true);
    assert.ok(invalidRes.result.content[0].text.includes('Invalid workspace_path'));

    const resA = JSON.parse(responses.find((r) => r.id === 3).result.content[0].text);
    assert.equal(resA.workspace_name, 'project-alpha');
    assert.equal(resA.global_mirrored, true);
    assert.equal(resA.steps_count, 2);

    const resStandalone = JSON.parse(responses.find((r) => r.id === 5).result.content[0].text);
    assert.equal(resStandalone.workspace_name, 'standalone');
    assert.equal(resStandalone.global_mirrored, false);

    // Check Project A, Project B, and Global Store contents
    const entriesA = await readEntries(projA);
    const entriesB = await readEntries(projB);
    const entriesGlobal = await readEntries(globalDir);

    assert.equal(entriesA.length, 1);
    assert.equal(entriesA[0].steps.length, 2);
    assert.equal(entriesB.length, 1);
    assert.equal(entriesGlobal.length, 3);
    assert.deepEqual(
      entriesGlobal.map((e) => e.workspace_name),
      ['project-alpha', 'project-beta', 'standalone']
    );

    const notepadText = await fs.readFile(notepadPath, 'utf8');
    assert.ok(notepadText.includes('PROJECT: project-alpha'));
    assert.ok(notepadText.includes('PROJECT: project-beta'));
    assert.ok(notepadText.includes('PROJECT: standalone'));
    assert.ok(notepadText.includes('STEPS TAKEN:\r\n1. Added limiter middleware'));
  } finally {
    await removeTempDir(rootDir);
  }
});

test('Global store: syncWorkspaceToGlobalStore deduplicates, extensionHost mirrors & switches scopes, and standalone loose-doc mode works', async () => {
  const rootDir = await createTempWorkspace('vibelog-host-global-');
  const seededWs = path.join(rootDir, 'seeded-project');
  const emptyWs = path.join(rootDir, 'empty-project');
  const globalDir = path.join(rootDir, 'home', '.vibelog');
  await fs.mkdir(seededWs, { recursive: true });
  await fs.mkdir(emptyWs, { recursive: true });

  const redactor = createRedactor();
  const clock = createFixedClock('2026-12-03T21:00:00+05:30', 60_000);

  try {
    // 1. Seeded workspace -> syncWorkspaceToGlobalStore deduplicates strictly by entry_id
    await appendEntry(
      seededWs,
      {
        entry_id: 'seed-e-1',
        event_type: 'session_end',
        ide: 'antigravity',
        workspace_name: 'seeded-project',
        prompt: 'Initial existing entry',
        output: 'Saved before global store enabled',
        rating: 'worked',
        score: 80,
        category: 'setup',
        summary: 'Configured project telemetry.',
        steps: ['Initialized workspace telemetry'],
      },
      { redactor, clock }
    );
    await appendNoteUpdate(seededWs, 'seed-e-1', 'Existing note preserved on sync', { redactor, clock });

    const sync1 = await syncWorkspaceToGlobalStore(seededWs, globalDir);
    assert.equal(sync1.syncedCount, 1);
    assert.equal(sync1.totalGlobalEntries, 1);

    const sync2 = await syncWorkspaceToGlobalStore(seededWs, globalDir);
    assert.equal(sync2.syncedCount, 0);
    assert.equal((await readEntries(globalDir)).length, 1);
    assert.equal((await readEntries(globalDir))[0].notes.length, 1);

    // 2. Open empty folder -> extensionHost auto-falls back dashboard to All Projects with banner & scope switch works
    const mockVscode = createHostMockVscode(emptyWs, { isTrusted: true, globalStoreEnabled: true });
    const host = loadHostWithMock(mockVscode);
    const context = { workspaceState: createMemento(), globalState: createMemento(), subscriptions: [] };

    try {
      host.activate(context, { globalStoreDir: globalDir });
      await new Promise((r) => setTimeout(r, 80));

      await mockVscode.registeredCommands.get('vibelog.openDashboard')();
      assert.equal(mockVscode.createdPanels.length, 1);
      const htmlAutoGlobal = mockVscode.createdPanels[0].webview.html;
      assert.ok(htmlAutoGlobal.includes('No sessions logged in this folder yet — showing All Projects (1 entries)'));
      assert.ok(htmlAutoGlobal.includes('Initial existing entry'));

      // Switch to This Project (0 entries) via switchScope message
      await mockVscode.webviewListeners[0]({ type: 'switchScope', scope: 'project' });
      const htmlProject = mockVscode.createdPanels[0].webview.html;
      assert.equal(htmlProject.includes('scope-fallback-banner'), false);
      assert.ok(htmlProject.includes('No telemetry entries recorded yet.'));

      // Log a session in emptyWs via PromptBar -> mirrors automatically into globalDir too!
      const barBtn = mockVscode.registeredCommands.get('vibelog.openPromptBar');
      await barBtn();
      await mockVscode.inputBoxes[0]._submit('start Add live session in emptyWs');
      await mockVscode.inputBoxes[0]._submit('done it worked');
      await new Promise((r) => setTimeout(r, 120));

      assert.equal((await readEntries(emptyWs)).length, 1);
      assert.equal((await readEntries(globalDir)).length, 2);

      // Untrusted workspace must NOT mirror into globalDir
      mockVscode.setTrusted(false);
      await mockVscode.inputBoxes[0]._submit('start Untrusted blocked attempt');
      assert.equal((await readEntries(globalDir)).length, 2);

      // 3. Standalone loose file (no workspace folder open!) -> Dashboard, StatusBarHud, ActionRouter all work via Global Store
      mockVscode.setWorkspaceRoot(null);
      mockVscode.setTrusted(true);
      await mockVscode.registeredCommands.get('vibelog.openDashboard')();
      const loosePanel = mockVscode.createdPanels[mockVscode.createdPanels.length - 1];
      assert.ok(loosePanel.webview.html.includes('All Projects (2)'));
      assert.ok(loosePanel.webview.html.includes('Initial existing entry'));

      // Standalone StatusBarHud + ActionRouter check
      const hud = new StatusBarHud({
        sessionManager: { getActiveSessionSummary: () => null },
        telemetry,
        workspaceRootFn: () => null,
        globalStoreDirFn: () => globalDir,
        isTrustedFn: () => true,
        getConfigFn: () => DEFAULT_CONFIG,
        clock,
        vscodeApi: mockVscode,
      });
      const hudState = await hud.refresh();
      assert.equal(hudState.state, 'idle_history');
      assert.ok(hudState.text.includes('avg 80'));
      hud.dispose();

      const router = new ActionRouter({
        sessionManager: { getActiveSessionSummary: () => null },
        telemetry,
        analyzer,
        coach,
        config: configMod,
        exportMod,
        openDashboardFn: async () => {},
        workspaceRootFn: () => null,
        globalStoreDirFn: () => globalDir,
        isTrustedFn: () => true,
        clock,
      });
      const sumRes = await router.getSummary();
      assert.equal(sumRes.type, 'summary');
      assert.ok(sumRes.detail.includes('Sessions recorded: 2'));
      const statusRes = await router.getStatus();
      assert.equal(statusRes.type, 'status');
      assert.ok(statusRes.detail.includes('Global sessions across all projects: 2'));
      const coachRes = await router.runCoach('Top 3 recurring problems?');
      assert.equal(coachRes.type, 'coach');
    } finally {
      await host.deactivate();
    }
  } finally {
    await redactor.dispose();
    await removeTempDir(rootDir);
  }
});
