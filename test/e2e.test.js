'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('../src/core/analyzer');
const { renderAllCharts } = require('../src/core/charts');
const { SUPPORTED_QUESTIONS, askCoach } = require('../src/core/coach');
const {
  applyCompoundChanges,
  previewCompoundChanges,
  readActiveLessonVersion,
} = require('../src/core/compounder');
const { resolveConfig } = require('../src/core/config');
const { exportReportBundle } = require('../src/core/export');
const { PNG_MAGIC } = require('../src/core/media');
const { createRedactor } = require('../src/core/redactor');
const { generateSeedEntries } = require('../src/core/seed');
const { appendEntry, readEntries } = require('../src/core/telemetry');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('end-to-end pipeline: seed -> telemetry -> replay -> analyze -> charts -> export -> coach -> compounder -> stamped new session', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-29T09:00:00+05:30', 1000);

  try {
    // Verify package.json has zero runtime or dev external dependencies
    const pkg = JSON.parse(
      await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8')
    );
    assert.deepEqual(pkg.dependencies || {}, {});
    assert.deepEqual(pkg.devDependencies || {}, {});

    // Verify zero vscode imports across all src/core/*.js files
    const coreDir = path.join(__dirname, '..', 'src', 'core');
    const coreFiles = await fs.readdir(coreDir);
    for (const file of coreFiles) {
      if (!file.endsWith('.js')) continue;
      const src = await fs.readFile(path.join(coreDir, file), 'utf8');
      assert.equal(
        /require\(['"]vscode['"]\)|from\s+['"]vscode['"]/.test(src),
        false,
        `${file} must not import vscode`
      );
    }

    const { config, capabilities } = resolveConfig({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: {},
    });
    assert.equal(capabilities.trusted, true);

    // 1. Write 30-entry / 14-day seed dataset through locked telemetry + redactor
    const seed = generateSeedEntries();
    for (const entry of seed) {
      await appendEntry(ws, entry, { redactor, clock });
    }

    // 2. Replay from authoritative telemetry.jsonl
    const replayed = await readEntries(ws);
    assert.equal(replayed.length, 30);

    // 3. Analyze & render all 6 pure SVG charts
    const analysis = analyzeEntries(replayed, config, { referenceDateKey: '2026-11-28' });
    const charts = renderAllCharts(analysis, { theme: config.ui.theme });
    assert.equal(Object.keys(charts).length, 6);

    // 4. Export folder report bundle with SVGs + simulated 2x PNG buffers
    const validPng = Buffer.concat([PNG_MAGIC, Buffer.from('IHDR')]);
    const bundle = await exportReportBundle(ws, replayed, config, {
      clock,
      referenceDateKey: '2026-11-28',
      pngAssets: {
        'daily-score': validPng,
        'before-after': validPng,
        waterfall: validPng,
        pareto: validPng,
        'error-delta-histogram': validPng,
        'hour-ide-heatmap': validPng,
        'full-report': validPng,
      },
    });
    assert.equal(bundle.writtenFiles.length, 17);
    assert.ok(bundle.writtenFiles.includes('summary.txt'));
    const csvText = await fs.readFile(path.join(bundle.bundleDir, 'telemetry.csv'), 'utf8');
    assert.ok(csvText.includes('seed-01'));

    // 5. Query deterministic Coach across all supported questions
    for (const q of SUPPORTED_QUESTIONS) {
      const coachRes = askCoach(q, replayed, config, { referenceDateKey: '2026-11-28' });
      assert.equal(coachRes.status, 'answered');
      assert.ok(coachRes.claims.length > 0);
      for (const claim of coachRes.claims) {
        assert.ok(claim.cited_entry_ids.length > 0);
      }
    }

    // 6. Compound lessons into .vibelog/LESSONS.md and AGENTS.md managed block
    const preview = await previewCompoundChanges(ws, replayed, config, {
      referenceDateKey: '2026-11-28',
    });
    assert.ok(preview.lessonVersion.startsWith('vibelog-lesson-'));
    await applyCompoundChanges(ws, preview, { approved: true, isTrusted: true });

    const activeVersion = await readActiveLessonVersion(ws);
    assert.equal(activeVersion, preview.lessonVersion);

    // 7. New session automatically picks up the compounded lesson_version
    const newEntry = await appendEntry(
      ws,
      {
        entry_id: 'e2e-post-lesson',
        event_type: 'session_end',
        ide: 'antigravity',
        model: null,
        prompt: 'Verify end-to-end lesson version stamping after compounding',
        output: 'Everything verified',
        rating: 'worked',
        score: 80,
      },
      { redactor, clock }
    );
    assert.equal(newEntry.lesson_version, preview.lessonVersion);

    const finalEntries = await readEntries(ws);
    assert.equal(finalEntries.length, 31);
    assert.equal(finalEntries[30].lesson_version, preview.lessonVersion);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});
