'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  formatBehaviorProfileMarkdown,
  learnUserBehaviors,
} = require('../src/core/behaviorLearner');
const { applyCompoundChanges, previewBehaviorAgentsSync } = require('../src/core/compounder');

test('learnUserBehaviors computes prompt sweet spot, friction habits, and peak window', () => {
  const entries = [
    {
      entry_id: 'b-1',
      timestamp: '2026-12-01T09:30:00+05:30',
      ide: 'antigravity',
      active_file: 'src/coreHub.js',
      prompt: 'fix',
      prompt_chars: 3,
      rating: 'failed',
      score: 20,
      flags: { vague: true, retry: true },
      diagnostics: { errors_added: 2 },
    },
    {
      entry_id: 'b-2',
      timestamp: '2026-12-01T10:15:00+05:30',
      ide: 'antigravity',
      active_file: 'src/coreHub.js',
      prompt: 'Refactor src/coreHub.js buildKnowledgeGraph to tag EXTRACTED edges strictly without altering existing node IDs and verify all tests.',
      prompt_chars: 138,
      rating: 'worked',
      score: 90,
      diagnostics: { errors_added: 0, errors_fixed: 2 },
    },
    {
      entry_id: 'b-3',
      timestamp: '2026-12-01T10:45:00+05:30',
      ide: 'antigravity',
      active_file: 'src/coreHub.js',
      prompt: 'Add unit tests in test/graphBuilder.test.js verifying shortestPath and blastRadius across multiple community clusters.',
      prompt_chars: 122,
      rating: 'worked',
      score: 88,
      diagnostics: { errors_added: 0 },
    },
  ];

  const profile = learnUserBehaviors({
    entries,
    graph: { godNodes: [{ path: 'src/coreHub.js' }] },
    gapReport: { gaps: [{ rootCauseCategory: 'CONTEXT_DROP_ACROSS_CHATS', entryId: 'b-1' }] },
  });

  assert.equal(profile.sufficientData, true);
  assert.equal(profile.promptSweetSpot.optimalMinChars, 120);
  assert.equal(profile.promptSweetSpot.avgScoreInSweetSpot, 89);
  assert.equal(profile.peakProductivity.bestIde, 'antigravity');
  assert.equal(profile.peakProductivity.bestHourLocal, 10);
  assert.ok(profile.frictionHabits.some((h) => h.habitId === 'habit-short-vague-prompts'));
  assert.ok(profile.frictionHabits.some((h) => h.habitId === 'habit-cross-chat-context-drop'));
  assert.ok(formatBehaviorProfileMarkdown(profile).includes('120–400 chars'));
});

test('previewBehaviorAgentsSync preserves external AGENTS.md content & CRLF and requires explicit trust + approval', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-beh-agents-'));
  try {
    const existingAgents = '# Team Manual Rules\r\nDo not delete.\r\n\r\n<!-- VIBELOG:START -->\r\nold\r\n<!-- VIBELOG:END -->\r\n\r\nFooter rule.\r\n';
    await fs.writeFile(path.join(ws, 'AGENTS.md'), existingAgents, 'utf8');

    const profile = learnUserBehaviors({
      entries: [
        { entry_id: 'x1', timestamp: '2026-12-01T10:00:00+05:30', prompt: 'short', flags: { vague: true }, score: 20 },
      ],
    });
    const preview = await previewBehaviorAgentsSync(ws, profile.workWithUserRules, []);
    assert.ok(preview.agentsDiff.includes('How to Work With This User'));

    await assert.rejects(
      () => applyCompoundChanges(ws, preview, { approved: false, isTrusted: true }),
      /approval/i
    );
    await assert.rejects(
      () => applyCompoundChanges(ws, preview, { approved: true, isTrusted: false }),
      /untrusted/i
    );

    const applied = await applyCompoundChanges(ws, preview, { approved: true, isTrusted: true });
    assert.equal(applied.written, true);
    const finalAgents = await fs.readFile(path.join(ws, 'AGENTS.md'), 'utf8');
    assert.ok(finalAgents.includes('# Team Manual Rules\r\nDo not delete.'));
    assert.ok(finalAgents.includes('Footer rule.\r\n'));
    assert.ok(finalAgents.includes('How to Work With This User'));
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});
