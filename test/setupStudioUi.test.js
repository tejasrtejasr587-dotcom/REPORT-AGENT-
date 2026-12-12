'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { analyzeEntries } = require('../src/core/analyzer');
const { renderAllCharts } = require('../src/core/charts');
const { DEFAULT_CONFIG } = require('../src/core/config');
const {
  buildDashboardCsp,
  buildDashboardHtml,
  buildStandaloneCsp,
  buildStandaloneDashboardHtml,
  computeSha256CspSource,
  escapeHtml,
} = require('../src/core/dashboardHtml');
const { buildPluginIntelligenceReport } = require('../src/core/pluginAnalyzer');
const { generateSeedEntries } = require('../src/core/seed');

test('setupStudioUi: renders strict nonce CSP, standalone SHA-256 CSP, zero inline handlers, and zero external URLs', () => {
  const xss = '<script>alert(9)</script><img src=x onerror=alert(8)>';
  const analysis = analyzeEntries(generateSeedEntries(), DEFAULT_CONFIG, {
    referenceDateKey: '2026-11-28',
  });
  const charts = renderAllCharts(analysis, { theme: 'obsidian-teal' });
  const pluginReport = buildPluginIntelligenceReport({
    installedPlugins: [
      {
        id: `evil.plugin`,
        displayName: `Evil Plugin ${xss}`,
        version: '1.0.0',
        publisher: `badpub ${xss}`,
        description: `Helpful tool ${xss}`,
        categories: ['Linters'],
        isActive: true,
        activationEvents: ['onLanguage:javascript'],
        contributesSummary: { commandsCount: 2, problemMatchersCount: 1 },
      },
    ],
    entries: analysis.entries,
    cachedOnlineMeta: {
      'evil.plugin': {
        description: `Cached summary https://evil.example/foo ${xss}`,
        downloadCount: 4200,
        averageRating: 4.9,
        verified: true,
      },
    },
  });

  const nonce = 'nonceWave4Test';
  const cspSource = 'vscode-webview://studio-test';
  const webviewHtml = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    themeName: 'obsidian-teal',
    customAccentHex: '#14F1D9',
    density: 'compact',
    isTrusted: true,
    pluginReport,
    onlineStatus: {
      enabled: false,
      allowPluginLookup: false,
      allowAiCoach: false,
      hasApiKey: false,
    },
    config: {
      ...DEFAULT_CONFIG,
      ui: { theme: 'obsidian-teal', customAccentHex: '#14F1D9', density: 'compact' },
      online: {
        enabled: true,
        allowPluginLookup: true,
        allowAiCoach: true,
        aiEndpoint: 'https://api.openai.com/v1/chat/completions',
      },
    },
    initialTab: 'setup',
  });

  // Strict Webview CSP
  assert.ok(webviewHtml.includes(escapeHtml(buildDashboardCsp(cspSource, nonce))));
  assert.equal(webviewHtml.includes('unsafe-inline'), false);
  const htmlWithoutEscapedTags = webviewHtml.replace(/&lt;[\s\S]*?&gt;/g, '');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(htmlWithoutEscapedTags), false);
  assert.equal(webviewHtml.includes('<script>alert(9)</script>'), false);
  assert.ok(webviewHtml.includes('&lt;script&gt;alert(9)&lt;/script&gt;'));

  // Zero literal http:// or https:// anywhere outside SVG xmlns
  const withoutSvgNs = webviewHtml
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvgNs), false);

  // Verify Plugin Intelligence + Setup Studio UI elements
  assert.ok(webviewHtml.includes('Offline (100% Local)'));
  assert.ok(webviewHtml.includes('Plugin Intelligence'));
  assert.ok(webviewHtml.includes('Setup Studio'));
  assert.ok(webviewHtml.includes('Total Third-Party Plugins'));
  assert.ok(webviewHtml.includes('How It Works'));
  assert.ok(webviewHtml.includes('How It Solves / Eases Your Work'));
  assert.ok(webviewHtml.includes('Open VSX Cached'));
  assert.ok(webviewHtml.includes('Obsidian Teal'));
  assert.ok(webviewHtml.includes('Warm Terracotta'));
  assert.ok(webviewHtml.includes('Matcha Ink'));
  assert.ok(webviewHtml.includes('Midnight Rose'));
  assert.ok(webviewHtml.includes('Light Editorial'));
  assert.ok(webviewHtml.includes('id="studio-accent-picker"'));
  assert.ok(webviewHtml.includes('id="studio-autopilot-list"'));
  assert.ok(webviewHtml.includes('id="btn-save-setup"'));
  assert.ok(webviewHtml.includes('id="btn-set-api-key"'));
  assert.ok(webviewHtml.includes('SecretStorage'));
  assert.ok(webviewHtml.includes('api.openai.com/v1/chat/completions'));

  // Standalone HTML uses exact SHA-256 hashes (zero nonce, zero unsafe-inline)
  const standaloneHtml = buildStandaloneDashboardHtml({
    analysis,
    charts,
    themeName: 'warm-terracotta',
    isTrusted: true,
    pluginReport,
  });
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(standaloneHtml);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(standaloneHtml);
  assert.ok(styleMatch && scriptMatch);
  const expectedStandaloneCsp = buildStandaloneCsp({
    styleHash: computeSha256CspSource(styleMatch[1]),
    scriptHash: computeSha256CspSource(scriptMatch[1]),
  });
  assert.ok(standaloneHtml.includes(escapeHtml(expectedStandaloneCsp)));
  assert.equal(standaloneHtml.includes('unsafe-inline'), false);
});

