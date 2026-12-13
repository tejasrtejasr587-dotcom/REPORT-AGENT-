'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { diffDiagnosticSnapshots } = require('../src/core/diagnostics');
const {
  analyzeInstalledPlugin,
  buildPluginIntelligenceReport,
} = require('../src/core/pluginAnalyzer');
const { createRedactor } = require('../src/core/redactor');
const { appendEntry, readEntries, replayTelemetryRecords } = require('../src/core/telemetry');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('pluginAnalyzer: classifies manifest roles and produces plain-English howItWorks and howItHelps offline', () => {
  const eslintProfile = analyzeInstalledPlugin({
    id: 'dbaeumer.vscode-eslint',
    displayName: 'ESLint',
    version: '3.0.10',
    publisher: 'dbaeumer',
    description: 'Integrates ESLint JavaScript into VS Code.',
    categories: ['Linters'],
    isActive: true,
    activationEvents: ['onLanguage:javascript', 'onLanguage:typescript', 'workspaceContains:.eslintrc.json'],
    contributesSummary: {
      commandsCount: 6,
      commandTitles: ['Fix all auto-fixable Problems'],
      languagesCount: 0,
      languageIds: [],
      problemMatchersCount: 2,
      configurationPropsCount: 18,
    },
  });

  assert.equal(eslintProfile.role, 'Linter / Quality');
  assert.ok(eslintProfile.howItWorks.includes('javascript'));
  assert.ok(eslintProfile.howItWorks.includes('6 command(s)'));
  assert.ok(eslintProfile.howItWorks.includes('2 problem matcher(s)'));
  assert.ok(eslintProfile.howItHelps.includes('Problems diagnostics'));

  const aiProfile = analyzeInstalledPlugin({
    id: 'example.ai-pair',
    displayName: 'Pair Pilot AI',
    version: '1.2.0',
    publisher: 'example',
    categories: ['Other'],
    isActive: true,
    activationEvents: ['onStartupFinished'],
    contributesSummary: {
      chatParticipantsCount: 1,
      mcpServerDefinitionProvidersCount: 1,
      commandsCount: 3,
    },
  });
  assert.equal(aiProfile.role, 'AI Assistant');
  assert.ok(aiProfile.howItWorks.includes('after editor startup'));
  assert.ok(aiProfile.howItWorks.includes('1 AI chat participant(s)'));
  assert.ok(aiProfile.howItWorks.includes('1 MCP provider(s)'));

  const fmtProfile = analyzeInstalledPlugin({
    id: 'esbenp.prettier-vscode',
    displayName: 'Prettier - Code formatter',
    categories: ['Formatters'],
    activationEvents: ['onLanguage:javascript'],
    contributesSummary: { configurationPropsCount: 25 },
  });
  assert.equal(fmtProfile.role, 'Formatter');
});

test('pluginAnalyzer: cross-references activation diffs, diagnostic.source fixes/adds, file types, and optional Open VSX cache', () => {
  const installedPlugins = [
    {
      id: 'dbaeumer.vscode-eslint',
      displayName: 'ESLint',
      version: '3.0.10',
      publisher: 'dbaeumer',
      categories: ['Linters'],
      isActive: true,
      activationEvents: ['onLanguage:javascript'],
      contributesSummary: { problemMatchersCount: 1, commandsCount: 4 },
    },
    {
      id: 'ms-python.pylint',
      displayName: 'Pylint',
      version: '2024.4.0',
      publisher: 'ms-python',
      categories: ['Linters'],
      isActive: false,
      activationEvents: ['onLanguage:python'],
      contributesSummary: { problemMatchersCount: 1 },
    },
    {
      id: 'eamodio.gitlens',
      displayName: 'GitLens',
      version: '15.0.0',
      publisher: 'eamodio',
      categories: ['SCM Providers'],
      isActive: true,
      activationEvents: ['onStartupFinished'],
      contributesSummary: { viewsCount: 5, commandsCount: 20 },
    },
  ];

  const entries = [
    {
      entry_id: 's1',
      score: 88,
      active_file: 'src/app.js',
      git: { files_touched: ['src/app.js', 'src/utils.ts'] },
      plugins: {
        active_at_start: ['eamodio.gitlens'],
        active_at_end: ['eamodio.gitlens', 'dbaeumer.vscode-eslint'],
        activated_in_session: ['dbaeumer.vscode-eslint', 'eamodio.gitlens'],
      },
      diagnostics: {
        errors_fixed: 3,
        errors_added: 1,
        diagnostic_sources_fixed: { eslint: 3 },
        diagnostic_sources_added: { eslint: 1 },
      },
    },
    {
      entry_id: 's2',
      score: 76,
      active_file: 'src/index.js',
      git: { files_touched: ['src/index.js'] },
      plugins: {
        active_at_start: ['eamodio.gitlens', 'dbaeumer.vscode-eslint'],
        active_at_end: ['eamodio.gitlens', 'dbaeumer.vscode-eslint'],
        activated_in_session: ['dbaeumer.vscode-eslint', 'eamodio.gitlens'],
      },
      diagnostics: {
        errors_fixed: 2,
        errors_added: 0,
        diagnostic_sources_fixed: { eslint: 2 },
        diagnostic_sources_added: {},
      },
    },
  ];

  // 100% offline run (empty cachedOnlineMeta)
  const offlineReport = buildPluginIntelligenceReport({
    installedPlugins,
    entries,
    cachedOnlineMeta: {},
  });

  assert.equal(offlineReport.summary.totalPlugins, 3);
  assert.equal(offlineReport.summary.activeInWorkspaceCount, 2);
  assert.equal(offlineReport.summary.diagnosticHelpersCount, 2);
  assert.equal(offlineReport.summary.topErrorFixingPlugin.id, 'dbaeumer.vscode-eslint');
  assert.equal(offlineReport.summary.topErrorFixingPlugin.errorsCaughtOrFixed, 5);
  assert.ok(offlineReport.transparencyNote.includes('diagnostic.source'));

  const eslintRow = offlineReport.plugins.find((p) => p.id === 'dbaeumer.vscode-eslint');
  assert.equal(eslintRow.sessionsActiveCount, 2);
  assert.equal(eslintRow.errorsCaughtOrFixed, 5);
  assert.equal(eslintRow.errorsFlagged, 1);
  assert.equal(eslintRow.avgScoreWhenActive, 82);
  assert.deepEqual(eslintRow.topFileTypes, ['.js', '.ts']);
  assert.equal(eslintRow.onlineMeta, null);
  assert.ok(eslintRow.impactVerdict.includes('5 error(s)'));

  // With optional cached Open VSX metadata
  const enrichedReport = buildPluginIntelligenceReport({
    installedPlugins,
    entries,
    cachedOnlineMeta: {
      'dbaeumer.vscode-eslint': {
        description: 'Integrates ESLint into VS Code. https://eslint.org',
        downloadCount: 35000000,
        averageRating: 4.7,
        verified: true,
        cachedAt: '2026-12-12T10:00:00+05:30',
      },
    },
  });
  const enrichedEslint = enrichedReport.plugins.find((p) => p.id === 'dbaeumer.vscode-eslint');
  assert.equal(enrichedEslint.onlineMeta.downloadCount, 35000000);
  assert.equal(enrichedEslint.onlineMeta.verified, true);
  assert.equal(enrichedEslint.onlineMeta.summary.includes('https://'), false);
});

