'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzeProjectGaps,
  extractGivenExpectedGot,
  formatMistakeLabMarkdown,
} = require('../src/core/gapAnalyzer');

test('extractGivenExpectedGot includes actual redacted prompt excerpt, respects explicit expected_outcome, and generates copyable correctedPrompt', () => {
  const entry = {
    entry_id: 'e-gap-1',
    active_file: 'src/core/masterHub.js',
    prompt: 'Update syncMasterHub in src/core/masterHub.js. Must preserve strict CSP and never write root files when denied using token sk-proj-supersecret1234567890.',
    expected_outcome: 'Write VIBELOG.html only inside .vibelog/hub/ when root permission is Hidden.',
    output: 'Accidentally wrote VIBELOG.html to workspace root.',
    rating: 'failed',
    score: 20,
    git: { branch: 'main', files_touched: ['src/core/masterHub.js'] },
    diagnostics: {
      before: [],
      errors_added: 2,
      error_codes_added: ['ERR_CONTAINMENT'],
      diagnostic_sources_added: { eslint: 2 },
    },
  };

  const gap = extractGivenExpectedGot(entry);
  assert.ok(gap.given.includes('Update syncMasterHub'));
  assert.equal(gap.given.includes('sk-proj-supersecret'), false);
  assert.equal(gap.expectedSource, 'user');
  assert.ok(gap.expected.includes('.vibelog/hub/'));
  assert.ok(gap.got.includes('ERR_CONTAINMENT'));
  assert.equal(gap.rootCauseCategory, 'AI_ERROR_REGRESSION');
  assert.ok(gap.correctedPrompt.includes('Target File: src/core/masterHub.js'));
  assert.ok(gap.correctedPrompt.includes('ERR_CONTAINMENT'));
});

test('analyzeProjectGaps detects cross-chat CONTEXT_DROP_ACROSS_CHATS and falls back cleanly on 0-session live diagnostics', () => {
  const entries = [
    {
      entry_id: 'chat1-turn1',
      chat_thread_id: 'chat-a',
      timestamp: '2026-12-01T10:00:00+05:30',
      active_file: 'src/core/dashboardHtml.js',
      prompt: 'Modify dashboardHtml.js. Must keep CommonJS only and strict nonce CSP without inline handlers.',
      rating: 'worked',
      score: 85,
      git: { files_touched: ['src/core/dashboardHtml.js'] },
    },
    {
      entry_id: 'chat2-turn1',
      chat_thread_id: 'chat-b',
      timestamp: '2026-12-01T14:00:00+05:30',
      active_file: 'src/core/dashboardHtml.js',
      prompt: 'Add quick export button in dashboardHtml.js',
      rating: 'failed',
      score: 25,
      git: { files_touched: ['src/core/dashboardHtml.js'] },
      diagnostics: { errors_added: 1, error_codes_added: ['CSP_VIOLATION'] },
    },
  ];

  const report = analyzeProjectGaps({
    entries,
    graph: {
      nodes: [{ id: 'file:src/core/dashboardHtml.js', isGodNode: true, degree: 7 }],
    },
  });

  assert.equal(report.totalGaps, 1);
  assert.equal(report.gaps[0].rootCauseCategory, 'CONTEXT_DROP_ACROSS_CHATS');
  assert.ok(report.gaps[0].rootCause.includes('chat1-turn1'));
  assert.equal(report.gaps[0].isGodNode, true);
  assert.equal(report.gaps[0].expectedSource, 'inferred');
  assert.equal(report.topCulpritFiles[0].path, 'src/core/dashboardHtml.js');

  // 0-session completed project diagnostic fallback
  const zeroReport = analyzeProjectGaps({
    entries: [],
    projectXray: {
      generatedAt: '2026-12-02T10:00:00Z',
      diagnosticsSummary: {
        items: [{ file: 'src/broken.js', severity: 'error', source: 'ts', code: 'TS2322', message: 'Type mismatch' }],
      },
    },
  });
  assert.equal(zeroReport.totalGaps, 1);
  assert.equal(zeroReport.gaps[0].rootCauseCategory, 'LIVE_WORKSPACE_DIAGNOSTIC');
  assert.ok(formatMistakeLabMarkdown(zeroReport).includes('src/broken.js'));
});

test('extractGivenExpectedGot infers Expected from Prompt (never Summary) and classifies GIT_TLS_OR_PUSH failures', () => {
  const gap = extractGivenExpectedGot({
    entry_id: 'gap-git-1',
    prompt: 'Push release commit and tags cleanly to GitHub origin main.',
    summary: 'Failed during git push due to schannel TLS certificate error',
    output: 'fatal: schannel: SEC_E_UNTRUSTED_ROOT',
    rating: 'failed',
    score: 20,
    diagnostics: { before: [], errors_added: 0, error_codes_added: [] },
  });

  assert.equal(gap.expectedSource, 'inferred');
  assert.ok(gap.expected.includes('Push release commit'));
  assert.equal(gap.expected.includes('Failed during git push'), false);
  assert.equal(gap.rootCauseCategory, 'GIT_TLS_OR_PUSH');
  assert.ok(gap.rootCause.includes('schannel'));
  assert.ok(gap.fixRecipe.includes('sslBackend'));
  assert.ok(gap.correctedPrompt.includes('GIT_TLS_OR_PUSH'));
});
