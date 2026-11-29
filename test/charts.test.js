'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('../src/core/analyzer');
const {
  renderAllCharts,
  renderBeforeAfterChart,
  renderDailyScoreChart,
  renderErrorDeltaHistogramChart,
  renderHourIdeHeatmapChart,
  renderParetoChart,
  renderWaterfallChart,
} = require('../src/core/charts');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { generateSeedEntries } = require('../src/core/seed');

const GOLDEN_FILES = {
  dailyScore: 'daily-score.svg',
  beforeAfter: 'before-after.svg',
  waterfall: 'waterfall.svg',
  pareto: 'pareto.svg',
  errorDeltaHistogram: 'error-delta-histogram.svg',
  hourIdeHeatmap: 'hour-ide-heatmap.svg',
};

function assertValidSafeSvg(svg, name) {
  assert.ok(svg.startsWith('<svg '), `${name} must start with <svg`);
  assert.ok(svg.endsWith('</svg>'), `${name} must end with </svg>`);
  assert.equal(/\bNaN\b/.test(svg), false, `${name} must not contain NaN`);
  assert.equal(/\bundefined\b/.test(svg), false, `${name} must not contain undefined`);
  const withoutXmlns = svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
  assert.equal(/https?:\/\//i.test(withoutXmlns), false, `${name} must not contain external URLs`);
  assert.equal(/var\(--vscode-/.test(svg), false, `${name} must not depend on CSS vars`);
  assert.equal(/<script/i.test(svg), false, `${name} must not contain script tags`);
}

test('charts handle 0-entry and 1-entry logs cleanly without NaN coordinates', () => {
  const emptyAnalysis = analyzeEntries([], DEFAULT_CONFIG);
  const emptyCharts = renderAllCharts(emptyAnalysis);
  for (const [key, svg] of Object.entries(emptyCharts)) {
    assertValidSafeSvg(svg, `empty-${key}`);
  }

  const singleAnalysis = analyzeEntries(
    [
      {
        entry_id: 'only-1',
        timestamp: '2026-11-28T14:00:00+05:30',
        ide: 'vscode',
        prompt: 'Single valid prompt above thirty characters',
        rating: 'worked',
        diagnostics: { errors_fixed: 1, errors_added: 0, error_codes_added: [] },
      },
    ],
    DEFAULT_CONFIG
  );
  const singleCharts = renderAllCharts(singleAnalysis);
  for (const [key, svg] of Object.entries(singleCharts)) {
    assertValidSafeSvg(svg, `single-${key}`);
  }
  assert.ok(singleCharts.dailyScore.includes('<circle '));
  assert.ok(singleCharts.beforeAfter.includes('Correlational comparison (not causal)'));
  assert.ok(singleCharts.beforeAfter.includes('Insufficient data'));
});

test('charts XML-escape malicious error codes, tags, and labels', () => {
  const xssCode = '<script>alert("xss")</script>&\'';
  const analysis = analyzeEntries(
    [
      {
        entry_id: 'xss-1',
        timestamp: '2026-11-28T10:00:00+05:30',
        ide: null,
        prompt: 'Trigger XSS payload test across charts cleanly',
        rating: 'failed',
        diagnostics: {
          errors_fixed: 0,
          errors_added: 1,
          error_codes_added: [xssCode],
        },
        tags: [xssCode],
      },
    ],
    DEFAULT_CONFIG
  );

  const charts = renderAllCharts(analysis);
  for (const [key, svg] of Object.entries(charts)) {
    assertValidSafeSvg(svg, `xss-${key}`);
    assert.equal(svg.includes('<script>'), false, `${key} leaked unescaped <script>`);
  }
  assert.ok(charts.pareto.includes('&lt;script&gt;'));
});

test('daily score chart breaks <path> across empty gap days and supports all three themes', () => {
  const seed = generateSeedEntries();
  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });

  for (const theme of ['light-editorial', 'ide-sync', 'print-ready']) {
    const charts = renderAllCharts(analysis, { theme });
    for (const [key, svg] of Object.entries(charts)) {
      assertValidSafeSvg(svg, `${theme}-${key}`);
    }
    // Seed has two empty days (Nov 18 & Nov 24) creating 3 contiguous runs -> 3 daily <path> + 3 MA7 <path> = 6 <path> elements
    const pathMatches = charts.dailyScore.match(/<path /g) || [];
    assert.equal(
      pathMatches.length,
      6,
      `Expected 6 segmented <path> elements across 3 active stretches in ${theme}, got ${pathMatches.length}`
    );
    assert.ok(charts.dailyScore.includes('LESSONS.md'));
    assert.ok(charts.beforeAfter.includes('Correlational comparison (not causal)'));
  }
});

