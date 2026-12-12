'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  formatProjectXRayMarkdown,
  parseGitHistoryStats,
  scanCompletedProject,
} = require('../src/core/projectScanner');
const { buildPluginIntelligenceReport } = require('../src/core/pluginAnalyzer');

test('scanCompletedProject inspects completed project cleanly with 0 sessions and skips .env secrets', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-xray-'));
  try {
    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.mkdir(path.join(ws, 'node_modules', 'dep'), { recursive: true });

    await fs.writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'sample-completed-app',
        version: '1.2.3',
        main: 'src/index.js',
        scripts: { test: 'node --test' },
        dependencies: { express: '^4.18.0' },
      }),
      'utf8'
    );
    await fs.writeFile(path.join(ws, 'src', 'index.js'), 'const helper = require("./helper");\nmodule.exports = { helper };\n', 'utf8');
    await fs.writeFile(path.join(ws, 'src', 'helper.js'), 'function greet(name) { return "hi " + name; }\nmodule.exports = { greet };\n', 'utf8');
    await fs.writeFile(path.join(ws, 'app.py'), 'def run():\n    return True\n', 'utf8');
    await fs.writeFile(path.join(ws, '.env'), 'SECRET_TOKEN=sk-proj-supersecretvalue1234567890\n', 'utf8');
    await fs.writeFile(path.join(ws, 'node_modules', 'dep', 'index.js'), 'ignored()', 'utf8');

    const gitLogText = [
      'COMMIT\tabcdef123456\t2026-12-01T10:00:00+00:00\tfeat: build completed app Bearer sk-live-secret1234567890',
      '20\t3\tsrc/index.js',
      '5\t0\tsrc/helper.js',
      '-\t-\tassets/logo.png',
      'COMMIT\t123456abcdef\t2026-12-02T12:00:00+00:00\tfix: helper edge case',
      '8\t2\tsrc/helper.js',
    ].join('\n');

    const pluginReport = buildPluginIntelligenceReport({
      installedPlugins: [
        {
          id: 'dbaeumer.vscode-eslint',
          displayName: 'ESLint',
          publisher: 'Microsoft',
          version: '3.0.0',
          isActive: true,
          activationEvents: ['onLanguage:javascript'],
          contributesSummary: { commandsCount: 2, languages: ['javascript'], linters: ['eslint'] },
        },
      ],
      entries: [],
    });

    const xray = await scanCompletedProject({
      workspaceRoot: ws,
      gitLogText,
      currentDiagnostics: [
        { file: path.join(ws, 'src', 'helper.js'), severity: 0, code: 'no-unused', source: 'eslint', message: 'Unused var' },
      ],
      entries: [],
      pluginReport,
    });

    assert.equal(xray.projectName, 'sample-completed-app');
    assert.equal(xray.sessionCount, 0);
    assert.ok(xray.techStack.includes('Node.js'));
    assert.ok(xray.techStack.includes('Python'));
    assert.ok(xray.entrypoints.includes('src/index.js'));
    assert.equal(xray.scannedFiles.some((f) => f.path.includes('node_modules')), false);

    const envFile = xray.scannedFiles.find((f) => f.path === '.env');
    assert.ok(envFile);
    assert.equal(envFile.text, null);

    assert.equal(xray.gitHistory.available, true);
    assert.equal(xray.gitHistory.totalCommitsScanned, 2);
    assert.equal(xray.gitHistory.activeDays, 2);
    assert.equal(xray.gitHistory.hotspots[0].path, 'src/helper.js');
    assert.equal(xray.gitHistory.hotspots[0].touches, 2);
    assert.equal(xray.gitHistory.recentCommits[0].message.includes('sk-live-secret'), false);

    assert.equal(xray.diagnosticsSummary.totalErrors, 1);
    assert.equal(xray.diagnosticsSummary.topProblemFiles[0].path, 'src/helper.js');
    assert.equal(xray.pluginIntelligenceSummary.diagnosticHelpersCount, 1);

    const md = formatProjectXRayMarkdown(xray);
    assert.ok(md.includes('sample-completed-app'));
    assert.ok(md.includes('src/helper.js'));
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('parseGitHistoryStats degrades cleanly on non-git workspaces and scanCompletedProject enforces file caps', async () => {
  const emptyStats = parseGitHistoryStats('');
  assert.equal(emptyStats.available, false);
  assert.equal(emptyStats.totalCommitsScanned, 0);
  assert.deepEqual(emptyStats.hotspots, []);

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-cap-'));
  try {
    await fs.writeFile(path.join(ws, 'a.js'), 'const a = 1;', 'utf8');
    await fs.writeFile(path.join(ws, 'b.js'), 'const b = "' + 'x'.repeat(200) + '";', 'utf8');
    await fs.writeFile(path.join(ws, 'c.js'), 'const c = 3;', 'utf8');

    const cappedCount = await scanCompletedProject({
      workspaceRoot: ws,
      maxFiles: 2,
      maxFileBytes: 50,
    });
    assert.equal(cappedCount.totalFiles, 2);
    assert.equal(cappedCount.truncated, true);
    const big = cappedCount.scannedFiles.find((f) => f.path === 'b.js');
    assert.ok(big);
    assert.equal(big.text, null);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});
