'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('./analyzer');
const { renderAllCharts } = require('./charts');
const { DEFAULT_CONFIG } = require('./config');
const {
  CHART_KEY_TO_FILE_BASE,
  assertAllowedChartName,
  assertPathInsideDir,
  decodeAndValidatePng,
} = require('./media');
const { createClock } = require('./time');

const NUMERIC_CSV_COLUMNS = new Set([
  'score',
  'duration_sec',
  'errors_fixed',
  'errors_added',
  'lines_added',
  'lines_removed',
  'prompt_chars',
  'output_chars',
]);

const CSV_COLUMNS = [
  { key: 'entry_id', numeric: false, get: (e) => e.entry_id },
  { key: 'timestamp', numeric: false, get: (e) => e.timestamp },
  { key: 'event_type', numeric: false, get: (e) => e.event_type },
  { key: 'ide', numeric: false, get: (e) => e.ide },
  { key: 'model', numeric: false, get: (e) => e.model },
  { key: 'workspace_name', numeric: false, get: (e) => e.workspace_name },
  { key: 'active_file', numeric: false, get: (e) => e.active_file },
  { key: 'language', numeric: false, get: (e) => e.language },
  { key: 'branch', numeric: false, get: (e) => e.git?.branch ?? null },
  { key: 'rating', numeric: false, get: (e) => e.rating },
  { key: 'score', numeric: true, get: (e) => e.score },
  { key: 'duration_sec', numeric: true, get: (e) => e.duration_sec },
  { key: 'errors_fixed', numeric: true, get: (e) => e.diagnostics?.errors_fixed ?? 0 },
  { key: 'errors_added', numeric: true, get: (e) => e.diagnostics?.errors_added ?? 0 },
  {
    key: 'error_codes_added',
    numeric: false,
    get: (e) =>
      Array.isArray(e.diagnostics?.error_codes_added) && e.diagnostics.error_codes_added.length > 0
        ? e.diagnostics.error_codes_added.join('; ')
        : '',
  },
  { key: 'lines_added', numeric: true, get: (e) => e.git?.lines_added ?? null },
  { key: 'lines_removed', numeric: true, get: (e) => e.git?.lines_removed ?? null },
  { key: 'prompt_chars', numeric: true, get: (e) => e.prompt_chars ?? 0 },
  { key: 'output_chars', numeric: true, get: (e) => e.output_chars ?? 0 },
  { key: 'vague', numeric: false, get: (e) => (e.flags?.vague ? 'true' : 'false') },
  { key: 'retry', numeric: false, get: (e) => (e.flags?.retry ? 'true' : 'false') },
  { key: 'retry_chain_id', numeric: false, get: (e) => e.retry_chain_id },
  {
    key: 'tags',
    numeric: false,
    get: (e) => (Array.isArray(e.tags) && e.tags.length > 0 ? e.tags.join('; ') : ''),
  },
  { key: 'lesson_version', numeric: false, get: (e) => e.lesson_version },
  {
    key: 'screenshot_paths',
    numeric: false,
    get: (e) =>
      Array.isArray(e.screenshot_paths) && e.screenshot_paths.length > 0
        ? e.screenshot_paths.join('; ')
        : '',
  },
  { key: 'prompt', numeric: false, get: (e) => e.prompt },
  { key: 'output', numeric: false, get: (e) => e.output },
];

const FORMULA_TRIGGER_CHAR_RE = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula triggers (`=`, `+`, `-`, `@`, `\t`, `\r`,
 * ignoring leading spaces) on string cells by prefixing `'`.
 *
 * @param {string} text
 * @returns {string}
 */