test('golden SVG snapshots match deterministic seed outputs byte-for-byte', async () => {
  const seed = generateSeedEntries();
  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  const charts = renderAllCharts(analysis, { theme: 'light-editorial' });

  const goldenDir = path.join(__dirname, 'golden');
  for (const [key, filename] of Object.entries(GOLDEN_FILES)) {
    const expected = (await fs.readFile(path.join(goldenDir, filename), 'utf8')).replace(/\r\n/g, '\n');
    const actual = charts[key].replace(/\r\n/g, '\n');
    assert.equal(actual, expected, `Golden SVG mismatch for ${filename}`);
  }
});

test('individual chart exports produce deterministic outputs identical to renderAllCharts', () => {
  const seed = generateSeedEntries();
  const analysis = analyzeEntries(seed, DEFAULT_CONFIG, { referenceDateKey: '2026-11-28' });
  const all = renderAllCharts(analysis, { theme: 'light-editorial' });

  assert.equal(renderDailyScoreChart(analysis), all.dailyScore);
  assert.equal(renderBeforeAfterChart(analysis), all.beforeAfter);
  assert.equal(renderWaterfallChart(analysis), all.waterfall);
  assert.equal(renderParetoChart(analysis), all.pareto);
  assert.equal(renderErrorDeltaHistogramChart(analysis), all.errorDeltaHistogram);
  assert.equal(renderHourIdeHeatmapChart(analysis), all.hourIdeHeatmap);
});

test('waterfall.svg renders cleanly when clamp_adjustment is non-zero (positive and negative)', () => {
  // Positive clamp_adjustment: failed(20) - 30 added errors = -10 -> clamped to 0 (+10.0)
  const posClampAnalysis = analyzeEntries(
    [
      {
        entry_id: 'clamp-pos',
        timestamp: '2026-11-28T10:00:00+05:30',
        prompt: 'Test positive clamp adjustment rendering cleanly',
        rating: 'failed',
        diagnostics: { errors_fixed: 0, errors_added: 10, error_codes_added: ['E1'] },
      },
    ],
    DEFAULT_CONFIG
  );
  const posSvg = renderWaterfallChart(posClampAnalysis);
  assertValidSafeSvg(posSvg, 'waterfall-positive-clamp');
  assert.ok(posSvg.includes('+10.0'));
  assert.ok(posSvg.includes('Clamp'));

  // Negative clamp_adjustment: custom worked=90 + 16 fixed = 106 -> clamped to 100 (-6.0)
  const negClampConfig = {
    ...DEFAULT_CONFIG,
    scoring: { ...DEFAULT_CONFIG.scoring, worked: 90 },
  };
  const negClampAnalysis = analyzeEntries(
    [
      {
        entry_id: 'clamp-neg',
        timestamp: '2026-11-28T11:00:00+05:30',
        prompt: 'Test negative clamp adjustment rendering cleanly',
        rating: 'worked',
        diagnostics: { errors_fixed: 8, errors_added: 0, error_codes_added: [] },
      },
    ],
    negClampConfig
  );
  const negSvg = renderWaterfallChart(negClampAnalysis);
  assertValidSafeSvg(negSvg, 'waterfall-negative-clamp');
  assert.ok(negSvg.includes('-6.0'));
  assert.ok(negSvg.includes('Clamp'));
});
