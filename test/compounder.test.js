'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  MANAGED_END,
  MANAGED_START,
  applyCompoundChanges,
  previewCompoundChanges,
  readActiveLessonVersion,
  spliceManagedAgentsBlock,
} = require('../src/core/compounder');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { createRedactor } = require('../src/core/redactor');
const { generateSeedEntries } = require('../src/core/seed');
const { appendEntry, readEntries } = require('../src/core/telemetry');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('compounder requires approval and trust, generates deterministic lesson_version, and stamps new sessions', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-29T08:45:00+05:30', 1000);
  const seed = generateSeedEntries();

  try {
    const p1 = await previewCompoundChanges(ws, seed, DEFAULT_CONFIG);
    const p2 = await previewCompoundChanges(ws, seed, DEFAULT_CONFIG);
    assert.equal(p1.lessonVersion, p2.lessonVersion);
    assert.ok(p1.lessonVersion.startsWith('vibelog-lesson-'));

    // Refuses write without explicit approval or in untrusted workspace
    await assert.rejects(
      () => applyCompoundChanges(ws, p1, { approved: false, isTrusted: true }),
      /Explicit user approval is required/
    );
    await assert.rejects(
      () => applyCompoundChanges(ws, p1, { approved: true, isTrusted: false }),
      /untrusted workspace/
    );

    const applied = await applyCompoundChanges(ws, p1, { approved: true, isTrusted: true });
    assert.equal(applied.written, true);
    assert.equal(await readActiveLessonVersion(ws), p1.lessonVersion);

    // New session automatically picks up stamped lesson_version
    await appendEntry(
      ws,
      {
        entry_id: 'post-compound-1',
        event_type: 'session_end',
        ide: 'vscode',
        prompt: 'Verify automatic lesson_version stamping on new sessions',
        output: 'Stamped cleanly',
        rating: 'worked',
        score: 80,
      },
      { redactor, clock }
    );
    const entries = await readEntries(ws);
    assert.equal(entries[0].lesson_version, p1.lessonVersion);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('AGENTS.md managed block preserves external content and CRLF endings byte-for-byte, and fails safely on malformed markers', async () => {
  const ws = await createTempWorkspace();
  const seed = generateSeedEntries();

  try {
    const agentsPath = path.join(ws, 'AGENTS.md');
    const prefix = '# Team Repo Rules\r\n\r\nKeep commits small.\r\n';
    const suffix = '\r\n## Manual Footer\r\nDo not edit manually.\r\n';
    const initial = `${prefix}${MANAGED_START}\r\nold rules\r\n${MANAGED_END}${suffix}`;
    await fs.writeFile(agentsPath, initial, 'utf8');

    const preview = await previewCompoundChanges(ws, seed, DEFAULT_CONFIG);
    assert.ok(preview.agentsDiff.includes('--- a/AGENTS.md'));
    await applyCompoundChanges(ws, preview, { approved: true, isTrusted: true });

    const updated = await fs.readFile(agentsPath, 'utf8');
    assert.ok(updated.startsWith(prefix), 'Content & CRLF before START must stay identical');
    assert.ok(updated.endsWith(suffix), 'Content & CRLF after END must stay identical');
    assert.ok(updated.includes(preview.lessonVersion));
    assert.equal(updated.includes('old rules'), false);

    // Malformed marker cases must throw without modifying AGENTS.md
    for (const badDoc of [
      `# Header\n${MANAGED_START}\nmissing end\n`,
      `# Header\n${MANAGED_END}\nmissing start\n`,
      `# Header\n${MANAGED_END}\nreversed\n${MANAGED_START}\n`,
      `# Header\n${MANAGED_START}\n${MANAGED_END}\n${MANAGED_START}\n${MANAGED_END}\n`,
    ]) {
      assert.throws(() => spliceManagedAgentsBlock(badDoc, `${MANAGED_START}\nx\n${MANAGED_END}`), /Malformed AGENTS\.md/);

      await fs.writeFile(agentsPath, badDoc, 'utf8');
      await assert.rejects(
        () => previewCompoundChanges(ws, seed, DEFAULT_CONFIG),
        /Malformed AGENTS\.md/
      );
      // File remains untouched byte-for-byte
      assert.equal(await fs.readFile(agentsPath, 'utf8'), badDoc);
    }
  } finally {
    await removeTempDir(ws);
  }
});
