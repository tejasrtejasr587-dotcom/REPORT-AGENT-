'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_CONFIG } = require('../src/core/config');
const {
  buildTelemetryCsv,
  exportReportBundle,
  formatCsvCell,
  neutralizeFormulaString,
  saveSingleChartAsset,
} = require('../src/core/export');
const { PNG_MAGIC } = require('../src/core/media');
const { generateSeedEntries } = require('../src/core/seed');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

function makeValidPngBuffer(extraBytes = 16) {
  return Buffer.concat([PNG_MAGIC, Buffer.alloc(extraBytes, 0x42)]);
}

test('CSV neutralization prefixes single quote on formula triggers (ignoring leading spaces) and keeps raw numbers', () => {
  for (const dangerous of [
    '=CMD()',
    '+1+1',
    '-2+3',
    '@SUM(A1)',
    '\t=1+1',
    '\r=1+1',
    '   =HYPERLINK("http://evil")',
    '  -something',
  ]) {
    const out = neutralizeFormulaString(dangerous);
    assert.equal(out.startsWith("'"), true, `Expected leading quote for: ${JSON.stringify(dangerous)}`);
  }

  // Null / undefined must serialize as empty cell (never "null")
  assert.equal(formatCsvCell(null, false), '');
  assert.equal(formatCsvCell(undefined, false), '');
  assert.equal(formatCsvCell(null, true), '');

  // Numeric columns keep raw numbers including negative numbers
  assert.equal(formatCsvCell(-7, true), '-7');
  assert.equal(formatCsvCell(85, true), '85');

  // RFC 4180 quoting for commas, quotes, and newlines
  const csv = buildTelemetryCsv([
    {
      entry_id: 'csv-1',
      timestamp: '2026-11-28T10:00:00+05:30',
      event_type: 'session_end',
      ide: null,
      model: null,
      workspace_name: 'repo, "one"',
      active_file: 'src/a.js',
      language: 'javascript',
      git: { branch: 'main', lines_added: 10, lines_removed: -3 },
      diagnostics: { errors_fixed: 2, errors_added: 1, error_codes_added: ['TS2322'] },
      rating: 'worked',
      score: 81,
      duration_sec: 120,
      prompt_chars: 14,
      output_chars: 9,
      flags: { vague: true, retry: false },
      retry_chain_id: null,
      tags: ['=evil', '  +plus'],
      lesson_version: null,
      screenshot_paths: [],
      prompt: '=SUM(1,2)\n"line2"',
      output: '@ok',
    },
  ]);

  assert.ok(csv.endsWith('\r\n'));
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 3); // header + 1 CRLF-delimited row (with embedded \n inside quotes) + trailing empty
  assert.equal(csv.includes('"null"'), false);
  assert.equal(csv.includes(',null,'), false);
  assert.ok(csv.includes('"repo, ""one"""'));
  assert.ok(csv.includes("'=evil;   +plus"));
  assert.ok(csv.includes('"\'=SUM(1,2)\n""line2"""'));
  assert.ok(csv.includes("'@ok"));
  // Numeric columns remain unquoted raw numbers (including -3 in lines_removed)
  assert.ok(csv.includes(',81,120,2,1,TS2322,10,-3,14,9,'));
});

test('exportReportBundle creates timestamped folder with md, json, csv, 6 svgs, pngs, and collision suffix', async () => {
  const ws = await createTempWorkspace();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 0);
  const seed = generateSeedEntries();

  try {
    const validPng = makeValidPngBuffer();
    const res1 = await exportReportBundle(ws, seed, DEFAULT_CONFIG, {
      clock,
      referenceDateKey: '2026-11-28',
      pngAssets: {
        dailyScore: validPng,
        'before-after': validPng,
        waterfall: validPng,
        pareto: validPng,
        'error-delta-histogram': validPng,
        'hour-ide-heatmap': validPng,
        'full-report': validPng,
      },
    });

    assert.ok(res1.bundleDir.includes(path.join('.vibelog', 'exports')));
    assert.deepEqual(res1.writtenFiles, [
      'before-after.png',
      'before-after.svg',
      'daily-score.png',
      'daily-score.svg',
      'error-delta-histogram.png',
      'error-delta-histogram.svg',
      'full-report.png',
      'hour-ide-heatmap.png',
      'hour-ide-heatmap.svg',
      'pareto.png',
      'pareto.svg',
      'report.md',
      'summary.txt',
      'telemetry.csv',
      'telemetry.json',
      'waterfall.png',
      'waterfall.svg',
    ]);

    const reportMd = await fs.readFile(path.join(res1.bundleDir, 'report.md'), 'utf8');
    assert.ok(reportMd.includes('Correlational — Not Causal'));
    assert.ok(reportMd.includes('[full-report.png](full-report.png)'));

    const parsedJson = JSON.parse(
      await fs.readFile(path.join(res1.bundleDir, 'telemetry.json'), 'utf8')
    );
    assert.equal(parsedJson.entries.length, 30);

    // Same-second second export gets collision-safe -1 directory
    const res2 = await exportReportBundle(ws, seed, DEFAULT_CONFIG, { clock });
    assert.notEqual(res2.bundleDir, res1.bundleDir);
    assert.ok(res2.bundleDir.endsWith('-1'));
    assert.equal(res2.exportedPngFiles.length, 0);
  } finally {
    await removeTempDir(ws);
  }
});

test('exportReportBundle and saveSingleChartAsset reject disallowed chart names and invalid PNG bytes', async () => {
  const ws = await createTempWorkspace();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 0);
  try {
    await assert.rejects(
      () =>
        exportReportBundle(ws, [], DEFAULT_CONFIG, {
          clock,
          pngAssets: { '../../evil': makeValidPngBuffer() },
        }),
      /Unsupported chart name/
    );

    await assert.rejects(
      () =>
        saveSingleChartAsset(
          ws,
          { chartName: '../outside', format: 'png', data: makeValidPngBuffer() },
          clock
        ),
      /Unsupported chart name/
    );

    await assert.rejects(
      () =>
        saveSingleChartAsset(
          ws,
          { chartName: 'daily-score', format: 'png', data: Buffer.from('not-a-png') },
          clock
        ),
      /Invalid PNG signature/
    );

    const saved = await saveSingleChartAsset(
      ws,
      { chartName: 'full-report', format: 'png', data: makeValidPngBuffer() },
      clock
    );
    assert.ok(saved.fileName.startsWith('full-report-'));
    assert.ok((await fs.readFile(saved.fullPath)).subarray(0, 8).equals(PNG_MAGIC));
  } finally {
    await removeTempDir(ws);
  }
});
