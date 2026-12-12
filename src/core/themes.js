'use strict';

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const FONT_SANS = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const FONT_SERIF = 'Georgia, "Times New Roman", serif';

const DARK_CONTRAST_INK = '#04060A';
const LIGHT_CONTRAST_INK = '#FFFFFF';

const ALLOWED_DENSITIES = new Set(['comfortable', 'compact']);

const DENSITY_TOKENS = Object.freeze({
  comfortable: Object.freeze({
    id: 'comfortable',
    label: 'Comfortable',
    bodyPad: '20px',
    cardPad: '14px',
    gap: '16px',
    rowPad: '8px',
    radius: '8px',
  }),
  compact: Object.freeze({
    id: 'compact',
    label: 'Compact',
    bodyPad: '14px',
    cardPad: '10px',
    gap: '10px',
    rowPad: '5px',
    radius: '6px',
  }),
});

/**
 * Legacy chart themes preserved byte-for-byte for golden SVG test parity.
 */
const LEGACY_CHART_THEMES = Object.freeze({
  'light-editorial': Object.freeze({
    bg: '#FAF8F5',
    card: '#FFFFFF',
    border: '#E4DFD5',
    text: '#1F2421',
    muted: '#666A65',
    grid: '#ECE7DD',
    primary: '#2D6A4F',
    secondary: '#3B5B8C',
    positive: '#2D6A4F',
    negative: '#C44536',
    neutral: '#8C918A',
    warning: '#C97A16',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'ide-sync': Object.freeze({
    bg: '#1E1E1E',
    card: '#252526',
    border: '#3C3C3C',
    text: '#E6E6E6',
    muted: '#A0A0A0',
    grid: '#333333',
    primary: '#4EC9B0',
    secondary: '#569CD6',
    positive: '#6A9955',
    negative: '#F48771',
    neutral: '#858585',
    warning: '#CCA700',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'print-ready': Object.freeze({
    bg: '#FFFFFF',
    card: '#FFFFFF',
    border: '#222222',
    text: '#000000',
    muted: '#4A4A4A',
    grid: '#DCDCDC',
    primary: '#111111',
    secondary: '#555555',
    positive: '#222222',
    negative: '#777777',
    neutral: '#AAAAAA',
    warning: '#444444',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
});

/**
 * Full theme registry: 5 signature palettes + preserved legacy palettes.
 */
const THEME_REGISTRY = Object.freeze({
  'obsidian-teal': Object.freeze({
    id: 'obsidian-teal',
    label: 'Obsidian Teal',
    description: 'Deep obsidian canvas with high-contrast electric teal and indigo.',
    signature: true,
    isDark: true,
    bg: '#0B1220',
    card: '#131C2E',
    border: '#26334D',
    text: '#F1F5F9',
    muted: '#94A3B8',
    grid: '#1E293B',
    primary: '#14F1D9',
    secondary: '#6366F1',
    positive: '#14F1D9',
    negative: '#FB7185',
    neutral: '#64748B',
    warning: '#FBBF24',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'warm-terracotta': Object.freeze({
    id: 'warm-terracotta',
    label: 'Warm Terracotta',
    description: 'Sunbaked cream paper with rich terracotta clay and slate ink.',
    signature: true,
    isDark: false,
    bg: '#FAF6F0',
    card: '#FFFFFF',
    border: '#E5DDD0',
    text: '#2B3A42',
    muted: '#5E6B73',
    grid: '#EFE8DC',
    primary: '#C8553D',
    secondary: '#2B3A42',
    positive: '#2A6F4E',
    negative: '#B83B28',
    neutral: '#7B858C',
    warning: '#B45309',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'matcha-ink': Object.freeze({
    id: 'matcha-ink',
    label: 'Matcha Ink',
    description: 'Calm botanical mist paired with ceremonial matcha green and amber.',
    signature: true,
    isDark: false,
    bg: '#F3F7F2',
    card: '#FFFFFF',
    border: '#D4E2D4',
    text: '#1B2A22',
    muted: '#4E6156',
    grid: '#E4EDE3',
    primary: '#2D6A4F',
    secondary: '#1E4D6B',
    positive: '#2D6A4F',
    negative: '#B91C1C',
    neutral: '#6B7D73',
    warning: '#D97706',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'midnight-rose': Object.freeze({
    id: 'midnight-rose',
    label: 'Midnight Rose',
    description: 'Velvet plum night mode with rose-petal magenta and gold highlights.',
    signature: true,
    isDark: true,
    bg: '#14111B',
    card: '#1D1827',
    border: '#322944',
    text: '#F5F3FF',
    muted: '#A99FC2',
    grid: '#282038',
    primary: '#F472B6',
    secondary: '#FBBF24',
    positive: '#34D399',
    negative: '#FB7185',
    neutral: '#8B80A6',
    warning: '#FBBF24',
    fontSans: FONT_SANS,
    fontSerif: FONT_SERIF,
  }),
  'light-editorial': Object.freeze({
    id: 'light-editorial',
    label: 'Light Editorial',
    description: 'Classic warm editorial broadsheet with forest green and navy.',
    signature: true,
    isDark: false,
    ...LEGACY_CHART_THEMES['light-editorial'],
  }),
  'ide-sync': Object.freeze({
    id: 'ide-sync',
    label: 'IDE Sync',
    description: 'Classic dark editor surfaces matched to VS Code syntax hues.',
    signature: false,
    isDark: true,
    ...LEGACY_CHART_THEMES['ide-sync'],
  }),
  'print-ready': Object.freeze({
    id: 'print-ready',
    label: 'Print-Ready',
    description: 'High-contrast monochrome palette tuned for clean PDF/printouts.',
    signature: false,
    isDark: false,
    ...LEGACY_CHART_THEMES['print-ready'],
  }),
});

const ALLOWED_THEMES = new Set([
  'obsidian-teal',
  'warm-terracotta',
  'matcha-ink',
  'midnight-rose',
  'light-editorial',
  'ide-sync',
  'dark-slate',
  'print-ready',
]);

const THEME_SWATCHES = Object.freeze(
  Object.values(THEME_REGISTRY).map((t) =>
    Object.freeze({
      id: t.id,
      label: t.label,
      description: t.description,
      signature: t.signature,
      isDark: t.isDark,
      bg: t.bg,
      card: t.card,
      primary: t.primary,
      secondary: t.secondary,
      text: t.text,
    })
  )
);

function isValidHexColor(value) {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim());
}

function normalizeCustomAccentHex(value) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return '';
  }
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

function parseHexRgb(hex) {
  if (!isValidHexColor(hex)) {
    return null;
  }
  const clean = hex.trim().slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function channelToLinear(channel255) {
  const srgb = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

/**
 * Computes WCAG 2.1 relative luminance for a 6-digit hex color.
 *
 * @param {string} hex
 * @returns {number}
 */
function getRelativeLuminance(hex) {
  const rgb = parseHexRgb(hex);
  if (!rgb) {
    return 0;
  }
  return (
    0.2126 * channelToLinear(rgb.r) +
    0.7152 * channelToLinear(rgb.g) +
    0.0722 * channelToLinear(rgb.b)
  );
}

/**
 * Computes WCAG 2.1 contrast ratio (`1..21`) between two `#RRGGBB` colors.
 *
 * @param {string} hexA
 * @param {string} hexB
 * @returns {number}
 */
function getContrastRatio(hexA, hexB) {
  const lumA = getRelativeLuminance(hexA);
  const lumB = getRelativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Picks `#04060A` or `#FFFFFF` for guaranteed >= 4.5:1 WCAG AA contrast
 * over any valid `#RRGGBB` background.
 *
 * @param {string} bgHex
 * @returns {'#04060A' | '#FFFFFF'}
 */
function pickAccessibleInk(bgHex) {
  const darkContrast = getContrastRatio(bgHex, DARK_CONTRAST_INK);
  const lightContrast = getContrastRatio(bgHex, LIGHT_CONTRAST_INK);
  return darkContrast >= lightContrast ? DARK_CONTRAST_INK : LIGHT_CONTRAST_INK;
}

function normalizeThemeId(themeName) {
  if (themeName === 'dark-slate') {
    return 'obsidian-teal';
  }
  if (typeof themeName === 'string' && Object.prototype.hasOwnProperty.call(THEME_REGISTRY, themeName)) {
    return themeName;
  }
  return 'light-editorial';
}

function resolveDensity(density) {
  return density === 'compact' ? 'compact' : 'comfortable';
}

/**
 * Resolves full theme tokens, optional validated `customAccentHex` override,
 * density metrics, and CSS custom property map.
 *
 * @param {string} [themeName='light-editorial']
 * @param {{ customAccentHex?: string, density?: 'comfortable' | 'compact' }} [options]
 */
function resolveTheme(themeName = 'light-editorial', options = {}) {
  const id = normalizeThemeId(themeName);
  const base = THEME_REGISTRY[id];
  const normalizedAccent = normalizeCustomAccentHex(options.customAccentHex);
  const activeCustomAccent = normalizedAccent && normalizedAccent.length === 7 ? normalizedAccent : '';
  const primary = activeCustomAccent || base.primary;
  const primaryInk = pickAccessibleInk(primary);

  const accentContrastOnBg = getContrastRatio(primary, base.bg);
  const accentContrastOnCard = getContrastRatio(primary, base.card);
  const primaryText =
    accentContrastOnBg >= 4.5 && accentContrastOnCard >= 4.5 ? primary : base.text;

  const density = resolveDensity(options.density);
  const densityTokens = DENSITY_TOKENS[density];
  const isLegacyDefault =
    (id === 'light-editorial' || id === 'ide-sync' || id === 'print-ready') &&
    !activeCustomAccent;

  const cssVars = Object.freeze({
    '--vl-bg': base.bg,
    '--vl-card': base.card,
    '--vl-border': base.border,
    '--vl-grid': base.grid,
    '--vl-text': base.text,
    '--vl-muted': base.muted,
    '--vl-primary': primary,
    '--vl-primary-ink': primaryInk,
    '--vl-primary-text': primaryText,
    '--vl-secondary': base.secondary,
    '--vl-positive': base.positive,
    '--vl-negative': base.negative,
    '--vl-neutral': base.neutral,
    '--vl-warning': base.warning,
    '--vl-body-pad': densityTokens.bodyPad,
    '--vl-card-pad': densityTokens.cardPad,
    '--vl-gap': densityTokens.gap,
    '--vl-row-pad': densityTokens.rowPad,
    '--vl-radius': densityTokens.radius,
  });

  return {
    id,
    label: base.label,
    description: base.description,
    signature: base.signature,
    isDark: base.isDark,
    isLegacyDefault,
    bg: base.bg,
    card: base.card,
    border: base.border,
    text: base.text,
    muted: base.muted,
    grid: base.grid,
    primary,
    primaryInk,
    primaryText,
    secondary: base.secondary,
    positive: base.positive,
    negative: base.negative,
    neutral: base.neutral,
    warning: base.warning,
    fontSans: base.fontSans,
    fontSerif: base.fontSerif,
    customAccentHex: activeCustomAccent,
    density,
    densityTokens,
    cssVars,
  };
}

/**
 * Formats CSS custom properties into safe `:root { ... }` lines for embedded styles.
 *
 * @param {ReturnType<typeof resolveTheme>} theme
 * @returns {string}
 */
function buildThemeCssVarsBlock(theme) {
  const vars = theme && theme.cssVars ? theme.cssVars : resolveTheme().cssVars;
  return Object.entries(vars)
    .map(([key, val]) => `${key}: ${val};`)
    .join(' ');
}

/**
 * Chart-ready theme lookup supporting all themes plus optional `customAccentHex`.
 * Preserves exact `LEGACY_CHART_THEMES` objects when no custom accent is applied.
 */
function getTheme(themeName = 'light-editorial', options = {}) {
  const accent = normalizeCustomAccentHex(options.customAccentHex);
  if (!accent && Object.prototype.hasOwnProperty.call(LEGACY_CHART_THEMES, themeName)) {
    return LEGACY_CHART_THEMES[themeName];
  }
  return resolveTheme(themeName, options);
}

const THEMES = Object.freeze({
  ...THEME_REGISTRY,
  ...LEGACY_CHART_THEMES,
});

module.exports = {
  ALLOWED_DENSITIES,
  ALLOWED_THEMES,
  DENSITY_TOKENS,
  HEX_COLOR_RE,
  LEGACY_CHART_THEMES,
  THEMES,
  THEME_REGISTRY,
  THEME_SWATCHES,
  buildThemeCssVarsBlock,
  getContrastRatio,
  getRelativeLuminance,
  getTheme,
  isValidHexColor,
  normalizeCustomAccentHex,
  normalizeThemeId,
  pickAccessibleInk,
  resolveDensity,
  resolveTheme,
};
