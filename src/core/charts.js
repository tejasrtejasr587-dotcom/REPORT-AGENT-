'use strict';

const THEMES = {
  'light-editorial': {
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
    fontSans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    fontSerif: 'Georgia, "Times New Roman", serif',
  },
  'ide-sync': {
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
    fontSans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    fontSerif: 'Georgia, "Times New Roman", serif',
  },
  'print-ready': {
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
    fontSans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    fontSerif: 'Georgia, "Times New Roman", serif',
  },
};

function getTheme(themeName) {
  return THEMES[themeName] || THEMES['light-editorial'];
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(num) {
  const safe = typeof num === 'number' && Number.isFinite(num) ? num : 0;
  return safe.toFixed(2);
}

function wrapSvg({ width, height, title, subtitle, theme, body }) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<rect x="0.00" y="0.00" width="${fmt(width)}" height="${fmt(height)}" rx="8.00" fill="${theme.bg}" stroke="${theme.border}" stroke-width="1.00"/>`,
    `<text x="24.00" y="34.00" font-family="${escapeXml(theme.fontSerif)}" font-size="18" font-weight="700" fill="${theme.text}">${escapeXml(title)}</text>`,
    subtitle
      ? `<text x="24.00" y="54.00" font-family="${escapeXml(theme.fontSans)}" font-size="12" fill="${theme.muted}">${escapeXml(subtitle)}</text>`
      : '',
    body,
    `</svg>`,
  ]
    .filter(Boolean)
    .join('\n');
}

function renderEmptyPanel(width, height, title, subtitle, message, theme) {
  const body = [
    `<rect x="24.00" y="72.00" width="${fmt(width - 48)}" height="${fmt(height - 96)}" rx="4.00" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
    `<text x="${fmt(width / 2)}" y="${fmt(height / 2 + 12)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="13" fill="${theme.muted}">${escapeXml(message)}</text>`,
  ].join('\n');
  return wrapSvg({ width, height, title, subtitle, theme, body });
}