test('diagnostics & telemetry preserve diagnostic.source attribution and plugin activation snapshots with schema_version=1', async () => {
  const diff = diffDiagnosticSnapshots(
    [
      { relativePath: 'src/a.js', code: 'no-unused-vars', severity: 0, message: 'Unused x', source: 'eslint' },
      { relativePath: 'src/b.ts', code: 'TS2322', severity: 0, message: 'Type mismatch', source: 'ts' },
    ],
    [
      { relativePath: 'src/c.py', code: 'E0602', severity: 0, message: 'Undefined var', source: 'Pylint' },
    ],
    null
  );

  assert.equal(diff.errors_fixed, 2);
  assert.equal(diff.errors_added, 1);
  assert.deepEqual(diff.diagnostic_sources_fixed, { eslint: 1, ts: 1 });
  assert.deepEqual(diff.diagnostic_sources_added, { pylint: 1 });

  const ws = await createTempWorkspace('vibelog-plugin-tel-');
  const redactor = createRedactor();
  const clock = createFixedClock('2026-12-12T10:00:00+05:30', 60_000);
  try {
    await appendEntry(
      ws,
      {
        entry_id: 'plug-1',
        event_type: 'session_start',
        prompt: 'Inspect plugin diagnostics cleanly',
        plugins: {
          active_at_start: ['eamodio.gitlens'],
          active_at_end: ['eamodio.gitlens'],
          activated_in_session: [],
        },
      },
      { redactor, clock }
    );
    await appendEntry(
      ws,
      {
        entry_id: 'plug-1',
        event_type: 'session_end',
        output: 'Fixed ESLint error',
        rating: 'worked',
        score: 82,
        diagnostics: diff,
        plugins: {
          active_at_start: ['eamodio.gitlens'],
          active_at_end: ['eamodio.gitlens', 'dbaeumer.vscode-eslint'],
          activated_in_session: ['dbaeumer.vscode-eslint', 'eamodio.gitlens'],
        },
      },
      { redactor, clock }
    );

    const replayed = await readEntries(ws);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].schema_version, 1);
    assert.deepEqual(replayed[0].diagnostics.diagnostic_sources_fixed, { eslint: 1, ts: 1 });
    assert.deepEqual(replayed[0].plugins.activated_in_session, [
      'dbaeumer.vscode-eslint',
      'eamodio.gitlens',
    ]);

    // Legacy entry without plugins/diagnostic_sources replays cleanly
    const legacy = replayTelemetryRecords([
      {
        schema_version: 1,
        entry_id: 'old-1',
        event_type: 'session_end',
        timestamp: '2026-12-01T10:00:00+05:30',
        prompt: 'Old entry',
      },
    ]);
    assert.deepEqual(legacy[0].plugins, {
      active_at_start: [],
      active_at_end: [],
      activated_in_session: [],
    });
    assert.deepEqual(legacy[0].diagnostics.diagnostic_sources_fixed, {});
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('pluginAnalyzer counts entries carrying plugins.active_plugins from host MCP enrichment', () => {
  const report = buildPluginIntelligenceReport({
    installedPlugins: [
      {
        id: 'saoudrizwan.claude-dev',
        displayName: 'Cline',
        version: '3.0.0',
        publisher: 'saoudrizwan',
        isActive: true,
        categories: ['AI'],
      },
    ],
    entries: [
      {
        entry_id: 'mcp-enr-1',
        rating: 'worked',
        score: 88,
        plugins: {
          active_at_start: [],
          active_at_end: [],
          activated_in_session: [],
          active_plugins: ['saoudrizwan.claude-dev'],
        },
      },
    ],
  });
  assert.equal(report.plugins.length, 1);
  assert.equal(report.plugins[0].sessionsActiveCount, 1);
  assert.equal(report.plugins[0].avgScoreWhenActive, 88);
});
