'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeEntries } = require('../src/core/analyzer');
const { renderAllCharts } = require('../src/core/charts');
const { DEFAULT_CONFIG, resolveConfig } = require('../src/core/config');
const { generateSeedEntries } = require('../src/core/seed');
const {
  ALLOWED_DENSITIES,
  THEME_REGISTRY,
  THEME_SWATCHES,
  buildThemeCssVarsBlock,
  getContrastRatio,
  isValidHexColor,
  normalizeCustomAccentHex,
  pickAccessibleInk,
  resolveTheme,
} = require('../src/core/themes');

const SIGNATURE_IDS = [
  'obsidian-teal',
  'warm-terracotta',
  'matcha-ink',
  'midnight-rose',
  'light-editorial',
];

test('themes: 5 signature palettes plus preserved themes pass WCAG AA contrast & token completeness', () => {
  const requiredTokens = [
    'bg',
    'card',
    'border',
    'text',
    'muted',
    'grid',
    'primary',
    'primaryInk',
    'primaryText',
    'secondary',
    'positive',
    'negative',
    'neutral',
    'warning',
    'fontSans',
    'fontSerif',
  ];

  assert.equal(THEME_SWATCHES.filter((s) => s.signature).length, 5);

  for (const id of [...SIGNATURE_IDS, 'ide-sync', 'print-ready']) {
    assert.ok(THEME_REGISTRY[id], `Missing theme ${id}`);
    const t = resolveTheme(id);
    for (const key of requiredTokens) {
      assert.ok(typeof t[key] === 'string' && t[key].length > 0, `${id} missing token ${key}`);
    }
    // Primary text vs bg and card must satisfy >= 4.5:1 WCAG AA
    assert.ok(
      getContrastRatio(t.text, t.bg) >= 4.5,
      `${id} text/bg contrast < 4.5 (${getContrastRatio(t.text, t.bg).toFixed(2)})`
    );
    assert.ok(
      getContrastRatio(t.text, t.card) >= 4.5,
      `${id} text/card contrast < 4.5 (${getContrastRatio(t.text, t.card).toFixed(2)})`
    );
    assert.ok(
      getContrastRatio(t.muted, t.bg) >= 4.5,
      `${id} muted/bg contrast < 4.5 (${getContrastRatio(t.muted, t.bg).toFixed(2)})`
    );
    assert.ok(
      getContrastRatio(t.muted, t.card) >= 4.5,
      `${id} muted/card contrast < 4.5 (${getContrastRatio(t.muted, t.card).toFixed(2)})`
    );
    assert.ok(
      getContrastRatio(t.primaryInk, t.primary) >= 4.5,
      `${id} primaryInk/primary contrast < 4.5 (${getContrastRatio(t.primaryInk, t.primary).toFixed(2)})`
    );
  }
});

test('themes: customAccentHex strictly accepts #RRGGBB and rejects XSS / CSS injection payloads', () => {
  assert.equal(isValidHexColor('#14F1D9'), true);
  assert.equal(isValidHexColor('#abcdef'), true);
  assert.equal(normalizeCustomAccentHex('#14f1d9'), '#14F1D9');
  assert.equal(normalizeCustomAccentHex(''), '');
  assert.equal(normalizeCustomAccentHex('   '), '');

  for (const bad of [
    '#123',
    '#12345G',
    '14F1D9',
    'red; background:url(javascript:alert(1))',
    '#112233; --evil:1',
    'rgb(20, 241, 217)',
    '<script>alert(1)</script>',
  ]) {
    assert.equal(isValidHexColor(bad), false, `Should reject ${bad}`);
    assert.equal(normalizeCustomAccentHex(bad), null, `Should return null for ${bad}`);
  }

  // config.js rejects invalid customAccentHex and falls back cleanly
  const badCfg = resolveConfig({
    isTrusted: true,
    userSettings: {
      ui: {
        theme: 'obsidian-teal',
        customAccentHex: '#112233;color:red',
        density: 'ultra-dense',
      },
    },
  });
  assert.equal(badCfg.config.ui.theme, 'obsidian-teal');
  assert.equal(badCfg.config.ui.customAccentHex, '');
  assert.equal(badCfg.config.ui.density, 'comfortable');
  assert.ok(badCfg.warnings.length >= 2);
});

test('themes: pickAccessibleInk guarantees >= 4.5:1 across bright & dark custom accents and density tokens', () => {
  for (const hex of ['#FFFFFF', '#000000', '#14F1D9', '#F472B6', '#C8553D', '#FBBF24', '#2D6A4F']) {
    const ink = pickAccessibleInk(hex);
    assert.ok(getContrastRatio(ink, hex) >= 4.5, `Low contrast on ${hex} with ${ink}`);
  }

  assert.deepEqual(Array.from(ALLOWED_DENSITIES), ['comfortable', 'compact']);
  const compact = resolveTheme('midnight-rose', {
    customAccentHex: '#38BDF8',
    density: 'compact',
  });
  assert.equal(compact.primary, '#38BDF8');
  assert.equal(compact.density, 'compact');
  assert.equal(compact.cssVars['--vl-card-pad'], '10px');
  assert.ok(buildThemeCssVarsBlock(compact).includes('--vl-primary: #38BDF8;'));
});

test('charts: all 5 signature themes and customAccentHex render clean valid SVGs without NaN', () => {
  const analysis = analyzeEntries(generateSeedEntries(), DEFAULT_CONFIG, {
    referenceDateKey: '2026-11-28',
  });

  for (const theme of SIGNATURE_IDS) {
    const charts = renderAllCharts(analysis, { theme, customAccentHex: '#38BDF8' });
    assert.equal(Object.keys(charts).length, 6);
    for (const [k, svg] of Object.entries(charts)) {
      assert.ok(svg.startsWith('<svg '), `${theme}-${k} invalid start`);
      assert.ok(svg.endsWith('</svg>'), `${theme}-${k} invalid end`);
      assert.equal(/\bNaN\b|\bundefined\b/.test(svg), false, `${theme}-${k} had NaN/undefined`);
    }
    assert.ok(charts.dailyScore.includes('#38BDF8'));
  }
});
