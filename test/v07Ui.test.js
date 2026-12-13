'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

test('v07Ui: recursive check confirms zero vscode imports across src/core including projectJourneyTab.js', () => {
  const coreRoot = path.join(__dirname, '..', 'src', 'core');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  }
  walk(coreRoot);
  assert.ok(files.some((f) => f.endsWith(path.join('ui', 'projectJourneyTab.js'))));
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /require\s*\(\s*['"]vscode['"]\s*\)/.test(content),
      false,
      `Forbidden vscode import in ${file}`
    );
  }
});

test('v07Ui: renders clickable Online/Offline pill, Saved Reports Shelf, Project Journey Tab, and Setup Reports controls under strict CSP & XSS escaping', () => {
  const xss = '<script>alert(77)</script><img src=x onerror=alert(88)>';
  const analysis = analyzeEntries([], DEFAULT_CONFIG);
  const charts = renderAllCharts(analysis, { theme: 'midnight-rose' });
  const projectJourney = {
    generatedAt: '2026-12-13T12:00:00+05:30',
    goal: {
      text: `Ship Final Release ${xss} https://evil.example/goal`,
      source: 'goal_md',
      goalFilePath: '.vibelog/GOAL.md',
    },
    branches: {
      available: true,
      currentBranch: 'main',
      items: [
        {
          name: 'main',
          isCurrent: true,
          upstream: 'origin/main',
          ahead: 2,
          behind: 0,
          staleDays: 0,
          isStale: false,
          sessionsCount: 3,
          meanScore: 81.5,
          lastCommitSubject: `Fix push ${xss} https://evil.example/git`,
          lastCommitDate: '2026-12-13T10:00:00Z',
        },
        {
          name: 'feature/old-experiment',
          isCurrent: false,
          upstream: null,
          ahead: 1,
          behind: 4,
          staleDays: 22,
          isStale: true,
          sessionsCount: 0,
          meanScore: null,
          lastCommitSubject: 'Old prototype',
        },
      ],
      syncWarnings: ['Branch "main" has 2 local commit(s) ahead of origin/main (unpushed).'],
    },
    originToNow: {
      started: {
        genesisDate: '2026-11-01T09:00:00Z',
        genesisMessage: `Initial commit ${xss}`,
        initialCoreFiles: ['extension.js', 'package.json'],
        purpose: 'Local analytics companion',
      },
      goingNow: {
        version: '0.7.0',
        activeBranch: 'main',
        totalCommits: 35,
        totalSessions: 4,
        overallMeanScore: 78.5,
        recent7DayDelta: 2.1,
        topActiveAreas: ['src/core', 'src/vscode'],
        blockers: ['2 local commit(s) unpushed.'],
      },
    },
    focusAudit: {
      verdict: 'MILD DRIFT',
      summary: '1 stray artifact detected.',
      artifactClutter: [{ path: `vibelog-0.2.0.vsix`, bytes: 102400, reason: `Packaged VSIX ${xss}` }],
      orphanSourceFiles: [{ path: 'src/unusedTemp.js', reason: 'Not referenced anywhere' }],
      staleBranches: [{ name: 'feature/old-experiment', staleDays: 22 }],
      scopeDiversionSignals: [],
      topActions: [`Remove stray vibelog-0.2.0.vsix ${xss}`],
    },
    howToUse: {
      commands: [{ command: 'vibelog.start', title: 'VibeLog: Start' }],
      scripts: [{ name: 'test', command: 'node --test' }],
      cliAndMcpEntrypoints: ['src/mcp/server.js'],
      webOutputs: ['VIBELOG.html (standalone offline interactive hub)', 'PowerPoint (.pptx) executive slide deck export'],
      quickStartSteps: [`Press Ctrl+Alt+V or run VibeLog: Start https://evil.example/docs`],
    },
  };

  const savedReportsIndex = {
    schema_version: 1,
    reports: [
      {
        id: 'rep_1',
        createdAt: '2026-12-13T12:15:00+05:30',
        projectName: `DemoApp ${xss}`,
        type: 'pptx',
        fileName: `2026-12-13_DemoApp_Deck.pptx`,
        filePath: `C:\\Users\\demo\\Desktop\\VibeLog-Reports\\2026-12-13_DemoApp_Deck.pptx`,
        bytes: 18432,
      },
    ],
  };

  const nonce = 'v07-nonce-abc';
  const cspSource = 'vscode-webview://v07';
  const webviewHtml = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    themeName: 'midnight-rose',
    isTrusted: true,
    initialTab: 'journey',
    onlineStatus: {
      enabled: false,
      allowPluginLookup: false,
      allowAiCoach: false,
      hasApiKey: false,
    },
    config: {
      ...DEFAULT_CONFIG,
      ui: { theme: 'midnight-rose' },
      reports: { visibleDir: 'C:\\Users\\demo\\Desktop\\VibeLog-Reports', autoOpenToast: true },
    },
    projectJourney,
    savedReportsIndex,
    visibleReportsDir: 'C:\\Users\\demo\\Desktop\\VibeLog-Reports',
  });

  // 1. Strict nonce CSP & script compilation
  assert.ok(webviewHtml.includes(escapeHtml(buildDashboardCsp(cspSource, nonce))));
  assert.equal(webviewHtml.includes('unsafe-inline'), false);
  assert.equal(webviewHtml.includes('<script>alert(77)</script>'), false);
  assert.ok(webviewHtml.includes('&lt;script&gt;alert(77)&lt;/script&gt;'));
  const htmlWithoutEscapedTags = webviewHtml.replace(/&lt;[\s\S]*?&gt;/g, '');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(htmlWithoutEscapedTags), false);
  const withoutSvg = webviewHtml
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvg), false);
  const execScript = Array.from(webviewHtml.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/gi)).find(
    (m) => !/type=["']application\/json["']/i.test(m[0])
  );
  assert.ok(execScript);
  new vm.Script(execScript[1]);

  // 2. Interactive Online/Offline pill, Saved Reports Shelf, Project Journey & Setup controls
  assert.ok(webviewHtml.includes('<button type="button" id="online-status-pill"'));
  assert.ok(webviewHtml.includes('Mode: Offline (100% Local)'));
  assert.ok(webviewHtml.includes('id="saved-reports-shelf"'));
  assert.ok(webviewHtml.includes('2026-12-13_DemoApp_Deck.pptx'));
  assert.ok(webviewHtml.includes('id="btn-shelf-export-pptx"'));
  assert.ok(webviewHtml.includes('id="btn-open-reports-folder"'));
  assert.ok(webviewHtml.includes('id="tab-btn-journey"'));
  assert.ok(webviewHtml.includes('id="journey-goal-card"'));
  assert.ok(webviewHtml.includes('id="btn-save-project-goal"'));
  assert.ok(webviewHtml.includes('id="journey-branches-card"'));
  assert.ok(webviewHtml.includes('feature/old-experiment'));
  assert.ok(webviewHtml.includes('MILD DRIFT'));
  assert.ok(webviewHtml.includes('vibelog-0.2.0.vsix'));
  assert.ok(webviewHtml.includes('src/unusedTemp.js'));
  assert.ok(webviewHtml.includes('VibeLog: Start'));
  assert.ok(webviewHtml.includes('id="btn-studio-choose-reports-dir"'));
  assert.ok(webviewHtml.includes('id="studio-online-subpanel"'));

  // 3. Online Cached variant pill check
  const pluginReport = buildPluginIntelligenceReport({
    installedPlugins: [{ id: 'dbaeumer.vscode-eslint', displayName: 'ESLint', version: '1.0.0', isActive: true }],
    entries: [],
    cachedOnlineMeta: { 'dbaeumer.vscode-eslint': { description: 'Linter', downloadCount: 100 } },
  });
  const onlineHtml = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    themeName: 'obsidian-teal',
    isTrusted: true,
    pluginReport,
    onlineStatus: { enabled: true, allowPluginLookup: true, allowAiCoach: false, hasApiKey: false, cachedCount: 1 },
  });
  assert.ok(onlineHtml.includes('Mode: Online Enhanced (Cached)'));

  // 4. Standalone HTML preserves exact SHA-256 CSP
  const standaloneHtml = buildStandaloneDashboardHtml({
    analysis,
    charts,
    themeName: 'midnight-rose',
    isTrusted: true,
    projectJourney,
    savedReportsIndex,
  });
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(standaloneHtml);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(standaloneHtml);
  assert.ok(styleMatch && scriptMatch);
  const expectedCsp = buildStandaloneCsp({
    styleHash: computeSha256CspSource(styleMatch[1]),
    scriptHash: computeSha256CspSource(scriptMatch[1]),
  });
  assert.ok(standaloneHtml.includes(escapeHtml(expectedCsp)));
  assert.ok(standaloneHtml.includes('id="tab-btn-journey"'));
});
