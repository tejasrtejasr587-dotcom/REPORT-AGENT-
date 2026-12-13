'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeProjectJourney,
  formatProjectJourneyMarkdown,
} = require('../src/core/projectJourney');
const { createFixedClock } = require('./helpers');

test('analyzeProjectJourney tracks branches, sync warnings, TLS failures, origin-to-now, and focus verdict', () => {
  const clock = createFixedClock('2026-12-10T10:00:00+05:30', 60_000);
  const pkg = {
    name: 'demo-product',
    version: '0.7.0',
    main: 'src/index.js',
    description: 'Build an offline-first CLI analytics packager.',
    scripts: {
      test: 'node --test',
      build: 'node scripts/build.js',
    },
    contributes: {
      commands: [
        { command: 'demo.start', title: 'Demo: Start' },
        { command: 'demo.exportPptx', title: 'Demo: Export PPTX' },
      ],
    },
  };

  const workspaceFiles = [
    { path: 'package.json', text: JSON.stringify(pkg) },
    { path: 'README.md', text: '# Demo\n\n## Quick Start\n- Run `npm test` to verify core logic.\n- Execute Demo: Start from Command Palette.\n' },
    { path: 'src/index.js', text: "const helper = require('./helper');\nmodule.exports = helper;\n" },
    { path: 'src/helper.js', text: 'module.exports = { ok: true };\n' },
    { path: 'src/orphanExperimental.js', text: 'module.exports = { unused: true };\n' },
    { path: 'src/mcp/server.js', text: '// MCP stdio server\n' },
    { path: 'vibelog-0.2.0.vsix', text: 'binary-placeholder', bytes: 204800 },
    { path: '.vibelog/ignore-me.zip', text: 'inside-vibelog', bytes: 1024 },
  ];

  const gitSummary = {
    available: true,
    currentBranch: 'main',
    totalCommits: 42,
    genesisCommit: {
      date: '2026-01-15T09:00:00+05:30',
      message: 'Initial MVP scaffold with Bearer ghp_1234567890abcdef123456 redacted',
    },
    branches: [
      {
        name: 'main',
        isCurrent: true,
        upstream: 'origin/main',
        ahead: 3,
        behind: 0,
        lastCommitDate: '2026-12-10T08:00:00Z',
        lastCommitSubject: 'Polish CLI output using sk-proj-secretkey1234567890abcd',
      },
      {
        name: 'feature/abandoned-widget',
        isCurrent: false,
        upstream: null,
        ahead: 1,
        behind: 2,
        lastCommitDate: '2026-10-01T08:00:00Z',
        lastCommitSubject: 'WIP experimental widget',
      },
    ],
  };

  const entries = [
    {
      entry_id: 'j-1',
      timestamp: '2026-12-09T10:00:00+05:30',
      rating: 'worked',
      score: 84,
      git: { branch: 'main', files_touched: ['src/index.js'] },
      prompt: 'Refine analytics export pipeline in src/index.js',
    },
    {
      entry_id: 'j-2',
      timestamp: '2026-12-10T09:00:00+05:30',
      rating: 'failed',
      score: 20,
      git: { branch: 'main', files_touched: ['src/index.js'] },
      output: 'fatal: unable to access https://github.com/org/repo.git/: schannel: next InitializeSecurityContext failed: SEC_E_UNTRUSTED_ROOT',
    },
  ];

  const report = analyzeProjectJourney({
    workspaceFiles,
    gitSummary,
    entries,
    projectXray: {
      diagnosticsSummary: { totalErrors: 1, totalWarnings: 0 },
      gitHistory: { hotspots: [{ path: 'src/index.js', touches: 10 }] },
    },
    goalText: 'Ship reliable CLI analytics packager and PowerPoint deck export with sk-proj-secretkey1234567890abcd',
    clock,
  });

  // Security redaction checks
  assert.equal(report.goal.source, 'goal_md');
  assert.equal(report.goal.text.includes('sk-proj-secretkey'), false);
  assert.equal(report.originToNow.started.genesisMessage.includes('ghp_1234567890'), false);

  // Branch & sync warnings
  assert.equal(report.branches.available, true);
  assert.equal(report.branches.currentBranch, 'main');
  assert.equal(report.branches.items.length, 2);
  assert.equal(report.branches.items[0].sessionsCount, 2);
  assert.equal(report.branches.items[0].meanScore, 52);
  assert.ok(report.branches.syncWarnings.some((w) => w.includes('3 local commit(s) ahead')));
  assert.ok(report.branches.syncWarnings.some((w) => w.includes('untouched for')));
  assert.ok(report.branches.syncWarnings.some((w) => w.includes('TLS failure')));

  // Diversion & clutter detection
  assert.ok(report.focusAudit.artifactClutter.some((a) => a.path === 'vibelog-0.2.0.vsix'));
  assert.equal(
    report.focusAudit.artifactClutter.some((a) => a.path.includes('.vibelog/ignore-me.zip')),
    false
  );
  assert.ok(
    report.focusAudit.orphanSourceFiles.some((f) => f.path === 'src/orphanExperimental.js')
  );
  assert.equal(
    report.focusAudit.orphanSourceFiles.some((f) => f.path === 'src/helper.js'),
    false
  );
  assert.equal(report.focusAudit.staleBranches.length, 1);
  assert.notEqual(report.focusAudit.verdict, 'ON TRACK');

  // How-to-use extraction
  assert.equal(report.howToUse.commands.length, 2);
  assert.ok(report.howToUse.cliAndMcpEntrypoints.includes('src/mcp/server.js'));
  assert.ok(report.howToUse.quickStartSteps.some((s) => s.includes('npm test')));

  // Origin -> Now
  assert.equal(report.originToNow.goingNow.version, '0.7.0');
  assert.equal(report.originToNow.goingNow.totalCommits, 42);
  assert.ok(report.originToNow.goingNow.blockers.some((b) => b.includes('GIT_TLS_OR_PUSH')));

  const md = formatProjectJourneyMarkdown(report);
  assert.ok(md.includes('## 1. How It Started'));
  assert.ok(md.includes('## 2. Git Branches & Sync Health'));
  assert.ok(md.includes('## 3. Unnecessary Things & Diversion Audit'));
  assert.ok(md.includes('## 4. How All It Can Be Used'));
});

test('analyzeProjectJourney degrades cleanly on non-git workspace with 0 sessions and ON TRACK focus', () => {
  const report = analyzeProjectJourney({
    workspaceFiles: [
      { path: 'package.json', text: JSON.stringify({ name: 'clean-app', version: '1.0.0', main: 'index.js' }) },
      { path: 'index.js', text: 'console.log("hi");\n' },
    ],
    gitSummary: { available: false, branches: [] },
    entries: [],
  });

  assert.equal(report.branches.available, false);
  assert.deepEqual(report.branches.items, []);
  assert.equal(report.focusAudit.verdict, 'ON TRACK');
  assert.equal(report.originToNow.goingNow.totalSessions, 0);
});