function buildSegmentedPath(points) {
  const segments = [];
  let current = [];
  for (const pt of points) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    } else {
      current.push(pt);
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

/**
 * Chart 1: Daily Score & 7-Day Moving Average
 * - Breaks <path> across empty calendar days (never interpolates zeros)
 * - Renders vertical markers for LESSONS.md version changes
 */
function renderDailyScoreChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 800;
  const height = 360;
  const title = 'Daily Score & 7-Day Moving Average';
  const subtitle = 'Local calendar days; empty days render as visual gaps';
  const series = Array.isArray(analysis?.dailySeries) ? analysis.dailySeries : [];

  if (series.length === 0 || series.every((d) => d.mean === null)) {
    return renderEmptyPanel(width, height, title, subtitle, 'No scored telemetry entries yet', theme);
  }

  const left = 56;
  const right = width - 28;
  const top = 76;
  const bottom = height - 48;
  const plotW = right - left;
  const plotH = bottom - top;

  const xAt = (idx) =>
    series.length === 1 ? left + plotW / 2 : left + (idx / (series.length - 1)) * plotW;
  const yAt = (score) => bottom - (Math.max(0, Math.min(100, score)) / 100) * plotH;

  const parts = [
    `<rect x="${fmt(left)}" y="${fmt(top)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
  ];

  // Y gridlines 0..100
  for (const tick of [0, 25, 50, 75, 100]) {
    const y = yAt(tick);
    parts.push(
      `<line x1="${fmt(left)}" y1="${fmt(y)}" x2="${fmt(right)}" y2="${fmt(y)}" stroke="${theme.grid}" stroke-width="1.00"/>`
    );
    parts.push(
      `<text x="${fmt(left - 8)}" y="${fmt(y + 4)}" text-anchor="end" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.muted}">${tick}</text>`
    );
  }

  // X date labels (max ~7 labels to avoid overlap)
  const step = Math.max(1, Math.ceil(series.length / 7));
  for (let i = 0; i < series.length; i += 1) {
    if (i % step === 0 || i === series.length - 1) {
      const x = xAt(i);
      parts.push(
        `<text x="${fmt(x)}" y="${fmt(bottom + 18)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.muted}">${escapeXml(series[i].dateKey.slice(5))}</text>`
      );
    }
  }

  // Vertical markers for LESSONS.md updates
  const markers = Array.isArray(analysis?.lessonMarkers) ? analysis.lessonMarkers : [];
  for (const m of markers) {
    const idx = series.findIndex((d) => d.dateKey === m.dateKey);
    if (idx >= 0) {
      const mx = xAt(idx);
      parts.push(
        `<line x1="${fmt(mx)}" y1="${fmt(top)}" x2="${fmt(mx)}" y2="${fmt(bottom)}" stroke="${theme.warning}" stroke-width="1.50" stroke-dasharray="4 3"/>`
      );
      parts.push(
        `<text x="${fmt(mx + 4)}" y="${fmt(top + 14)}" font-family="${escapeXml(theme.fontSans)}" font-size="10" font-weight="600" fill="${theme.warning}">LESSONS.md</text>`
      );
    }
  }

  // Daily mean line segments (broken across empty days)
  const dailyPoints = series.map((d, i) =>
    d.mean === null ? null : { x: xAt(i), y: yAt(d.mean), day: d }
  );
  const dailySegments = buildSegmentedPath(dailyPoints);
  for (const seg of dailySegments) {
    if (seg.length >= 2) {
      const dStr = seg
        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(pt.x)} ${fmt(pt.y)}`)
        .join(' ');
      parts.push(
        `<path d="${dStr}" fill="none" stroke="${theme.primary}" stroke-width="2.20"/>`
      );
    }
  }

  // 7-day moving average segments (broken across empty days)
  const maPoints = series.map((d, i) =>
    d.ma7 === null ? null : { x: xAt(i), y: yAt(d.ma7) }
  );
  const maSegments = buildSegmentedPath(maPoints);
  for (const seg of maSegments) {
    if (seg.length >= 2) {
      const dStr = seg
        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(pt.x)} ${fmt(pt.y)}`)
        .join(' ');
      parts.push(
        `<path d="${dStr}" fill="none" stroke="${theme.secondary}" stroke-width="1.80" stroke-dasharray="5 3"/>`
      );
    }
  }

  // Data point circles for all active days (including isolated 1-day segments)
  for (const pt of dailyPoints) {
    if (!pt) continue;
    parts.push(
      `<circle cx="${fmt(pt.x)}" cy="${fmt(pt.y)}" r="3.50" fill="${theme.primary}" stroke="${theme.card}" stroke-width="1.20"><title>${escapeXml(`${pt.day.dateKey}: mean ${pt.day.mean.toFixed(1)} (n=${pt.day.count})`)}</title></circle>`
    );
  }

  // Legend
  parts.push(
    `<line x1="${fmt(right - 220)}" y1="32.00" x2="${fmt(right - 198)}" y2="32.00" stroke="${theme.primary}" stroke-width="2.20"/>`,
    `<text x="${fmt(right - 192)}" y="36.00" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.text}">Daily Mean</text>`,
    `<line x1="${fmt(right - 115)}" y1="32.00" x2="${fmt(right - 93)}" y2="32.00" stroke="${theme.secondary}" stroke-width="1.80" stroke-dasharray="5 3"/>`,
    `<text x="${fmt(right - 87)}" y="36.00" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.text}">7-Day MA</text>`
  );

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

/**
 * Chart 2: Before vs. After Delta Bars (Correlational, gated at >= 5 entries/side)
 */
function renderBeforeAfterChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 560;
  const height = 320;
  const title = 'Before vs. After LESSONS.md';
  const subtitle = 'Correlational comparison (not causal)';
  const ba = analysis?.beforeAfterLessons;

  if (!ba || !ba.eligible) {
    const beforeN = ba ? ba.beforeCount : 0;
    const afterN = ba ? ba.afterCount : 0;
    const minN = ba ? ba.minEntriesPerSide : 5;
    return renderEmptyPanel(
      width,
      height,
      title,
      subtitle,
      `Insufficient data: requires >= ${minN} entries/side (before=${beforeN}, after=${afterN})`,
      theme
    );
  }

  const left = 64;
  const right = width - 32;
  const top = 76;
  const bottom = height - 52;
  const plotW = right - left;
  const plotH = bottom - top;
  const yAt = (v) => bottom - (Math.max(0, Math.min(100, v)) / 100) * plotH;

  const parts = [
    `<rect x="${fmt(left)}" y="${fmt(top)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
  ];

  for (const tick of [0, 25, 50, 75, 100]) {
    const y = yAt(tick);
    parts.push(
      `<line x1="${fmt(left)}" y1="${fmt(y)}" x2="${fmt(right)}" y2="${fmt(y)}" stroke="${theme.grid}" stroke-width="1.00"/>`,
      `<text x="${fmt(left - 8)}" y="${fmt(y + 4)}" text-anchor="end" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.muted}">${tick}</text>`
    );
  }

  const barW = 96;
  const gap = 90;
  const startX = left + (plotW - (barW * 2 + gap)) / 2;

  const bars = [
    {
      label: `Before (n=${ba.beforeCount})`,
      val: ba.beforeMean,
      x: startX,
      color: theme.secondary,
    },
    {
      label: `After (n=${ba.afterCount})`,
      val: ba.afterMean,
      x: startX + barW + gap,
      color: ba.delta >= 0 ? theme.positive : theme.negative,
    },
  ];

  for (const b of bars) {
    const y = yAt(b.val);
    const h = bottom - y;
    parts.push(
      `<rect x="${fmt(b.x)}" y="${fmt(y)}" width="${fmt(barW)}" height="${fmt(h)}" rx="3.00" fill="${b.color}"/>`,
      `<text x="${fmt(b.x + barW / 2)}" y="${fmt(y - 6)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="12" font-weight="700" fill="${theme.text}">${b.val.toFixed(1)}</text>`,
      `<text x="${fmt(b.x + barW / 2)}" y="${fmt(bottom + 18)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.text}">${escapeXml(b.label)}</text>`
    );
  }

  const deltaSign = ba.delta >= 0 ? '+' : '';
  parts.push(
    `<text x="${fmt(right - 8)}" y="34.00" text-anchor="end" font-family="${escapeXml(theme.fontSans)}" font-size="12" font-weight="700" fill="${ba.delta >= 0 ? theme.positive : theme.negative}">${escapeXml(`Delta: ${deltaSign}${ba.delta.toFixed(2)} pts`)}</text>`
  );

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

/**
 * Chart 3: Score Driver Waterfall (Base, Retries, Errors Fixed, Errors Added, Clamp)
 */
function renderWaterfallChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 760;
  const height = 340;
  const title = 'Score Driver Waterfall';
  const wf = analysis?.waterfall;
  const subtitle =
    wf?.mode === 'window_comparison'
      ? 'Prior 7-day mean to latest 7-day mean component deltas (exact sum)'
      : 'Score components from 0 baseline (including clamp adjustment)';

  if (!wf || wf.mode === 'empty') {
    return renderEmptyPanel(width, height, title, subtitle, 'No scored entries for waterfall', theme);
  }

  const left = 60;
  const right = width - 28;
  const top = 76;
  const bottom = height - 52;
  const plotW = right - left;
  const plotH = bottom - top;

  const allValues = [0, wf.beforeMean, wf.afterMean];
  for (const bar of wf.bars) {
    allValues.push(bar.start, bar.end);
  }
  const minY = Math.min(0, ...allValues);
  const maxY = Math.max(100, ...allValues);
  const span = Math.max(1, maxY - minY);
  const yAt = (v) => bottom - ((v - minY) / span) * plotH;

  const parts = [
    `<rect x="${fmt(left)}" y="${fmt(top)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
  ];

  for (const tick of [0, 25, 50, 75, 100]) {
    if (tick < minY || tick > maxY) continue;
    const y = yAt(tick);
    parts.push(
      `<line x1="${fmt(left)}" y1="${fmt(y)}" x2="${fmt(right)}" y2="${fmt(y)}" stroke="${theme.grid}" stroke-width="1.00"/>`,
      `<text x="${fmt(left - 8)}" y="${fmt(y + 4)}" text-anchor="end" font-family="${escapeXml(theme.fontSans)}" font-size="11" fill="${theme.muted}">${tick}</text>`
    );
  }

  const columns = [
    { label: wf.mode === 'window_comparison' ? 'Prior' : 'Origin', y0: 0, y1: wf.beforeMean, val: wf.beforeMean, kind: 'anchor' },
    ...wf.bars.map((b) => ({
      label: b.label,
      y0: b.start,
      y1: b.end,
      val: b.delta,
      kind: b.delta > 1e-9 ? 'pos' : b.delta < -1e-9 ? 'neg' : 'zero',
    })),
    { label: wf.mode === 'window_comparison' ? 'Latest' : 'Net Score', y0: 0, y1: wf.afterMean, val: wf.afterMean, kind: 'anchor' },
  ];

  const slotW = plotW / columns.length;
  const barW = Math.min(64, slotW * 0.62);

  for (let i = 0; i < columns.length; i += 1) {
    const col = columns[i];
    const x = left + i * slotW + (slotW - barW) / 2;
    const topVal = Math.max(col.y0, col.y1);
    const botVal = Math.min(col.y0, col.y1);
    const yTop = yAt(topVal);
    const yBot = yAt(botVal);
    const h = Math.max(2, yBot - yTop);

    const fill =
      col.kind === 'anchor'
        ? theme.secondary
        : col.kind === 'pos'
          ? theme.positive
          : col.kind === 'neg'
            ? theme.negative
            : theme.neutral;

    const valText =
      col.kind === 'anchor'
        ? col.val.toFixed(1)
        : `${col.val >= 0 ? '+' : ''}${col.val.toFixed(1)}`;

    parts.push(
      `<rect x="${fmt(x)}" y="${fmt(yTop)}" width="${fmt(barW)}" height="${fmt(h)}" rx="2.00" fill="${fill}"/>`,
      `<text x="${fmt(x + barW / 2)}" y="${fmt(yTop - 6)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="11" font-weight="600" fill="${theme.text}">${escapeXml(valText)}</text>`,
      `<text x="${fmt(x + barW / 2)}" y="${fmt(bottom + 18)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.text}">${escapeXml(col.label)}</text>`
    );
  }

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

/**
 * Chart 4: Problem Impact Pareto (points lost vs cumulative %)
 */
function renderParetoChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 760;
  const height = 340;
  const title = 'Problem Impact Pareto';
  const subtitle = 'Points lost below worked baseline, split evenly across distinct added error codes';
  const items = Array.isArray(analysis?.pareto?.items) ? analysis.pareto.items.slice(0, 10) : [];

  if (items.length === 0) {
    return renderEmptyPanel(width, height, title, subtitle, 'No points lost across scored entries', theme);
  }

  const left = 60;
  const right = width - 56;
  const top = 76;
  const bottom = height - 60;
  const plotW = right - left;
  const plotH = bottom - top;

  const maxImpact = Math.max(1, ...items.map((x) => x.impact));
  const yImpact = (v) => bottom - (v / maxImpact) * plotH;
  const yPct = (pct) => bottom - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const parts = [
    `<rect x="${fmt(left)}" y="${fmt(top)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
  ];

  for (const pct of [0, 25, 50, 75, 100]) {
    const y = yPct(pct);
    parts.push(
      `<line x1="${fmt(left)}" y1="${fmt(y)}" x2="${fmt(right)}" y2="${fmt(y)}" stroke="${theme.grid}" stroke-width="1.00"/>`,
      `<text x="${fmt(right + 8)}" y="${fmt(y + 4)}" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.muted}">${pct}%</text>`
    );
  }

  const slotW = plotW / items.length;
  const barW = Math.min(54, slotW * 0.6);
  const linePts = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const cx = left + i * slotW + slotW / 2;
    const x = cx - barW / 2;
    const y = yImpact(item.impact);
    const h = Math.max(1, bottom - y);
    const shortLabel = item.category.length > 14 ? `${item.category.slice(0, 12)}..` : item.category;

    parts.push(
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(barW)}" height="${fmt(h)}" rx="2.00" fill="${theme.negative}"><title>${escapeXml(`${item.category}: ${item.impact.toFixed(1)} pts (${item.cumulativePct.toFixed(1)}% cum)`)}</title></rect>`,
      `<text x="${fmt(cx)}" y="${fmt(y - 5)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" font-weight="600" fill="${theme.text}">${item.impact.toFixed(1)}</text>`,
      `<text x="${fmt(cx)}" y="${fmt(bottom + 16)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.text}">${escapeXml(shortLabel)}</text>`
    );
    linePts.push({ x: cx, y: yPct(item.cumulativePct) });
  }

  if (linePts.length >= 2) {
    const pathStr = linePts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(p.x)} ${fmt(p.y)}`)
      .join(' ');
    parts.push(`<path d="${pathStr}" fill="none" stroke="${theme.secondary}" stroke-width="2.00"/>`);
  }
  for (const p of linePts) {
    parts.push(`<circle cx="${fmt(p.x)}" cy="${fmt(p.y)}" r="3.20" fill="${theme.secondary}"/>`);
  }

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

/**
 * Chart 5: Error Delta Histogram (errors_added - errors_fixed centered at 0)
 */
function renderErrorDeltaHistogramChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 760;
  const height = 320;
  const title = 'Error Delta Histogram';
  const subtitle = 'Distribution of (errors_added - errors_fixed) centered at 0';
  const bins = Array.isArray(analysis?.errorDeltaHistogram?.bins)
    ? analysis.errorDeltaHistogram.bins
    : [];

  if (bins.length === 0 || bins.every((b) => b.count === 0)) {
    return renderEmptyPanel(width, height, title, subtitle, 'No diagnostic delta records yet', theme);
  }

  const left = 56;
  const right = width - 28;
  const top = 76;
  const bottom = height - 48;
  const plotW = right - left;
  const plotH = bottom - top;
  const maxCount = Math.max(1, ...bins.map((b) => b.count));
  const yAt = (c) => bottom - (c / maxCount) * plotH;

  const parts = [
    `<rect x="${fmt(left)}" y="${fmt(top)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.00"/>`,
  ];

  const slotW = plotW / bins.length;
  const barW = Math.min(44, slotW * 0.65);

  // Zero centerline
  const zeroIdx = bins.findIndex((b) => b.deltaValue === 0);
  if (zeroIdx >= 0) {
    const zx = left + zeroIdx * slotW + slotW / 2;
    parts.push(
      `<line x1="${fmt(zx)}" y1="${fmt(top)}" x2="${fmt(zx)}" y2="${fmt(bottom)}" stroke="${theme.muted}" stroke-width="1.00" stroke-dasharray="3 3"/>`
    );
  }

  for (let i = 0; i < bins.length; i += 1) {
    const bin = bins[i];
    const cx = left + i * slotW + slotW / 2;
    const x = cx - barW / 2;
    const y = yAt(bin.count);
    const h = bin.count > 0 ? Math.max(2, bottom - y) : 0;
    const color =
      bin.deltaValue < 0 ? theme.positive : bin.deltaValue > 0 ? theme.negative : theme.neutral;

    if (h > 0) {
      parts.push(
        `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(barW)}" height="${fmt(h)}" rx="2.00" fill="${color}"/>`,
        `<text x="${fmt(cx)}" y="${fmt(y - 5)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="11" font-weight="600" fill="${theme.text}">${bin.count}</text>`
      );
    }
    parts.push(
      `<text x="${fmt(cx)}" y="${fmt(bottom + 18)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.text}">${escapeXml(bin.label)}</text>`
    );
  }

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

/**
 * Chart 6: Hour-of-Day x IDE Heatmap (using recorded ISO local offset)
 */