function neutralizeFormulaString(text) {
  const str = String(text);
  const trimmedLeadingSpaces = str.replace(/^ +/, '');
  if (FORMULA_TRIGGER_CHAR_RE.test(str) || FORMULA_TRIGGER_CHAR_RE.test(trimmedLeadingSpaces)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Quotes a field strictly per RFC 4180 (quotes fields containing `,`, `"`, `\r`, `\n`).
 */
function quoteCsvRfc4180(raw) {
  if (/[,"\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

/**
 * Serializes a single CSV cell:
 * - `null`/`undefined` -> empty cell (`""`, never `"null"`)
 * - Numeric columns -> raw finite numbers (preserves negative values unprefixed)
 * - String columns -> formula-neutralized + RFC 4180 quoted
 */
function formatCsvCell(value, isNumericColumn) {
  if (value === null || value === undefined) {
    return '';
  }
  if (isNumericColumn) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    return '';
  }
  const safeStr = neutralizeFormulaString(String(value));
  return quoteCsvRfc4180(safeStr);
}

/**
 * Generates RFC 4180 compliant telemetry CSV with CRLF line endings.
 *
 * @param {Array<Record<string, any>>} entries
 * @returns {string}
 */
function buildTelemetryCsv(entries = []) {
  const header = CSV_COLUMNS.map((col) => quoteCsvRfc4180(col.key)).join(',');
  const rows = [header];

  for (const entry of entries) {
    const line = CSV_COLUMNS.map((col) =>
      formatCsvCell(col.get(entry), col.numeric || NUMERIC_CSV_COLUMNS.has(col.key))
    ).join(',');
    rows.push(line);
  }

  return `${rows.join('\r\n')}\r\n`;
}

function buildReportMarkdown(analysis, options = {}) {
  const generatedAt = options.generatedAt || '';
  const theme = options.theme || 'light-editorial';
  const exportedPngFiles = Array.isArray(options.exportedPngFiles) ? options.exportedPngFiles : [];
  const hasPng = (baseName) => exportedPngFiles.includes(`${baseName}.png`);
  const s = analysis.summary;
  const r = analysis.rolling;
  const ba = analysis.beforeAfterLessons;
  const wf = analysis.waterfall;

  const lines = [
    '# VibeLog Analytics Report',
    '',
    `- **Generated**: ${generatedAt || 'local'}`,
    `- **Chart Theme**: \`${theme}\``,
    `- **Total Entries**: ${s.totalEntries} (Scored: ${s.scoredEntries})`,
    `- **Overall Mean Score**: ${s.overallMeanScore !== null ? s.overallMeanScore.toFixed(2) : 'n/a'}`,
    `- **Vague Prompts (< threshold)**: ${s.vagueCount}`,
    `- **Retries Detected**: ${s.retryCount}`,
    `- **Diagnostics**: ${s.totalErrorsFixed} fixed / ${s.totalErrorsAdded} added`,
    '',
    '## Rolling 7-Day Comparison & Alert',
    '',
    `- **Latest Window (${r.latestRange ? `${r.latestRange[0]}..${r.latestRange[1]}` : 'n/a'})**: mean=${r.latestMean !== null ? r.latestMean.toFixed(2) : 'n/a'} (n=${r.latestCount})`,
    `- **Prior Window (${r.priorRange ? `${r.priorRange[0]}..${r.priorRange[1]}` : 'n/a'})**: mean=${r.priorMean !== null ? r.priorMean.toFixed(2) : 'n/a'} (n=${r.priorCount})`,
    `- **Delta**: ${r.delta !== null ? `${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)}` : 'n/a'} (${typeof r.pctChange === 'number' ? `${r.pctChange >= 0 ? '+' : ''}${r.pctChange.toFixed(1)}%` : r.pctChange})`,
    `- **Regression Alert**: ${analysis.regressionAlert.triggered ? 'TRIGGERED' : 'Normal'} — ${analysis.regressionAlert.reason}`,
    '',
    '## Before vs. After LESSONS.md (Correlational — Not Causal)',
    '',
  ];

  if (ba.eligible) {
    lines.push(
      `- **Status**: Eligible (before=${ba.beforeCount}, after=${ba.afterCount})`,
      `- **Before Mean**: ${ba.beforeMean.toFixed(2)} | **After Mean**: ${ba.afterMean.toFixed(2)} | **Delta**: ${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(2)}`
    );
  } else {
    lines.push(
      `- **Status**: Insufficient data (requires >= ${ba.minEntriesPerSide} entries per side; before=${ba.beforeCount}, after=${ba.afterCount})`
    );
  }

  lines.push(
    '',
    '## Score Driver Waterfall',
    '',
    '| Driver | Delta |',
    '| --- | ---: |',
    `| Start (${wf.mode === 'window_comparison' ? 'Prior Mean' : 'Baseline'}) | ${wf.beforeMean.toFixed(2)} |`
  );
  for (const bar of wf.bars) {
    lines.push(`| ${bar.label} | ${bar.delta >= 0 ? '+' : ''}${bar.delta.toFixed(2)} |`);
  }
  lines.push(`| **End (${wf.mode === 'window_comparison' ? 'Latest Mean' : 'Net Score'})** | **${wf.afterMean.toFixed(2)}** |`, '');

  lines.push('## Problem Impact Pareto', '');
  if (analysis.pareto.items.length === 0) {
    lines.push('No points lost across scored entries.', '');
  } else {
    lines.push('| Category | Points Lost | Share % | Cumulative % |', '| --- | ---: | ---: | ---: |');
    for (const item of analysis.pareto.items) {
      lines.push(
        `| ${item.category.replace(/\|/g, '\\|')} | ${item.impact.toFixed(2)} | ${item.sharePct.toFixed(1)}% | ${item.cumulativePct.toFixed(1)}% |`
      );
    }
    lines.push('');
  }

  lines.push('## Charts', '');
  for (const baseName of Object.values(CHART_KEY_TO_FILE_BASE)) {
    const imgTarget = hasPng(baseName) ? `${baseName}.png` : `${baseName}.svg`;
    lines.push(`- **${baseName}**: [${imgTarget}](${imgTarget}) ([svg](${baseName}.svg))`);
  }
  if (hasPng('full-report')) {
    lines.push(`- **full-report**: [full-report.png](full-report.png)`);
  }
  lines.push('');

  return lines.join('\n');
}

async function createUniqueBundleDir(exportsRoot, baseStamp) {
  await fs.mkdir(exportsRoot, { recursive: true });
  let candidate = path.join(exportsRoot, baseStamp);
  let counter = 1;
  while (true) {
    try {
      await fs.mkdir(candidate, { recursive: false });
      return assertPathInsideDir(exportsRoot, candidate);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        candidate = path.join(exportsRoot, `${baseStamp}-${counter}`);
        counter += 1;
        continue;
      }
      throw err;
    }
  }
}

/**
 * Exports a complete folder report bundle to `.vibelog/exports/<timestamp>/`
 * containing `report.md`, `telemetry.json`, `telemetry.csv`, all 6 chart `.svg`
 * files, and validated rasterized `.png` files when supplied (e.g. from Webview).
 *
 * @param {string} workspaceRoot
 * @param {Array<Record<string, any>>} entries
 * @param {Record<string, any>} [config]
 * @param {{
 *   clock?: ReturnType<typeof createClock>,
 *   pngAssets?: Record<string, Buffer | Uint8Array | string>,
 *   referenceDateKey?: string | null,
 *   lessonChangeTimestamp?: string | null,
 * }} [options]
 */
async function exportReportBundle(workspaceRoot, entries, config = DEFAULT_CONFIG, options = {}) {
  const clock = options.clock || createClock();
  const theme = config?.ui?.theme || DEFAULT_CONFIG.ui.theme;
  const analysis = analyzeEntries(entries, config, {
    referenceDateKey: options.referenceDateKey,
    lessonChangeTimestamp: options.lessonChangeTimestamp,
  });

  const charts = renderAllCharts(analysis, { theme });
  const exportsRoot = path.join(workspaceRoot, '.vibelog', 'exports');
  const bundleDir = await createUniqueBundleDir(exportsRoot, clock.nowSafeStamp());

  const exportedPngFiles = [];
  const writtenFiles = [];

  // Validate any incoming PNG buffers upfront against allowlist + magic bytes + 5 MB cap
  const validatedPngs = [];
  if (options.pngAssets && typeof options.pngAssets === 'object') {
    for (const [rawName, payload] of Object.entries(options.pngAssets)) {
      if (payload === undefined || payload === null) continue;
      const safeName = assertAllowedChartName(rawName);
      const pngBuf = decodeAndValidatePng(payload);
      validatedPngs.push({ fileName: `${safeName}.png`, pngBuf });
    }
  }

  for (const [chartKey, svgMarkup] of Object.entries(charts)) {
    const baseName = assertAllowedChartName(chartKey);
    const svgFile = `${baseName}.svg`;
    const svgPath = assertPathInsideDir(bundleDir, path.join(bundleDir, svgFile));
    await fs.writeFile(svgPath, svgMarkup, 'utf8');
    writtenFiles.push(svgFile);
  }

  for (const { fileName, pngBuf } of validatedPngs) {
    const pngPath = assertPathInsideDir(bundleDir, path.join(bundleDir, fileName));
    await fs.writeFile(pngPath, pngBuf);
    exportedPngFiles.push(fileName);
    writtenFiles.push(fileName);
  }

  const telemetryJson = {
    schema_version: 1,
    generated_at: clock.nowIso(),
    theme,
    summary: analysis.summary,
    rolling: analysis.rolling,
    regressionAlert: analysis.regressionAlert,
    beforeAfterLessons: analysis.beforeAfterLessons,
    waterfall: analysis.waterfall,
    overallBreakdown: analysis.overallBreakdown,
    pareto: analysis.pareto,
    errorDeltaHistogram: analysis.errorDeltaHistogram,
    hourIdeHeatmap: analysis.hourIdeHeatmap,
    entries: analysis.entries,
  };

  const jsonPath = assertPathInsideDir(bundleDir, path.join(bundleDir, 'telemetry.json'));
  await fs.writeFile(jsonPath, `${JSON.stringify(telemetryJson, null, 2)}\n`, 'utf8');
  writtenFiles.push('telemetry.json');

  const csvContent = buildTelemetryCsv(analysis.entries);
  const csvPath = assertPathInsideDir(bundleDir, path.join(bundleDir, 'telemetry.csv'));
  await fs.writeFile(csvPath, csvContent, 'utf8');
  writtenFiles.push('telemetry.csv');

  const reportMd = buildReportMarkdown(analysis, {
    generatedAt: telemetryJson.generated_at,
    theme,
    exportedPngFiles,
  });
  const mdPath = assertPathInsideDir(bundleDir, path.join(bundleDir, 'report.md'));
  await fs.writeFile(mdPath, reportMd, 'utf8');
  writtenFiles.push('report.md');

  return {
    bundleDir,
    writtenFiles: writtenFiles.sort(),
    exportedPngFiles: exportedPngFiles.sort(),
    analysis,
  };
}

/**
 * Saves an individual validated chart SVG or 2x PNG asset to `.vibelog/exports/charts/`.
 */
async function saveSingleChartAsset(workspaceRoot, { chartName, format, data }, clock = createClock()) {
  const safeName = assertAllowedChartName(chartName);
  if (format !== 'svg' && format !== 'png') {
    throw new Error(`Unsupported chart export format: ${format}`);
  }
  const chartsDir = path.join(workspaceRoot, '.vibelog', 'exports', 'charts');
  await fs.mkdir(chartsDir, { recursive: true });

  const fileName = `${safeName}-${clock.nowSafeStamp()}.${format}`;
  const outPath = assertPathInsideDir(chartsDir, path.join(chartsDir, fileName));

  if (format === 'png') {
    const buf = decodeAndValidatePng(data);
    await fs.writeFile(outPath, buf);
  } else {
    if (typeof data !== 'string' || !data.trim().startsWith('<svg')) {
      throw new Error('Invalid SVG payload');
    }
    await fs.writeFile(outPath, data, 'utf8');
  }

  return { fileName, fullPath: outPath };
}

module.exports = {
  CSV_COLUMNS,
  NUMERIC_CSV_COLUMNS,
  buildReportMarkdown,
  buildTelemetryCsv,
  exportReportBundle,
  formatCsvCell,
  neutralizeFormulaString,
  quoteCsvRfc4180,
  saveSingleChartAsset,
};