test('setupStudioUi: displays Online Enhanced status pill when onlineStatus.enabled === true', () => {
  const analysis = analyzeEntries([], DEFAULT_CONFIG);
  const charts = renderAllCharts(analysis, { theme: 'matcha-ink' });
  const html = buildDashboardHtml({
    cspSource: 'vscode-webview://online-pill',
    nonce: 'n1',
    analysis,
    charts,
    themeName: 'matcha-ink',
    isTrusted: true,
    onlineStatus: {
      enabled: true,
      allowPluginLookup: true,
      allowAiCoach: true,
      hasApiKey: true,
    },
    config: {
      ...DEFAULT_CONFIG,
      online: {
        enabled: true,
        allowPluginLookup: true,
        allowAiCoach: true,
        aiEndpoint: 'https://api.example.invalid/v1/chat',
      },
    },
  });

  assert.ok(html.includes('Online Enhanced'));
  assert.ok(html.includes('SecretStorage Key: Configured'));
  assert.ok(html.includes('Ready (Opt-In Active)'));
});

test('v0.5.0 unified UI renders Completed-Project X-Ray, Knowledge Graph, Offline Chat, and Setup Studio Autopilot strictly under CSP', () => {
  const analysis = analyzeEntries([]);
  const charts = renderAllCharts(analysis, { theme: 'warm-terracotta' });
  const html = buildDashboardHtml({
    cspSource: 'vscode-webview:',
    nonce: 'v05-nonce',
    analysis,
    charts,
    themeName: 'warm-terracotta',
    isTrusted: true,
    projectXray: {
      projectName: 'completed-widget',
      projectType: 'node-package',
      totalFiles: 12,
      techStack: ['Node.js', 'CommonJS'],
      entrypoints: ['src/index.js'],
      languages: [{ language: 'JavaScript', ext: '.js', fileCount: 10, bytes: 8000 }],
      gitHistory: { available: true, totalCommitsScanned: 8, hotspots: [{ path: 'src/index.js', touches: 5, additions: 40, deletions: 4 }] },
      diagnosticsSummary: { totalErrors: 1, totalWarnings: 2, topProblemFiles: [] },
      pluginIntelligenceSummary: { totalPlugins: 2, activeInWorkspaceCount: 1, diagnosticHelpersCount: 1, topErrorFixingPlugin: 'ESLint' },
    },
    graph: {
      stats: { nodeCount: 4, edgeCount: 2, extractedEdgeCount: 1, inferredEdgeCount: 1, communityCount: 1 },
      nodes: [{ id: 'file:src/index.js', kind: 'file', label: 'index.js', path: 'src/index.js', communityId: 'community-1', degree: 2, isGodNode: true }],
      edges: [{ id: 'e_1', source: 'file:src/index.js', target: 'file:src/lib.js', relation: 'IMPORTS', confidence: 'EXTRACTED' }],
      communities: [{ id: 'community-1', label: 'src', nodeIds: ['file:src/index.js'], cohesionScore: 1 }],
      godNodes: [{ nodeId: 'file:src/index.js', label: 'index.js', path: 'src/index.js', degree: 2, blastScore: 5, communityId: 'community-1' }],
    },
    searchIndex: {
      docCount: 1,
      docs: [{ id: 'doc:file:src/index.js', type: 'file', title: 'index.js', subtitle: 'src/index.js https://malicious-url.invalid', rawBody: 'module.exports = {}', nodeId: 'file:src/index.js', filePath: 'src/index.js' }],
    },
    autopilotProfile: {
      configured: true,
      order: ['analyze', 'coach'],
      rules: { autoStartOnSave: true, idleTimeoutMinutes: 12, autoEndOnCommit: true, autoRateWhenSilent: true, ignoreGlobs: ['dist/**'], autoCompoundIntervalSessions: 4 },
    },
    autopilotStatus: { enabledSetting: true, configured: true, effectiveEnabled: true, paused: false, lastRunSummary: 'git_commit: ran [analyze -> coach]' },
  });

  assert.ok(html.includes('Completed-Project X-Ray'));
  assert.ok(html.includes('id="tab-btn-graph"'));
  assert.ok(html.includes('id="tab-btn-chat"'));
  assert.ok(html.includes('id="graph-canvas"'));
  assert.ok(html.includes('id="offline-search-input"'));
  assert.ok(html.includes('id="offline-chat-input"'));
  assert.ok(html.includes('id="studio-rule-autorate"'));
  assert.ok(html.includes('Live Autopilot Active'));
  assert.ok(html.includes('#FAF6F0'));
  const htmlOnly = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  assert.equal(/\son[a-z]+\s*=/i.test(htmlOnly), false);
  const withoutSvg = html
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvg), false);
  const execScript = Array.from(html.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/gi)).find(
    (m) => !/type=["']application\/json["']/i.test(m[0])
  );
  assert.ok(execScript);
  new vm.Script(execScript[1]);
});
