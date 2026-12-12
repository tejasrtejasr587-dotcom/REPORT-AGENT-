'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildKnowledgeGraph,
  findShortestPath,
  formatGraphReportMarkdown,
  getBlastRadius,
} = require('../src/core/graphBuilder');
const { buildPluginIntelligenceReport } = require('../src/core/pluginAnalyzer');

test('buildKnowledgeGraph extracts code dependencies, tags EXTRACTED vs INFERRED edges, detects God Nodes and Communities', () => {
  const scannedFiles = [
    {
      path: 'src/coreHub.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 1200,
      text: 'function coreFn(x) { return x + 1; }\nclass CoreEngine {}\nmodule.exports = { coreFn, CoreEngine };\n',
    },
    {
      path: 'src/serviceA.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 800,
      text: 'const { coreFn } = require("./coreHub");\nfunction runA() { return coreFn(1); }\nmodule.exports = { runA };\n',
    },
    {
      path: 'src/serviceB.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 700,
      text: 'import { coreFn } from "./coreHub";\nexport function runB() { return coreFn(2); }\n',
    },
    {
      path: 'test/serviceA.test.js',
      ext: '.js',
      language: 'JavaScript',
      bytes: 400,
      text: 'const { runA } = require("../src/serviceA");\nrunA();\n',
    },
    {
      path: 'README.md',
      ext: '.md',
      language: 'Markdown',
      bytes: 200,
      text: '# App\nSee [Core Hub](./src/coreHub.js)\n',
    },
  ];

  const projectXray = {
    projectName: 'graph-demo',
    scannedFiles,
    gitHistory: {
      available: true,
      hotspots: [{ path: 'src/coreHub.js', touches: 10, additions: 100, deletions: 10 }],
      commitFiles: [
        { hash: 'c1', date: '2026-12-01', message: 'update hub & serviceA', files: ['src/coreHub.js', 'src/serviceA.js'] },
        { hash: 'c2', date: '2026-12-02', message: 'refactor hub & serviceA', files: ['src/coreHub.js', 'src/serviceA.js'] },
      ],
    },
    diagnosticsSummary: {
      items: [{ file: 'src/coreHub.js', severity: 'error', source: 'eslint', code: 'no-unused-vars' }],
    },
  };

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
    entries: [
      {
        entry_id: 's-1',
        active_file: 'src/coreHub.js',
        git: { files_touched: ['src/coreHub.js'] },
        diagnostics: { diagnostic_sources_fixed: { eslint: 2 }, error_codes_added: [] },
        plugins: { activated_in_session: ['dbaeumer.vscode-eslint'] },
      },
    ],
  });

  const graph = buildKnowledgeGraph({
    projectXray,
    entries: [
      {
        entry_id: 's-1',
        summary: 'Fixed eslint error in hub',
        active_file: 'src/coreHub.js',
        rating: 'worked',
        score: 90,
        git: { files_touched: ['src/coreHub.js'] },
        diagnostics: { error_codes_added: ['TS2322'] },
        plugins: { activated_in_session: ['dbaeumer.vscode-eslint'] },
      },
    ],
    pluginReport,
  });

  assert.ok(graph.stats.nodeCount > 10);
  assert.ok(graph.stats.extractedEdgeCount > 0);
  assert.ok(graph.stats.inferredEdgeCount > 0);
  assert.ok(graph.communities.length >= 1);

  const importEdge = graph.edges.find(
    (e) => e.source === 'file:src/serviceA.js' && e.target === 'file:src/coreHub.js' && e.relation === 'IMPORTS'
  );
  assert.ok(importEdge);
  assert.equal(importEdge.confidence, 'EXTRACTED');

  const coChangeEdge = graph.edges.find(
    (e) =>
      e.relation === 'MODIFIED_WITH' &&
      e.confidence === 'INFERRED' &&
      ((e.source === 'file:src/coreHub.js' && e.target === 'file:src/serviceA.js') ||
        (e.target === 'file:src/coreHub.js' && e.source === 'file:src/serviceA.js'))
  );
  assert.ok(coChangeEdge);

  // God Node should prioritize src/coreHub.js
  assert.equal(graph.godNodes[0].path, 'src/coreHub.js');

  // Shortest path from test/serviceA.test.js -> README.md passes through coreHub.js
  const shortest = findShortestPath(graph, 'serviceA.test.js', 'README.md');
  assert.equal(shortest.found, true);
  assert.ok(shortest.hops >= 2);
  assert.ok(shortest.pathNodes.some((n) => n.path === 'src/coreHub.js'));

  // Blast radius of editing coreHub.js includes serviceA, serviceB, test/serviceA.test.js
  const blast = getBlastRadius(graph, 'coreHub.js', { maxDepth: 3 });
  assert.equal(blast.found, true);
  assert.ok(blast.affectedFiles.some((f) => f.path === 'src/serviceA.js'));
  assert.ok(blast.affectedTests.some((f) => f.path === 'test/serviceA.test.js'));
  assert.ok(blast.affectedErrors.length >= 1);

  const reportMd = formatGraphReportMarkdown(graph);
  assert.ok(reportMd.includes('Knowledge Graph Report'));
  assert.ok(reportMd.includes('src/coreHub.js'));
});
