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
  renderMistakeLabTabHtml,
} = require('../src/core/dashboardHtml');
const { organizeChatSessions } = require('../src/core/chatOrganizer');
const { analyzeProjectGaps } = require('../src/core/gapAnalyzer');
const { learnUserBehaviors } = require('../src/core/behaviorLearner');
const { buildKnowledgeGraph } = require('../src/core/graphBuilder');

function makeSyntheticEntries(xssPayload) {
  return [
    {
      schema_version: 1,
      entry_id: 'e-mistake-1',
      timestamp_utc: '2026-12-01T10:00:00.000Z',
      date_local: '2026-12-01',
      ide: 'vscode',
      category: 'issue',
      rating: 'failed',
      rating_source: 'user',
      score: 42,
      chat_thread_id: 'thread-auth-xss',
      chat_title: `Auth Fix ${xssPayload} https://evil.example/leak`,
      prompt: `Fix auth header ${xssPayload} https://evil.example/prompt`,
      prompt_chars: 140,
      expected_outcome: `CSP must pass ${xssPayload} https://evil.example/exp`,
      output: `Tried patch but failed ${xssPayload}`,
      summary: `Session failed on auth ${xssPayload}`,
      tags: ['auth', 'csp'],
      git: { files_touched: ['src/auth.js'] },
      diagnostics: { errors_added: 2, errors_fixed: 0 },
      duration_sec: 320,
    },
    {
      schema_version: 1,
      entry_id: 'e-mistake-2',
      timestamp_utc: '2026-12-01T10:25:00.000Z',
      date_local: '2026-12-01',
      ide: 'vscode',
      category: 'issue',
      rating: 'worked',
      rating_source: 'user',
      score: 88,
      chat_thread_id: 'thread-auth-xss',
      chat_title: `Auth Fix ${xssPayload}`,
      prompt: 'Update src/auth.js to use default-src none CSP header and add unit test assertions.',
      prompt_chars: 210,
      output: 'All tests passing cleanly.',
      summary: 'Resolved auth CSP failure',
      tags: ['auth', 'csp'],
      git: { files_touched: ['src/auth.js', 'test/auth.test.js'] },
      diagnostics: { errors_added: 0, errors_fixed: 2 },
      duration_sec: 280,
    },
  ];
}

test('mistakeLabUi: pure core recursive check ensures zero vscode imports including src/core/ui/', () => {
  const coreRoot = path.join(__dirname, '..', 'src', 'core');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.js')) {
        files.push(full);
      }
    }
  }
  walk(coreRoot);
  assert.ok(files.some((f) => f.endsWith(path.join('ui', 'mistakeLabTab.js'))));
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /require\s*\(\s*['"]vscode['"]\s*\)/.test(content),
      false,
      `Forbidden vscode import found in ${file}`
    );
  }
});

