'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { resolveConfig } = require('../src/core/config');
const {
  NOTEPAD_SEPARATOR,
  appendToNotepadMirror,
  ensureNotepadFile,
  formatNotepadBlock,
  getNotepadLockPath,
  validateNotepadPath,
} = require('../src/core/notepadMirror');
const { createRedactor } = require('../src/core/redactor');
const { appendEntry, readEntries } = require('../src/core/telemetry');
const { createMcpServer, parseCliArgs } = require('../src/mcp/server');
const { ActionRouter } = require('../src/vscode/actionRouter');
const { createSessionManager } = require('../src/vscode/sessionManager');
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

function createHostMockVscode(wsRoot, options = {}) {
  const registeredCommands = new Map();
  const openedDocs = [];
  const shownDocs = [];
  const notifications = [];
  const outputLines = [];
  const configUpdates = [];
  const webviewListeners = [];
  let isTrusted = options.isTrusted !== undefined ? options.isTrusted : true;
  let globalNotepadPath = options.globalNotepadPath || '';
  let saveDialogResult = options.saveDialogResult || null;

  class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  return {
    registeredCommands,
    openedDocs,
    shownDocs,
    notifications,
    outputLines,
    configUpdates,
    webviewListeners,
    setTrusted(val) {
      isTrusted = Boolean(val);
    },
    setSaveDialogResult(val) {
      saveDialogResult = val;
    },
    setGlobalNotepadPath(val) {
      globalNotepadPath = val;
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
      workspaceFolders: [{ uri: { fsPath: wsRoot }, name: path.basename(wsRoot) }],
      getConfiguration: () => ({
        inspect: (key) => {
          if (key === 'notepad.filePath' && globalNotepadPath) {
            return { globalValue: globalNotepadPath };
          }
          if (key === 'capture.mcpEnabled' && options.mcpEnabled) {
            return { globalValue: true };
          }
          return undefined;
        },
        update: async (key, value, target) => {
          configUpdates.push({ key, value, target });
          if (key === 'notepad.filePath' && target === 1) {
            globalNotepadPath = value;
          }
        },
      }),
      openTextDocument: async (uriOrPath) => {
        openedDocs.push(uriOrPath);
        return { uri: uriOrPath };
      },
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
        return {
          text: '',
          tooltip: '',
          command: '',
          backgroundColor: undefined,
          show: () => {},
          hide: () => {},
          dispose: () => {},
        };
      },
      createInputBox() {
        return {
          title: '',
          placeholder: '',
          prompt: '',
          value: '',
          ignoreFocusOut: false,
          onDidAccept: () => ({ dispose: () => {} }),
          onDidHide: () => ({ dispose: () => {} }),
          show: () => {},
          hide: () => {},
          dispose: () => {},
        };
      },
      createWebviewPanel() {
        const panel = {
          webview: {
            cspSource: 'vscode-webview:',
            html: '',
            asWebviewUri: (u) => ({ toString: () => `vscode-webview://${u.fsPath}` }),
            onDidReceiveMessage(fn) {
              webviewListeners.push(fn);
              return { dispose: () => {} };
            },
          },
          reveal: () => {},
          onDidDispose: () => ({ dispose: () => {} }),
          dispose: () => {},
        };
        return panel;
      },
      showSaveDialog: async (dialogOpts) => {
        notifications.push({ level: 'saveDialog', dialogOpts });
        return saveDialogResult;
      },
      showTextDocument: async (doc, opts) => {
        shownDocs.push({ doc, opts });
        return doc;
      },
      showInformationMessage: async (msg, ...rest) => {
        notifications.push({ level: 'info', msg, rest });
        if (msg.includes('Welcome to VibeLog')) return 'Skip Setup';
        return undefined;
      },
      showWarningMessage: async (msg, ...rest) => {
        notifications.push({ level: 'warn', msg, rest });
        return undefined;
      },
      showErrorMessage: async (msg, ...rest) => {
        notifications.push({ level: 'error', msg, rest });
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
      // ignore uncached modules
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

function sendJsonRpc(stream, obj) {
  stream.write(`${JSON.stringify(obj)}\n`);
}

function createLineCollector(stream) {
  const messages = [];
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  return messages;
}

test('notepadMirror: core module contains zero vscode imports', async () => {
  const corePath = path.join(__dirname, '..', 'src', 'core', 'notepadMirror.js');
  const src = await fs.readFile(corePath, 'utf8');
  assert.equal(/require\s*\(\s*['"]vscode['"]\s*\)/.test(src), false);
});

test('notepadMirror: formatNotepadBlock uses plain-English CRLF layout without JSON or jargon', () => {
  const clock = createFixedClock('2026-11-30T10:15:00+05:30');
  const block = formatNotepadBlock(
    {
      eventType: 'session_end',
      entry: {
        entry_id: 'e-fmt-1',
        workspace_name: 'vibelog-sandbox',
        git: { branch: 'main' },
        rating: 'worked',
        score: 86,
        diagnostics: { errors_fixed: 2, errors_added: 0 },
        prompt: 'Add clean Notepad export\nwith multiple lines',
        output: 'Completed mirror formatter\nwithout touching JSONL',
      },
    },
    clock
  );

  // Every newline must be CRLF (\r\n), never bare LF
  assert.equal(block.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(block.includes('[ENTRY'), false);
  assert.equal(block.includes('[UPDATE'), false);
  assert.equal(block.includes('"entry_id"'), false);

  assert.ok(block.includes(NOTEPAD_SEPARATOR));
  assert.ok(block.includes('DATE:    2026-11-30 10:15 AM\r\n'));
  assert.ok(block.includes('PROJECT: vibelog-sandbox (branch: main)\r\n'));
  assert.ok(block.includes('RESULT:  Worked | Score: 86/100\r\n'));
  assert.ok(block.includes('ERRORS:  2 fixed, 0 added\r\n'));
  assert.ok(block.includes('PROMPT:\r\nAdd clean Notepad export\r\nwith multiple lines\r\n'));
  assert.ok(
    block.includes('NOTES / OUTPUT:\r\nCompleted mirror formatter\r\nwithout touching JSONL\r\n')
  );
});

test('notepadMirror: ensures parent dirs, writes initial header, and preserves clean breaks after manual edits', async () => {
  const dir = await createTempWorkspace('vibelog-np-init-');
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-30T09:05:00+05:30');

  try {
    const targetFile = path.join(dir, 'nested', 'DesktopLike', 'VibeLog-Notepad.txt');
    const init = await ensureNotepadFile(targetFile, { clock });
    const initial = await fs.readFile(init.filePath, 'utf8');
    assert.ok(initial.startsWith('VIBELOG PLAIN-TEXT SESSION LOG\r\n'));
    assert.equal(initial.replace(/\r\n/g, '').includes('\n'), false);

    // Simulate manual edit in Windows Notepad without trailing newline
    await fs.writeFile(targetFile, 'Manual note line without newline', 'utf8');

    const lockPath = getNotepadLockPath(targetFile);
    await appendToNotepadMirror({
      filePath: targetFile,
      eventType: 'note',
      noteText: 'Checked auth guard',
      entry: {
        workspace_name: 'demo-app',
        prompt: 'Verify auth handler',
      },
      redactor,
      clock,
    });

    const content = await fs.readFile(targetFile, 'utf8');
    assert.ok(content.startsWith(`Manual note line without newline\r\n${NOTEPAD_SEPARATOR}\r\n`));
    assert.ok(content.includes('RESULT:  Note Added\r\n'));
    assert.ok(content.includes('NOTES / OUTPUT:\r\nChecked auth guard\r\n'));

    // Target directory must remain completely clean (no .lock dotfiles beside target .txt)
    const entriesInTargetDir = await fs.readdir(path.dirname(targetFile));
    assert.deepEqual(entriesInTargetDir, ['VibeLog-Notepad.txt']);
    assert.equal(path.dirname(lockPath), os.tmpdir());
  } finally {
    await redactor.dispose();
    await removeTempDir(dir);
  }
});

test('notepadMirror: getNotepadLockPath maps normalized path cleanly into os.tmpdir()', () => {
  const p1 = getNotepadLockPath('C:\\Users\\tejas\\Desktop\\VibeLog-Notepad.txt');
  const p2 = getNotepadLockPath('c:/Users/tejas/Desktop/../Desktop/vibelog-notepad.txt');
  assert.equal(path.dirname(p1), os.tmpdir());
  assert.match(path.basename(p1), /^vibelog-notepad-[a-f0-9]{16}\.lock$/);
  if (process.platform === 'win32') {
    assert.equal(p1, p2);
  }
});

test('notepadMirror: fail-closed redaction strips secrets and aborts on worker timeout without creating file', async () => {
  const dir = await createTempWorkspace('vibelog-np-redact-');
  const redactor = createRedactor();
  const badRedactor = createRedactor({
    customPatterns: ['(a+)+$'],
    workerTimeoutMs: 80,
  });
  const clock = createFixedClock('2026-11-30T11:30:00+05:30');

  try {
    const safeFile = path.join(dir, 'Safe-Log.txt');
    const openaiFake = 'sk-' + 'abcdefghijklmnopqrstuvwxyz123456';
    const ghFake = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';

    await appendToNotepadMirror({
      filePath: safeFile,
      eventType: 'session_end',
      entry: {
        workspace_name: 'secure-app',
        prompt: `Connect with token ${openaiFake}`,
        output: `Exported backup key ${ghFake}`,
        rating: 'worked',
        score: 80,
        notes: [{ text: `Extra note ${openaiFake}` }],
      },
      noteText: `Direct note ${ghFake}`,
      redactor,
      clock,
    });

    const written = await fs.readFile(safeFile, 'utf8');
    assert.equal(written.includes(openaiFake), false);
    assert.equal(written.includes(ghFake), false);
    assert.ok(written.includes('[REDACTED:'));

    const timeoutFile = path.join(dir, 'Should-Not-Exist.txt');
    const redosInput = `${'a'.repeat(35)}!`;
    await assert.rejects(
      () =>
        appendToNotepadMirror({
          filePath: timeoutFile,
          eventType: 'session_end',
          entry: {
            workspace_name: 'secure-app',
            prompt: redosInput,
            output: 'ok',
          },
          redactor: badRedactor,
          clock,
        }),
      (err) => err && err.code === 'VIBELOG_REDACTION_FAILED'
    );

    await assert.rejects(() => fs.stat(timeoutFile), { code: 'ENOENT' });
  } finally {
    await redactor.dispose();
    await badRedactor.dispose();
    await removeTempDir(dir);
  }
});

test('notepadMirror: application-scope enforcement and strict .txt path validation', async () => {
  const dir = await createTempWorkspace('vibelog-np-cfg-');
  try {
    // package.json manifest check
    const pkgRaw = await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const prop = pkg.contributes.configuration.properties['vibelog.notepad.filePath'];
    assert.equal(prop.type, 'string');
    assert.equal(prop.default, '');
    assert.equal(prop.scope, 'application');

    // Reject notepad config sneaking into .vibelog/config.json even when trusted
    await fs.mkdir(path.join(dir, '.vibelog'), { recursive: true });
    const attemptedWorkspaceTarget = path.join(dir, 'workspace-hijack.txt');
    await fs.writeFile(
      path.join(dir, '.vibelog', 'config.json'),
      JSON.stringify({ notepad: { filePath: attemptedWorkspaceTarget } }),
      'utf8'
    );

    const resolvedFromWorkspace = resolveConfig({
      workspaceRoot: dir,
      isTrusted: true,
      userSettings: {},
    });
    assert.equal(resolvedFromWorkspace.config.notepad.filePath, '');
    assert.ok(
      resolvedFromWorkspace.warnings.some((w) => w.includes('notepad') && w.includes('.vibelog/config.json'))
    );

    // Reject relative and non-.txt paths in userSettings
    const badRel = resolveConfig({
      workspaceRoot: dir,
      isTrusted: true,
      userSettings: { notepad: { filePath: 'relative/log.txt' } },
    });
    assert.equal(badRel.config.notepad.filePath, '');
    assert.ok(badRel.warnings.some((w) => w.includes('notepad.filePath')));

    const badExt = resolveConfig({
      workspaceRoot: dir,
      isTrusted: true,
      userSettings: { notepad: { filePath: path.join(dir, 'not-text.md') } },
    });
    assert.equal(badExt.config.notepad.filePath, '');
    assert.ok(badExt.warnings.some((w) => w.includes('notepad.filePath')));

    // validateNotepadPath edge checks
    assert.equal(validateNotepadPath('').enabled, false);
    assert.equal(validateNotepadPath('   ').valid, true);
    assert.equal(validateNotepadPath('relative.txt').valid, false);
    assert.equal(validateNotepadPath(path.join(dir, 'script.exe')).valid, false);
    assert.equal(validateNotepadPath(`${dir}${path.sep}`).valid, false);
    assert.equal(validateNotepadPath('/root-without-drive.txt').valid, process.platform !== 'win32');

    // Valid absolute .txt path passes in userSettings cleanly when workspace config has no invalid block
    await fs.rm(path.join(dir, '.vibelog', 'config.json'), { force: true });
    const validTarget = path.join(dir, 'Valid-Notes.TXT');
    const goodResolved = resolveConfig({
      workspaceRoot: dir,
      isTrusted: true,
      userSettings: { notepad: { filePath: validTarget } },
    });
    assert.equal(goodResolved.config.notepad.filePath, path.normalize(validTarget));
    assert.equal(goodResolved.warnings.length, 0);
  } finally {
    await removeTempDir(dir);
  }
});

test('notepadMirror: serializes 12 concurrent appends cleanly without interleaving', async () => {
  const dir = await createTempWorkspace('vibelog-np-conc-');
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-30T14:00:00+05:30', 1000);

  try {
    const sharedFile = path.join(dir, 'Shared-Concurrent.txt');
    const jobs = Array.from({ length: 12 }, (_, idx) =>
      appendToNotepadMirror({
        filePath: sharedFile,
        eventType: 'session_end',
        entry: {
          workspace_name: `proj-${idx % 3}`,
          git: { branch: 'main' },
          prompt: `Concurrent task #${idx}`,
          output: `Finished task #${idx}`,
          rating: 'worked',
          score: 80 + (idx % 5),
        },
        redactor,
        clock,
      })
    );

    const results = await Promise.all(jobs);
    assert.equal(results.every((r) => r.written === true), true);

    const finalText = await fs.readFile(sharedFile, 'utf8');
    assert.equal(finalText.replace(/\r\n/g, '').includes('\n'), false);

    const sepCount = finalText.split(`${NOTEPAD_SEPARATOR}\r\n`).length - 1;
    assert.equal(sepCount, 24);

    for (let idx = 0; idx < 12; idx += 1) {
      assert.ok(finalText.includes(`Concurrent task #${idx}\r\n`));
      assert.ok(finalText.includes(`Finished task #${idx}\r\n`));
    }
  } finally {
    await redactor.dispose();
    await removeTempDir(dir);
  }
});

test('notepadMirror: host commands chooseNotepadFile, openNotepadFile (win32 non-blocking + posix fallback), trust gate, and full event coverage', async () => {
  const wsRoot = await createTempWorkspace('vibelog-np-host-');
  const notepadDir = await createTempWorkspace('vibelog-np-target-');
  const targetTxt = path.join(notepadDir, 'My-VibeLog.txt');
  const spawnCalls = [];
  let unrefCalled = 0;

  const mockVscode = createHostMockVscode(wsRoot, { isTrusted: true });
  const host = loadHostWithMock(mockVscode);
  const subscriptions = [];
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions,
  };

  try {
    host.activate(context, {
      platform: 'win32',
      globalStoreDir: path.join(wsRoot, '.global-test-store'),
      spawnFn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return {
          unref: () => {
            unrefCalled += 1;
          },
          on: () => {},
        };
      },
    });

    assert.ok(mockVscode.registeredCommands.has('vibelog.chooseNotepadFile'));
    assert.ok(mockVscode.registeredCommands.has('vibelog.openNotepadFile'));

    // 1. Choose Notepad File writes to User Settings (ConfigurationTarget.Global = 1)
    mockVscode.setSaveDialogResult({ fsPath: targetTxt });
    await mockVscode.registeredCommands.get('vibelog.chooseNotepadFile')();
    assert.deepEqual(mockVscode.configUpdates, [
      { key: 'notepad.filePath', value: path.normalize(targetTxt), target: 1 },
    ]);
    const initializedText = await fs.readFile(targetTxt, 'utf8');
    assert.ok(initializedText.includes('VIBELOG PLAIN-TEXT SESSION LOG\r\n'));

    // 2. Open in Notepad spawns notepad.exe detached & unref()'d non-blocking
    await mockVscode.registeredCommands.get('vibelog.openNotepadFile')();
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].cmd, 'notepad.exe');
    assert.deepEqual(spawnCalls[0].args, [path.normalize(targetTxt)]);
    assert.deepEqual(spawnCalls[0].opts, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    assert.equal(unrefCalled, 1);

    // 3. Open Dashboard Webview listener and verify untrusted workspace skips mirror writes
    const promptBarCmd = mockVscode.registeredCommands.get('vibelog.openPromptBar');
    assert.ok(promptBarCmd);
    await mockVscode.registeredCommands.get('vibelog.openDashboard')();
    assert.equal(mockVscode.webviewListeners.length, 1);

    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    ).toString('base64');

    const beforeUntrustedText = await fs.readFile(targetTxt, 'utf8');
    mockVscode.setTrusted(false);
    await mockVscode.webviewListeners[0]({
      type: 'confirmAttachment',
      entryId: 'host-e2e-1',
      pngBase64: `data:image/png;base64,${tinyPng}`,
    });
    const afterUntrustedText = await fs.readFile(targetTxt, 'utf8');
    assert.equal(afterUntrustedText, beforeUntrustedText);
    mockVscode.setTrusted(true);

    // First create an entry cleanly via telemetry so clipboard attachment & rating can target its entry_id
    const redactor = createRedactor();
    try {
      const seedEntry = await appendEntry(
        wsRoot,
        {
          entry_id: 'host-e2e-1',
          event_type: 'session_end',
          prompt: 'Build Notepad mirror feature',
          output: 'Implemented end-to-end mirror pipeline',
          rating: 'worked',
          score: 80,
        },
        { redactor }
      );
      assert.equal(seedEntry.entry_id, 'host-e2e-1');

      await mockVscode.webviewListeners[0]({
        type: 'confirmAttachment',
        entryId: 'host-e2e-1',
        pngBase64: `data:image/png;base64,${tinyPng}`,
      });
    } finally {
      await redactor.dispose();
    }

    const afterAttachmentText = await fs.readFile(targetTxt, 'utf8');
    assert.ok(afterAttachmentText.includes('Screenshot Attached'));
    assert.ok(afterAttachmentText.includes('Build Notepad mirror feature'));
  } finally {
    await host.deactivate();
    await removeTempDir(wsRoot);
    await removeTempDir(notepadDir);
  }
});

test('notepadMirror: non-Windows openNotepadFile falls back to opening in IDE editor', async () => {
  const wsRoot = await createTempWorkspace('vibelog-np-posix-ws-');
  const notepadDir = await createTempWorkspace('vibelog-np-posix-target-');
  const targetTxt = path.join(notepadDir, 'Posix-Mirror.txt');
  const mockVscode = createHostMockVscode(wsRoot, {
    isTrusted: true,
    globalNotepadPath: targetTxt,
  });
  const host = loadHostWithMock(mockVscode);
  const context = {
    workspaceState: createMemento(),
    globalState: createMemento(),
    subscriptions: [],
  };

  try {
    let spawnCalled = false;
    host.activate(context, {
      platform: 'linux',
      globalStoreDir: path.join(wsRoot, '.global-test-store'),
      spawnFn: () => {
        spawnCalled = true;
        return { unref: () => {}, on: () => {} };
      },
    });

    await mockVscode.registeredCommands.get('vibelog.openNotepadFile')();
    assert.equal(spawnCalled, false);
    assert.equal(mockVscode.openedDocs.length, 1);
    assert.equal(mockVscode.shownDocs.length, 1);
    const content = await fs.readFile(targetTxt, 'utf8');
    assert.ok(content.includes('VIBELOG PLAIN-TEXT SESSION LOG\r\n'));
  } finally {
    await host.deactivate();
    await removeTempDir(wsRoot);
    await removeTempDir(notepadDir);
  }
});

test('notepadMirror: sessionManager endSession, appendNote, updateRating, actionRouter fallback, and MCP server full coverage + trust gating', async () => {
  const wsRoot = await createTempWorkspace('vibelog-np-full-ws-');
  const notepadDir = await createTempWorkspace('vibelog-np-full-txt-');
  const targetTxt = path.join(notepadDir, 'Full-Coverage.txt');
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-30T15:00:00+05:30', 60_000);

  let trusted = true;
  let configuredPath = targetTxt;

  const mirrorHandler = async (payload) => {
    if (!trusted || !configuredPath) return;
    await appendToNotepadMirror({
      ...payload,
      filePath: configuredPath,
      redactor,
      clock,
    });
  };

  const sm = createSessionManager({
    workspaceState: createMemento(),
    redactor,
    clock,
    captureGitStart: async () => ({
      branch: 'feature/notepad',
      head_before: 'abc123',
      dirty_before: false,
      files_touched: [],
      diff_stat: { files_changed: 0, insertions: 0, deletions: 0 },
    }),
    captureGitEnd: async () => ({
      branch: 'feature/notepad',
      head_before: 'abc123',
      head_after: 'def456',
      dirty_before: false,
      files_touched: ['src/app.js'],
      diff_stat: { files_changed: 1, insertions: 10, deletions: 2 },
    }),
    collectDiagnosticsSnapshot: () => [],
    detectIde: () => 'antigravity',
    getWorkspaceRoot: () => wsRoot,
    getWorkspaceName: () => 'full-cov-project',
    getIsTrusted: () => trusted,
    getConfig: () => resolveConfig({ workspaceRoot: wsRoot, isTrusted: trusted }).config,
    onMirrorEvent: mirrorHandler,
  });

  try {
    // 1. startWithPrompt + appendNote + endWithOutcome
    const started = await sm.startWithPrompt('Implement password reset flow safely');
    await sm.appendNote('Added unit test for token expiry');
    await sm.endWithOutcome('worked', 'All 12 tests passed');

    // 2. updateRating
    await sm.updateRating(started.entry_id, { rating: 'partly' });

    // 3. ActionRouter fallback note branch (when sessionManager lacks appendNote)
    const router = new ActionRouter({
      sessionManager: {
        getActiveSessionSummary: () => ({
          entry_id: started.entry_id,
          prompt: 'Implement password reset flow safely',
        }),
      },
      telemetry: require('../src/core/telemetry'),
      config: require('../src/core/config'),
      workspaceRootFn: () => wsRoot,
      isTrustedFn: () => trusted,
      clock,
      redactor,
      onMirrorEvent: mirrorHandler,
    });
    const routerNote = await router.addNote('Fallback note saved via router');
    assert.equal(routerNote.type, 'note_added');

    // 4. Untrusted workspace skips Notepad mirror writes cleanly
    trusted = false;
    await mirrorHandler({
      entry: { workspace_name: 'full-cov-project', prompt: 'Should never mirror while untrusted' },
      eventType: 'session_end',
    });

    // 5. MCP server log interaction mirrors cleanly to plain-English .txt AND leaves .vibelog/telemetry.jsonl valid
    trusted = true;
    const cliParsed = parseCliArgs([
      '--workspace',
      wsRoot,
      '--mcp-enabled',
      '--trusted',
      '--notepad-file',
      targetTxt,
    ]);
    assert.equal(cliParsed.userSettings.notepad.filePath, targetTxt);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const mcpResponses = createLineCollector(stdout);

    const mcp = createMcpServer({
      workspaceRoot: wsRoot,
      isTrusted: true,
      userSettings: cliParsed.userSettings,
      stdin,
      stdout,
      stderr,
      redactor,
      clock,
    });
    mcp.start();

    sendJsonRpc(stdin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    sendJsonRpc(stdin, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'vibelog_log_interaction',
        arguments: {
          prompt: 'Summarize MCP audit findings',
          output: 'Reported 0 blockers across modules',
          rating: 'worked',
          ide: 'antigravity',
        },
      },
    });
    await mcp.whenIdle();
    await mcp.shutdown();

    const mcpToolReply = mcpResponses.find((m) => m.id === 2);
    assert.ok(mcpToolReply && !mcpToolReply.result.isError);

    // Check Notepad text contains all mirrored events & skipped untrusted one
    const notepadContent = await fs.readFile(targetTxt, 'utf8');
    assert.ok(notepadContent.includes('Added unit test for token expiry'));
    assert.ok(notepadContent.includes('RESULT:  Worked | Score: 80/100'));
    assert.ok(notepadContent.includes('All 12 tests passed'));
    assert.ok(notepadContent.includes('RESULT:  Partly Worked | Score: 50/100 (rating updated)'));
    assert.ok(notepadContent.includes('Fallback note saved via router'));
    assert.ok(notepadContent.includes('Summarize MCP audit findings'));
    assert.equal(notepadContent.includes('Should never mirror while untrusted'), false);

    // Verify .vibelog/telemetry.jsonl remains valid for core replay/analytics
    const replayed = await readEntries(wsRoot);
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0].rating, 'partly');
    assert.equal(replayed[0].notes.length, 2);
    assert.equal(replayed[1].capture_source, 'mcp');
  } finally {
    sm.dispose();
    await redactor.dispose();
    await removeTempDir(wsRoot);
    await removeTempDir(notepadDir);
  }
});
