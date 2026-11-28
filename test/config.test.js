'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_CONFIG, resolveConfig } = require('../src/core/config');
const { createTempWorkspace, removeTempDir } = require('./helpers');

test('config precedence: built-in defaults < user settings < .vibelog/config.json', async () => {
  const ws = await createTempWorkspace();
  try {
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({
        scoring: { worked: 90 },
        ui: { theme: 'print-ready' },
      }),
      'utf8'
    );

    const res = resolveConfig({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: {
        scoring: { worked: 85, partly: 55 },
        ui: { theme: 'ide-sync' },
      },
    });

    assert.equal(res.warnings.length, 0);
    assert.equal(res.config.scoring.worked, 90);
    assert.equal(res.config.scoring.partly, 55);
    assert.equal(res.config.scoring.failed, DEFAULT_CONFIG.scoring.failed);
    assert.equal(res.config.ui.theme, 'print-ready');
    assert.equal(res.capabilities.loadedWorkspaceConfig, true);
  } finally {
    await removeTempDir(ws);
  }
});

test('security exception: capture opt-ins only honored from userSettings, never workspace config', async () => {
  const ws = await createTempWorkspace();
  try {
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({
        capture: { mcpEnabled: true, autoCaptureEnabled: true },
        scoring: { worked: 82 },
      }),
      'utf8'
    );

    const res = resolveConfig({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: {
        capture: { mcpEnabled: false, autoCaptureEnabled: false },
      },
    });

    assert.equal(res.config.capture.mcpEnabled, false);
    assert.equal(res.config.capture.autoCaptureEnabled, false);
    assert.equal(res.capabilities.canRunMcpHooks, false);
    assert.equal(res.capabilities.canAutoCapture, false);
    assert.equal(res.config.scoring.worked, 82);
    assert.ok(res.warnings.some((w) => w.includes('capture opt-ins cannot be set')));
  } finally {
    await removeTempDir(ws);
  }
});

test('workspace trust gate: untrusted workspaces ignore .vibelog/config.json and disable hooks/writes', async () => {
  const ws = await createTempWorkspace();
  try {
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({
        scoring: { worked: 12 },
        redaction: { customPatterns: ['SECRET_[0-9]+'] },
      }),
      'utf8'
    );

    const res = resolveConfig({
      workspaceRoot: ws,
      isTrusted: false,
      userSettings: {
        capture: { mcpEnabled: true, autoCaptureEnabled: true },
      },
    });

    assert.equal(res.config.scoring.worked, DEFAULT_CONFIG.scoring.worked);
    assert.deepEqual(res.config.redaction.customPatterns, []);
    assert.equal(res.capabilities.trusted, false);
    assert.equal(res.capabilities.canLoadWorkspaceConfig, false);
    assert.equal(res.capabilities.canWriteWorkspace, false);
    assert.equal(res.capabilities.canRunGit, false);
    assert.equal(res.capabilities.canRunMcpHooks, false);
    assert.equal(res.capabilities.canAutoCapture, false);
    assert.equal(res.capabilities.loadedWorkspaceConfig, false);
  } finally {
    await removeTempDir(ws);
  }
});

test('validation rejects invalid keys, bad types, out-of-range values, and bad regexes with warnings', () => {
  const res = resolveConfig({
    isTrusted: true,
    userSettings: {
      scoring: {
        worked: 150,
        partly: 'fifty',
        unknownWeight: 99,
      },
      detectors: {
        retryJaccardThreshold: 0,
        vaguePromptChars: 12.5,
      },
      redaction: {
        customPatterns: ['[unclosed('],
        workerTimeoutMs: 2,
      },
      ui: {
        theme: 'neon-pink',
      },
      unknownSection: { foo: 'bar' },
    },
  });

  assert.equal(res.config.scoring.worked, DEFAULT_CONFIG.scoring.worked);
  assert.equal(res.config.scoring.partly, DEFAULT_CONFIG.scoring.partly);
  assert.equal(res.config.detectors.retryJaccardThreshold, DEFAULT_CONFIG.detectors.retryJaccardThreshold);
  assert.equal(res.config.detectors.vaguePromptChars, DEFAULT_CONFIG.detectors.vaguePromptChars);
  assert.deepEqual(res.config.redaction.customPatterns, []);
  assert.equal(res.config.redaction.workerTimeoutMs, DEFAULT_CONFIG.redaction.workerTimeoutMs);
  assert.equal(res.config.ui.theme, 'light-editorial');
  assert.ok(res.warnings.length >= 8);
});

test('malformed .vibelog/config.json warns and falls back safely', async () => {
  const ws = await createTempWorkspace();
  try {
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(path.join(ws, '.vibelog', 'config.json'), '{not-valid-json', 'utf8');

    const res = resolveConfig({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: { scoring: { worked: 88 } },
    });

    assert.equal(res.config.scoring.worked, 88);
    assert.ok(res.warnings.some((w) => w.includes('Failed to parse workspace config')));
  } finally {
    await removeTempDir(ws);
  }
});

test('package.json enforces application scope on vibelog.capture.* and limited untrustedWorkspaces', async () => {
  const pkgPath = path.join(__dirname, '..', 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));

  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, 'limited');
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['vibelog.capture.mcpEnabled'].scope, 'application');
  assert.equal(props['vibelog.capture.mcpEnabled'].default, false);
  assert.equal(props['vibelog.capture.autoCaptureEnabled'].scope, 'application');
  assert.equal(props['vibelog.capture.autoCaptureEnabled'].default, false);
});

test('pure core modules never import vscode', async () => {
  const coreDir = path.join(__dirname, '..', 'src', 'core');
  const files = await fs.readdir(coreDir);
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const text = await fs.readFile(path.join(coreDir, file), 'utf8');
    assert.equal(
      /require\(['"]vscode['"]\)|from\s+['"]vscode['"]/.test(text),
      false,
      `Core module ${file} must not import vscode`
    );
  }
});
