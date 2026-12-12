'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeEntries } = require('../src/core/analyzer');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { buildKnowledgeGraph } = require('../src/core/graphBuilder');
const { answerOfflineChat } = require('../src/core/offlineChat');
const { buildPluginIntelligenceReport } = require('../src/core/pluginAnalyzer');
const { buildSearchIndex, searchAll } = require('../src/core/searchEngine');

function createFixture({ withEntries = true } = {}) {
  const scannedFiles = [
    {
      path: 'src/coreEngine.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 1500,
      text: 'function computeTelemetryScore(input) { return 88; }\nmodule.exports = { computeTelemetryScore };\n',
    },
    {
      path: 'src/apiHandler.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 600,
      text: 'const { computeTelemetryScore } = require("./coreEngine");\nfunction handleRequest() { return computeTelemetryScore(); }\n',
    },
    {
      path: 'src/uiPanel.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 500,
      text: 'const { handleRequest } = require("./apiHandler");\nhandleRequest();\n',
    },
  ];

  const projectXray = {
    projectName: 'vibelog-demo-workspace',
    projectType: 'node-package',
    totalFiles: 3,
    techStack: ['Node.js', 'CommonJS', 'JavaScript'],
    scannedFiles,
    gitHistory: {
      available: true,
      totalCommitsScanned: 4,
      hotspots: [{ path: 'src/coreEngine.js', touches: 4, additions: 40, deletions: 5 }],
      recentCommits: [{ hash: 'deadbeef', date: '2026-12-01', message: 'feat: coreEngine scoring', filesChanged: 1 }],
    },
    diagnosticsSummary: {
      totalErrors: 1,
      totalWarnings: 0,
      topProblemFiles: [{ path: 'src/coreEngine.js', errors: 1, warnings: 0 }],
      items: [{ file: 'src/coreEngine.js', severity: 'error', source: 'eslint', code: 'no-undef' }],
    },
  };

  const entries = withEntries
    ? [
        {
          entry_id: 'e-1',
          timestamp: '2026-11-20T10:00:00+05:30',
          ide: 'vscode',
          rating: 'worked',
          score: 85,
          active_file: 'src/coreEngine.js',
          summary: 'Refactored telemetry scoring helper safely',
          git: { files_touched: ['src/coreEngine.js'] },
          diagnostics: { errors_fixed: 2, errors_added: 0, diagnostic_sources_fixed: { eslint: 2 } },
        },
        {
          entry_id: 'e-2',
          timestamp: '2026-12-02T14:00:00+05:30',
          ide: 'vscode',
          rating: 'failed',
          score: 20,
          active_file: 'src/coreEngine.js',
          summary: 'Broken retry caused score drop Bearer sk-live-secret1234567890',
          flags: { retry: true, vague: false },
          git: { files_touched: ['src/coreEngine.js'] },
          diagnostics: { errors_fixed: 0, errors_added: 3, error_codes_added: ['TS2322'] },
        },
      ]
    : [];

  const pluginReport = buildPluginIntelligenceReport({
    installedPlugins: [
      {
        id: 'dbaeumer.vscode-eslint',
        displayName: 'ESLint',
        publisher: 'Microsoft',
        version: '3.0.0',
        isActive: true,
        activationEvents: ['onLanguage:javascript'],
        contributesSummary: { languages: ['javascript'], linters: ['eslint'] },
      },
    ],
    entries,
  });

  const graph = buildKnowledgeGraph({
    projectXray,
    entries,
    pluginReport,
    lessonsText: '## Lessons\nAlways verify `src/coreEngine.js` before saving.\n',
  });

  const searchIndex = buildSearchIndex({
    projectXray,
    graph,
    entries,
    pluginReport,
    lessonsText: '## Lessons\nAlways verify `src/coreEngine.js` before saving.\n',
  });

  const analysis = analyzeEntries(entries);
  return { projectXray, graph, searchIndex, analysis, pluginReport };
}

test('searchAll ranks BM25 + camelCase + prefix matches deterministically offline', () => {
  const { searchIndex } = createFixture({ withEntries: true });

  const symRes = searchAll(searchIndex, 'computeTelemetryScore');
  assert.ok(symRes.results.length >= 1);
  assert.ok(symRes.results.some((r) => r.type === 'symbol' && r.title === 'computeTelemetryScore'));
  // Secret in entry e-2 must be redacted inside search index snippets
  const secretHit = searchAll(searchIndex, 'score drop');
  assert.ok(secretHit.results.length >= 1);
  assert.equal(secretHit.results[0].snippet.includes('sk-live-secret'), false);

  const pluginOnly = searchAll(searchIndex, 'ESLint', { types: ['plugin'] });
  assert.equal(pluginOnly.results.length, 1);
  assert.equal(pluginOnly.results[0].type, 'plugin');
});

test('answerOfflineChat answers completed-project overview, paths, blast radius, plugins, and Coach queries with zero network calls', () => {
  // 1. 0-session completed-project flow
  const zeroFixture = createFixture({ withEntries: false });
  const overview = answerOfflineChat({ question: 'Explain this completed project', ...zeroFixture });
  assert.equal(overview.mode, 'offline');
  assert.ok(overview.replyMarkdown.includes('vibelog-demo-workspace'));
  assert.ok(overview.replyMarkdown.includes('src/coreEngine.js'));
  assert.ok(overview.relatedNodeIds.includes('file:src/coreEngine.js'));

  const pivotCoach = answerOfflineChat({ question: 'Why did my score drop?', ...zeroFixture });
  assert.equal(pivotCoach.intent, 'xray_diagnostics_fallback');
  assert.ok(pivotCoach.replyMarkdown.includes('src/coreEngine.js'));

  // 2. Full fixture: shortest path, blast radius, plugins, coach
  const full = createFixture({ withEntries: true });

  const pathRes = answerOfflineChat({ question: 'How does uiPanel.js connect to coreEngine.js?', ...full });
  assert.equal(pathRes.intent, 'path');
  assert.ok(pathRes.replyMarkdown.includes('apiHandler.js'));

  const blastRes = answerOfflineChat({ question: 'What breaks if I edit coreEngine.js?', ...full });
  assert.equal(blastRes.intent, 'blast_radius');
  assert.ok(blastRes.replyMarkdown.includes('apiHandler.js'));

  const pluginRes = answerOfflineChat({ question: 'Which plugins help most here?', ...full });
  assert.equal(pluginRes.intent, 'plugins');
  assert.ok(pluginRes.replyMarkdown.includes('ESLint'));

  const coachConfig = {
    ...DEFAULT_CONFIG,
    analytics: { ...DEFAULT_CONFIG.analytics, minWindowEntries: 1 },
  };
  const coachRes = answerOfflineChat({ question: 'Why did my score drop?', config: coachConfig, ...full });
  assert.ok(coachRes.intent.startsWith('coach:'));
  assert.ok(coachRes.citations.includes('e-2'));
});