function renderHourIdeHeatmapChart(analysis, options = {}) {
  const theme = getTheme(options.theme);
  const width = 820;
  const height = 250;
  const title = 'Hour-of-Day x IDE Heatmap';
  const subtitle = 'Hours (00-23) bucketed from recorded ISO local offset; ide=null mapped to Unknown';
  const heatmap = analysis?.hourIdeHeatmap;

  if (!heatmap || !Array.isArray(heatmap.cells) || heatmap.cells.flat().every((c) => c.count === 0)) {
    return renderEmptyPanel(width, height, title, subtitle, 'No entries to map by hour and IDE', theme);
  }

  const left = 104;
  const right = width - 24;
  const top = 76;
  const bottom = height - 42;
  const plotW = right - left;
  const plotH = bottom - top;
  const cellW = plotW / 24;
  const cellH = plotH / heatmap.ides.length;

  const parts = [];

  for (let h = 0; h < 24; h += 1) {
    const cx = left + h * cellW + cellW / 2;
    parts.push(
      `<text x="${fmt(cx)}" y="${fmt(bottom + 16)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" fill="${theme.muted}">${String(h).padStart(2, '0')}</text>`
    );
  }

  for (let r = 0; r < heatmap.ides.length; r += 1) {
    const ideName = heatmap.ides[r];
    const rowY = top + r * cellH;
    parts.push(
      `<text x="${fmt(left - 10)}" y="${fmt(rowY + cellH / 2 + 4)}" text-anchor="end" font-family="${escapeXml(theme.fontSans)}" font-size="11" font-weight="600" fill="${theme.text}">${escapeXml(ideName)}</text>`
    );

    for (let h = 0; h < 24; h += 1) {
      const cell = heatmap.cells[r][h];
      const x = left + h * cellW + 1;
      const y = rowY + 1;
      const w = Math.max(1, cellW - 2);
      const ch = Math.max(1, cellH - 2);

      let fill = theme.card;
      if (cell.count > 0) {
        if (cell.meanScore === null) {
          fill = theme.neutral;
        } else if (cell.meanScore >= 75) {
          fill = theme.positive;
        } else if (cell.meanScore >= 50) {
          fill = theme.warning;
        } else {
          fill = theme.negative;
        }
      }

      const tip =
        cell.count === 0
          ? `${ideName} ${String(h).padStart(2, '0')}:00 — 0 entries`
          : `${ideName} ${String(h).padStart(2, '0')}:00 — n=${cell.count}, mean=${cell.meanScore !== null ? cell.meanScore.toFixed(1) : 'unrated'}`;

      parts.push(
        `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(ch)}" rx="2.00" fill="${fill}" stroke="${theme.border}" stroke-width="0.80"><title>${escapeXml(tip)}</title></rect>`
      );

      if (cell.count > 0) {
        parts.push(
          `<text x="${fmt(x + w / 2)}" y="${fmt(y + ch / 2 + 4)}" text-anchor="middle" font-family="${escapeXml(theme.fontSans)}" font-size="10" font-weight="700" fill="#FFFFFF">${cell.count}</text>`
        );
      }
    }
  }

  return wrapSvg({ width, height, title, subtitle, theme, body: parts.join('\n') });
}

function renderAllCharts(analysis, options = {}) {
  return {
    dailyScore: renderDailyScoreChart(analysis, options),
    beforeAfter: renderBeforeAfterChart(analysis, options),
    waterfall: renderWaterfallChart(analysis, options),
    pareto: renderParetoChart(analysis, options),
    errorDeltaHistogram: renderErrorDeltaHistogramChart(analysis, options),
    hourIdeHeatmap: renderHourIdeHeatmapChart(analysis, options),
  };
}

module.exports = {
  THEMES,
  escapeXml,
  getTheme,
  renderAllCharts,
  renderBeforeAfterChart,
  renderDailyScoreChart,
  renderErrorDeltaHistogramChart,
  renderHourIdeHeatmapChart,
  renderParetoChart,
  renderWaterfallChart,
};