test('mistakeLabUi: renders escaped Given/Expected/Got cards, CSP compliance, and valid client JS', () => {
  const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const entries = makeSyntheticEntries(xss);
  const analysis = analyzeEntries(entries, DEFAULT_CONFIG, { referenceDateKey: '2026-12-01' });
  const charts = renderAllCharts(analysis, { theme: 'obsidian-teal' });
  const graph = buildKnowledgeGraph({ projectScan: { files: [] }, entries });
  const organizedChats = organizeChatSessions(entries, { projectScan: { files: [] } });
  const gapReport = analyzeProjectGaps({
    entries,
    organizedChats,
    graph,
    projectScan: { files: [] },
  });
  const behaviorProfile = learnUserBehaviors({ entries, organizedChats, gapReport, graph });

  // 1. Standalone fragment check (untrusted disables mutation controls)
  const untrustedTabHtml = renderMistakeLabTabHtml({
    organizedChats,
    gapReport,
    behaviorProfile,
    isTrusted: false,
    standalone: false,
  });
  assert.ok(untrustedTabHtml.includes('id="btn-copy-report-md"'));
  assert.ok(untrustedTabHtml.includes('id="btn-copy-report-ppt"'));
  assert.ok(untrustedTabHtml.includes('id="btn-export-pptx" disabled'));
  assert.ok(untrustedTabHtml.includes('id="btn-sync-behavior-agents" class="primary" disabled'));
  assert.equal(untrustedTabHtml.includes(xss), false);
  assert.equal(/https?:\/\//i.test(untrustedTabHtml), false);

  // 2. Full Webview Dashboard HTML with initialTab: 'mistakes'
  const cspSource = 'vscode-webview://mistake-lab-test';
  const nonce = 'nonceMistakeLab123';
  const webviewHtml = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    themeName: 'obsidian-teal',
    isTrusted: true,
    graph,
    organizedChats,
    gapReport,
    behaviorProfile,
    initialTab: 'mistakes',
  });

  assert.ok(webviewHtml.includes(escapeHtml(buildDashboardCsp(cspSource, nonce))));
  assert.equal(webviewHtml.includes('unsafe-inline'), false);
  assert.equal(webviewHtml.includes('<script>alert(1)</script>'), false);

  // Check zero inline on*= HTML handlers outside <script> and escaped tags
  const withoutScripts = webviewHtml.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  const withoutEscaped = withoutScripts.replace(/&lt;[\s\S]*?&gt;/g, '');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutEscaped), false);

  // Zero literal https?:// anywhere outside SVG xmlns (raw or JSON-escaped)
  const withoutSvgNs = webviewHtml
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvgNs), false);

  // Extract inline scripts: validate JSON data blocks and JS syntax via vm.Script
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const jsScripts = [];
  const jsonBlocks = [];
  let m;
  while ((m = scriptRegex.exec(webviewHtml)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    if (!body.trim()) continue;
    if (/type\s*=\s*["']application\/json["']/i.test(attrs)) {
      jsonBlocks.push(body);
    } else {
      jsScripts.push(body);
    }
  }
  assert.ok(jsonBlocks.length >= 2);
  for (const jb of jsonBlocks) {
    assert.doesNotThrow(() => JSON.parse(jb));
  }
  assert.ok(jsScripts.length >= 1);
  for (const js of jsScripts) {
    assert.doesNotThrow(() => new vm.Script(js));
  }

  // Verify key Mistake Lab controls rendered
  assert.ok(webviewHtml.includes('id="tab-btn-mistakes"'));
  assert.ok(webviewHtml.includes('id="tab-mistakes"'));
  assert.ok(webviewHtml.includes('1. Given (Context &amp; Prompt)'));
  assert.ok(webviewHtml.includes('2. Expected (User-Edited Expected)'));
  assert.ok(webviewHtml.includes('3. Got (Observed Outcome)'));
  assert.ok(webviewHtml.includes('data-edit-expected="e-mistake-1"'));
  assert.ok(webviewHtml.includes('copy-corrected-prompt-btn'));
  assert.ok(webviewHtml.includes('id="btn-sync-behavior-agents"'));

  // 3. Full Standalone HTML with exact SHA-256 CSP hashes and valid JS syntax
  const standaloneHtml = buildStandaloneDashboardHtml({
    analysis,
    charts,
    themeName: 'warm-terracotta',
    isTrusted: true,
    graph,
    organizedChats,
    gapReport,
    behaviorProfile,
  });
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(standaloneHtml);
  const standaloneScriptMatch = /<script>([\s\S]*?)<\/script>/.exec(standaloneHtml);
  assert.ok(styleMatch && standaloneScriptMatch);
  const expectedCsp = buildStandaloneCsp({
    styleHash: computeSha256CspSource(styleMatch[1]),
    scriptHash: computeSha256CspSource(standaloneScriptMatch[1]),
  });
  assert.ok(standaloneHtml.includes(escapeHtml(expectedCsp)));
  assert.equal(standaloneHtml.includes('unsafe-inline'), false);
  assert.doesNotThrow(() => new vm.Script(standaloneScriptMatch[1]));
  const standaloneWithoutSvgNs = standaloneHtml
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(standaloneWithoutSvgNs), false);
});
