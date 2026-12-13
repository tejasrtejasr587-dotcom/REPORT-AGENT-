'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  MAX_IMPORT_BYTES,
  formatOrganizedThreadsMarkdown,
  groupEntriesIntoThreads,
  importChatTranscript,
  organizeChatSessions,
  scoreThreadOutcome,
} = require('../src/core/chatOrganizer');
const { createRedactor } = require('../src/core/redactor');
const { appendExpectedOutcomeUpdate, readEntries } = require('../src/core/telemetry');

test('organizeChatSessions groups entries cleanly by chat_thread_id, files, retry chains, and time gap', () => {
  const entries = [
    {
      entry_id: 'e-1',
      timestamp: '2026-12-01T10:00:00+05:30',
      active_file: 'src/auth.js',
      prompt: 'Add strict JWT check in src/auth.js',
      rating: 'partly',
      score: 50,
      diagnostics: { errors_added: 1, errors_fixed: 0, error_codes_added: ['TS2322'] },
    },
    {
      entry_id: 'e-2',
      timestamp: '2026-12-01T10:20:00+05:30',
      active_file: 'src/auth.js',
      prompt: 'Fix TS2322 in src/auth.js',
      rating: 'worked',
      score: 85,
      diagnostics: { errors_added: 0, errors_fixed: 1 },
    },
    {
      entry_id: 'e-3',
      timestamp: '2026-12-01T15:00:00+05:30',
      active_file: 'src/ui.js',
      prompt: 'Polish chart spacing',
      chat_thread_id: 'thread-ui-1',
      chat_title: 'UI Chart Alignment',
      rating: 'failed',
      score: 20,
      flags: { retry: true },
      diagnostics: { errors_added: 2, errors_fixed: 0 },
    },
  ];

  const clusters = groupEntriesIntoThreads(entries);
  assert.equal(clusters.length, 2);
  const res = organizeChatSessions(entries);
  assert.equal(res.totalSessions, 3);
  assert.equal(res.totalThreads, 2);
  assert.equal(res.resolvedCount, 1);
  assert.equal(res.stuckCount, 1);

  const authThread = res.threads.find((t) => t.filesTouched.includes('src/auth.js'));
  assert.ok(authThread);
  assert.equal(authThread.status, 'resolved');
  assert.equal(authThread.netScoreDelta, 35);

  const md = formatOrganizedThreadsMarkdown(res);
  assert.ok(md.includes('UI Chart Alignment'));
  assert.ok(md.includes('RESOLVED'));
  assert.ok(scoreThreadOutcome(clusters[0].entries).status === 'resolved');
});

test('importChatTranscript supports SpecStory Markdown & JSON, scrubs fail-closed, caps 1MB, and deduplicates re-imports', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-chat-imp-'));
  const redactor = createRedactor();
  try {
    const specStory = [
      '## User',
      'Update token parser using Bearer ghp_1234567890abcdefghijklmnop safely.',
      '## Assistant',
      'Updated parser and added strict validation.',
      '## User',
      'Verify unit tests pass cleanly.',
      '## Assistant',
      'All unit tests pass.',
    ].join('\n');

    // Enforce 1 MB cap
    await assert.rejects(
      () => importChatTranscript({ rawText: 'x'.repeat(MAX_IMPORT_BYTES + 10), workspaceRoot: ws, redactor }),
      /import cap/i
    );

    // Enforce fail-closed redactor
    await assert.rejects(
      () =>
        importChatTranscript({
          rawText: specStory,
          workspaceRoot: ws,
          redactor: { redactText: async () => { throw new Error('redactor crash'); } },
        }),
      /redactor crash/
    );

    const first = await importChatTranscript({
      rawText: specStory,
      sourceLabel: 'history.md',
      chatTitle: 'Token Parser History',
      workspaceRoot: ws,
      redactor,
    });
    assert.equal(first.importedCount, 2);
    assert.equal(first.skippedDuplicatesCount, 0);
    assert.equal(first.format, 'specstory');

    // Re-importing same transcript skips 100% duplicates cleanly
    const second = await importChatTranscript({
      rawText: specStory,
      sourceLabel: 'history.md',
      chatTitle: 'Token Parser History',
      workspaceRoot: ws,
      redactor,
    });
    assert.equal(second.importedCount, 0);
    assert.equal(second.skippedDuplicatesCount, 2);

    // Supports JSON conversation imports too
    const jsonImport = await importChatTranscript({
      rawText: JSON.stringify([
        { role: 'user', content: 'Inspect graph layout performance' },
        { role: 'assistant', content: 'Capped cluster iterations to 8 passes.' },
      ]),
      sourceLabel: 'export.json',
      workspaceRoot: ws,
      redactor,
    });
    assert.equal(jsonImport.importedCount, 1);

    const entries = await readEntries(ws);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].prompt.includes('ghp_1234567890'), false);
    assert.ok(entries[0].chat_thread_id);

    // Test appendExpectedOutcomeUpdate delta preservation under schema_version 1
    await appendExpectedOutcomeUpdate(ws, entries[0].entry_id, 'Must never store unredacted sk-proj-secret1234567890abcd token', {
      redactor,
    });
    const replayed = await readEntries(ws);
    const updated = replayed.find((e) => e.entry_id === entries[0].entry_id);
    assert.ok(updated.expected_outcome);
    assert.equal(updated.expected_outcome.includes('sk-proj-secret'), false);
    assert.equal(updated.schema_version, 1);
  } finally {
    await redactor.dispose();
    await fs.rm(ws, { recursive: true, force: true });
  }
});
