'use strict';

const { THEMES } = require('./charts');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildDashboardCsp(cspSource, nonce) {
  return [
    "default-src 'none'",
    "connect-src 'none'",
    `img-src ${cspSource} blob: data:`,
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
}

function renderEntryRowsHtml(entries, mediaUriMap = {}) {
  if (!entries || entries.length === 0) {
    return '<tr><td colspan="7" class="muted">No telemetry entries recorded yet.</td></tr>';
  }
  const ordered = [...entries].reverse();
  return ordered
    .map((e) => {
      const promptPreview = typeof e.prompt === 'string' ? e.prompt.slice(0, 120) : '';
      const flags = [];
      if (e.flags?.vague) flags.push('vague');
      if (e.flags?.retry) flags.push('retry');
      const codes = (e.diagnostics?.error_codes_added || []).join(', ');
      const thumbs = (e.screenshot_paths || [])
        .map((p) => {
          const uri = mediaUriMap[p];
          if (!uri) {
            return `<span class="chip">${escapeHtml(p)}</span>`;
          }
          return `<img class="thumb" src="${escapeHtml(uri)}" alt="${escapeHtml(p)}" title="${escapeHtml(p)}" />`;
        })
        .join(' ');

      return `<tr>
        <td><code>${escapeHtml(e.entry_id)}</code></td>
        <td>${escapeHtml(e.timestamp)}</td>
        <td>${escapeHtml(e.ide ?? 'Unknown')}</td>
        <td>${escapeHtml(e.rating ?? 'unrated')} (${escapeHtml(e.score ?? 'n/a')})</td>
        <td>${escapeHtml(flags.join(', ') || 'none')}</td>
        <td>${escapeHtml(codes || (e.tags || []).join(', ') || '—')}</td>
        <td><div class="prompt-cell">${escapeHtml(promptPreview)}</div><div class="thumbs">${thumbs}</div></td>
      </tr>`;
    })
    .join('\n');
}

/**
 * Builds the strict CSP HTML document for the VibeLog Webview Dashboard.
 * Pure string generation (no `vscode` dependency) for deterministic unit testing.
 */
function buildDashboardHtml({
  cspSource,
  nonce,
  analysis,
  charts,
  themeName = 'light-editorial',
  isTrusted = false,
  mediaUriMap = {},
}) {
  const theme = THEMES[themeName] || THEMES['light-editorial'];
  const csp = buildDashboardCsp(cspSource, nonce);
  const s = analysis.summary;
  const r = analysis.rolling;
  const ba = analysis.beforeAfterLessons;

  const entryOptionsHtml =
    analysis.entries.length > 0
      ? [...analysis.entries]
          .reverse()
          .map(
            (e) =>
              `<option value="${escapeHtml(e.entry_id)}">${escapeHtml(e.entry_id)} (${escapeHtml(e.timestamp || '')})</option>`
          )
          .join('\n')
      : '<option value="">No entries</option>';

  const chartDefs = [
    { key: 'daily-score', label: 'Daily Score & 7-Day MA', svg: charts.dailyScore },
    { key: 'before-after', label: 'Before vs. After LESSONS.md', svg: charts.beforeAfter },
    { key: 'waterfall', label: 'Score Driver Waterfall', svg: charts.waterfall },
    { key: 'pareto', label: 'Problem Impact Pareto', svg: charts.pareto },
    { key: 'error-delta-histogram', label: 'Error Delta Histogram', svg: charts.errorDeltaHistogram },
    { key: 'hour-ide-heatmap', label: 'Hour-of-Day x IDE Heatmap', svg: charts.hourIdeHeatmap },
  ];

  // Safely embed SVGs in a JSON script payload (escaping `<` to `\u003c` so </script> injection is impossible)
  const embeddedChartDataJson = JSON.stringify({
    themeBg: theme.bg,
    themeText: theme.text,
    charts: chartDefs.map((c) => ({ key: c.key, label: c.label, svg: c.svg })),
  }).replace(/</g, '\\u003c');

  const chartCardsHtml = chartDefs
    .map(
      (c) => `<section class="card chart-card">
        <div class="card-head">
          <h2>${escapeHtml(c.label)}</h2>
          <div class="actions">
            <button type="button" class="btn-save-svg" data-chart="${escapeHtml(c.key)}">Save SVG</button>
            <button type="button" class="btn-save-png" data-chart="${escapeHtml(c.key)}">Save PNG (2x)</button>
          </div>
        </div>
        <div class="svg-wrap" data-chart-wrap="${escapeHtml(c.key)}">${c.svg}</div>
      </section>`
    )
    .join('\n');

  const trustBannerHtml = isTrusted
    ? ''
    : '<div class="banner warn">Untrusted workspace: image attachment saves and report exports are disabled.</div>';

  const alertBannerHtml = analysis.regressionAlert.triggered
    ? `<div class="banner alert">Regression Alert: ${escapeHtml(analysis.regressionAlert.reason)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VibeLog Dashboard</title>
  <style nonce="${escapeHtml(nonce)}">
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 20px;
      background: ${theme.bg}; color: ${theme.text};
      font-family: ${theme.fontSans};
    }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; margin-bottom: 18px; border-bottom: 1px solid ${theme.border}; padding-bottom: 12px;
    }
    h1 { margin: 0; font-family: ${theme.fontSerif}; font-size: 24px; }
    h2 { margin: 0; font-family: ${theme.fontSerif}; font-size: 16px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    button {
      background: ${theme.card}; color: ${theme.text}; border: 1px solid ${theme.border};
      border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 12px; font-weight: 600;
    }
    button.primary { background: ${theme.primary}; color: #FFFFFF; border-color: ${theme.primary}; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .banner { padding: 10px 14px; border-radius: 6px; margin-bottom: 12px; font-size: 13px; }
    .banner.warn { background: #FEF3C7; color: #78350F; border: 1px solid #F59E0B; }
    .banner.alert { background: #FEE2E2; color: #7F1D1D; border: 1px solid #EF4444; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: ${theme.card}; border: 1px solid ${theme.border}; border-radius: 8px; padding: 14px; }
    .kpi-label { font-size: 11px; color: ${theme.muted}; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .charts-grid { display: grid; grid-template-columns: 1fr; gap: 16px; margin-bottom: 20px; }
    .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 8px; }
    .actions { display: flex; gap: 6px; }
    .svg-wrap svg { width: 100%; height: auto; display: block; }
    .paste-zone {
      border: 2px dashed ${theme.border}; border-radius: 8px; padding: 16px;
      margin-bottom: 18px; background: ${theme.card};
    }
    .paste-controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 8px; }
    select { padding: 6px 8px; border-radius: 6px; border: 1px solid ${theme.border}; background: ${theme.bg}; color: ${theme.text}; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid ${theme.border}; vertical-align: top; }
    .prompt-cell { max-width: 340px; white-space: pre-wrap; word-break: break-word; }
    .thumb { max-width: 96px; max-height: 64px; border-radius: 4px; border: 1px solid ${theme.border}; margin-top: 4px; }
    .chip { display: inline-block; padding: 2px 6px; border-radius: 4px; border: 1px solid ${theme.border}; font-size: 11px; }
    .muted { color: ${theme.muted}; }
    .modal-backdrop {
      display: none; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55);
      align-items: center; justify-content: center; z-index: 100; padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: ${theme.card}; color: ${theme.text}; border: 1px solid ${theme.border};
      border-radius: 10px; max-width: 640px; width: 100%; padding: 18px;
    }
    .modal img { max-width: 100%; max-height: 360px; display: block; margin: 12px auto; border: 1px solid ${theme.border}; border-radius: 6px; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>VibeLog Analytics</h1>
      <div class="muted">Local-first session telemetry &bull; Theme: ${escapeHtml(themeName)}</div>
    </div>
    <div class="toolbar">
      <button type="button" id="btn-export-bundle" class="primary" ${isTrusted ? '' : 'disabled'}>Export Report Bundle (SVGs + 2x PNGs)</button>
      <button type="button" id="btn-save-composite" ${isTrusted ? '' : 'disabled'}>Save Full Report PNG (2x)</button>
      <button type="button" id="btn-refresh">Refresh</button>
    </div>
  </header>

  ${trustBannerHtml}
  ${alertBannerHtml}

  <section class="kpi-grid">
    <div class="card"><div class="kpi-label">Entries (Scored)</div><div class="kpi-value">${s.totalEntries} (${s.scoredEntries})</div></div>
    <div class="card"><div class="kpi-label">Mean Score</div><div class="kpi-value">${s.overallMeanScore !== null ? s.overallMeanScore.toFixed(1) : 'n/a'}</div></div>
    <div class="card"><div class="kpi-label">7-Day Delta</div><div class="kpi-value">${r.delta !== null ? `${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(1)}` : 'n/a'}</div></div>
    <div class="card"><div class="kpi-label">LESSONS.md (Correlational)</div><div class="kpi-value">${ba.eligible ? `${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(1)}` : 'Insufficient'}</div></div>
    <div class="card"><div class="kpi-label">Errors Fixed / Added</div><div class="kpi-value">${s.totalErrorsFixed} / ${s.totalErrorsAdded}</div></div>
  </section>

  <section class="paste-zone" tabindex="0" id="paste-zone">
    <strong>Attach Screenshot via Clipboard Paste</strong>
    <div class="muted">Select a target entry and press Ctrl+V anywhere in this view. A preview confirmation modal opens before anything is saved.</div>
    <div class="paste-controls">
      <label for="attach-entry-select">Target Entry:</label>
      <select id="attach-entry-select">${entryOptionsHtml}</select>
      <span id="paste-status" class="muted"></span>
    </div>
  </section>

  <main class="charts-grid">
    ${chartCardsHtml}
  </main>

  <section class="card">
    <h2>Recent Telemetry Entries</h2>
    <table>
      <thead>
        <tr>
          <th>Entry ID</th><th>Timestamp</th><th>IDE</th><th>Rating / Score</th><th>Flags</th><th>Codes / Tags</th><th>Prompt &amp; Media</th>
        </tr>
      </thead>
      <tbody>
        ${renderEntryRowsHtml(analysis.entries, mediaUriMap)}
      </tbody>
    </table>
  </section>

  <div class="modal-backdrop" id="preview-modal" role="dialog" aria-modal="true" aria-labelledby="preview-title">
    <div class="modal">
      <h2 id="preview-title">Confirm Pasted Screenshot Attachment</h2>
      <div id="preview-meta" class="muted"></div>
      <img id="preview-img" alt="Pasted clipboard preview" />
      <div class="modal-actions">
        <button type="button" id="btn-cancel-paste">Cancel</button>
        <button type="button" id="btn-confirm-paste" class="primary" ${isTrusted ? '' : 'disabled'}>Confirm &amp; Save PNG</button>
      </div>
    </div>
  </div>

  <script nonce="${escapeHtml(nonce)}" id="vibelog-chart-data" type="application/json">${embeddedChartDataJson}</script>
  <script nonce="${escapeHtml(nonce)}">
    (function () {
      const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
      const chartData = JSON.parse(document.getElementById('vibelog-chart-data').textContent);
      const modal = document.getElementById('preview-modal');
      const previewImg = document.getElementById('preview-img');
      const previewMeta = document.getElementById('preview-meta');
      const entrySelect = document.getElementById('attach-entry-select');
      const pasteStatus = document.getElementById('paste-status');
      let pendingAttachment = null;

      function svgToImage(svgText) {
        return new Promise((resolve, reject) => {
          const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Failed to render SVG to Image'));
          };
          img.src = url;
        });
      }

      async function rasterizeSvgToPng(svgText, scale = 2) {
        const img = await svgToImage(svgText);
        const w = img.naturalWidth || 800;
        const h = img.naturalHeight || 340;
        const canvas = document.createElement('canvas');
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = chartData.themeBg || '#FAF8F5';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, w, h);
        return { dataUrl: canvas.toDataURL('image/png'), width: w, height: h };
      }

      async function rasterizeCompositeReport(scale = 2) {
        const rendered = [];
        let maxW = 820;
        let totalH = 72;
        const gap = 16;
        for (const item of chartData.charts) {
          const img = await svgToImage(item.svg);
          const w = img.naturalWidth || 800;
          const h = img.naturalHeight || 340;
          maxW = Math.max(maxW, w);
          totalH += h + gap;
          rendered.push({ img, w, h });
        }
        const canvas = document.createElement('canvas');
        canvas.width = maxW * scale;
        canvas.height = totalH * scale;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = chartData.themeBg || '#FAF8F5';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.fillStyle = chartData.themeText || '#1F2421';
        ctx.font = 'bold 20px Georgia, serif';
        ctx.fillText('VibeLog Analytics Report (2x High-DPI)', 24, 38);

        let y = 64;
        for (const r of rendered) {
          const x = Math.round((maxW - r.w) / 2);
          ctx.drawImage(r.img, x, y, r.w, r.h);
          y += r.h + gap;
        }
        return canvas.toDataURL('image/png');
      }

      function normalizeBlobToPngDataUrl(blob) {
        return new Promise((resolve, reject) => {
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = img.naturalWidth || img.width;
              canvas.height = img.naturalHeight || img.height;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0);
              resolve(canvas.toDataURL('image/png'));
            } catch (e) {
              reject(e);
            } finally {
              URL.revokeObjectURL(url);
            }
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Could not decode pasted clipboard image'));
          };
          img.src = url;
        });
      }

      document.addEventListener('paste', async (ev) => {
        const items = ev.clipboardData && ev.clipboardData.items ? Array.from(ev.clipboardData.items) : [];
        const imageItem = items.find((it) => it.type && it.type.startsWith('image/'));
        if (!imageItem) return;
        const entryId = entrySelect.value;
        if (!entryId) {
          pasteStatus.textContent = 'No entry available to attach screenshot.';
          return;
        }
        ev.preventDefault();
        const blob = imageItem.getAsFile();
        if (!blob) return;
        try {
          const pngDataUrl = await normalizeBlobToPngDataUrl(blob);
          const approxBytes = Math.floor((pngDataUrl.split(',')[1] || '').length * 0.75);
          if (approxBytes > 5 * 1024 * 1024) {
            pasteStatus.textContent = 'Pasted PNG exceeds 5 MB limit.';
            return;
          }
          pendingAttachment = { entryId, pngBase64: pngDataUrl };
          previewImg.src = pngDataUrl;
          previewMeta.textContent = 'Entry: ' + entryId + ' | Normalized PNG (~' + Math.round(approxBytes / 1024) + ' KB)';
          modal.classList.add('open');
        } catch (err) {
          pasteStatus.textContent = err.message;
        }
      });

      document.getElementById('btn-cancel-paste').addEventListener('click', () => {
        pendingAttachment = null;
        previewImg.removeAttribute('src');
        modal.classList.remove('open');
      });

      document.getElementById('btn-confirm-paste').addEventListener('click', () => {
        if (!pendingAttachment || !vscode) return;
        vscode.postMessage({
          type: 'confirmAttachment',
          entryId: pendingAttachment.entryId,
          pngBase64: pendingAttachment.pngBase64,
        });
        pendingAttachment = null;
        previewImg.removeAttribute('src');
        modal.classList.remove('open');
      });

      for (const btn of document.querySelectorAll('.btn-save-svg')) {
        btn.addEventListener('click', () => {
          const chartName = btn.getAttribute('data-chart');
          const found = chartData.charts.find((c) => c.key === chartName);
          if (found && vscode) {
            vscode.postMessage({ type: 'saveChartAsset', chartName, format: 'svg', data: found.svg });
          }
        });
      }

      for (const btn of document.querySelectorAll('.btn-save-png')) {
        btn.addEventListener('click', async () => {
          const chartName = btn.getAttribute('data-chart');
          const found = chartData.charts.find((c) => c.key === chartName);
          if (found && vscode) {
            const { dataUrl } = await rasterizeSvgToPng(found.svg, 2);
            vscode.postMessage({ type: 'saveChartAsset', chartName, format: 'png', data: dataUrl });
          }
        });
      }

      document.getElementById('btn-save-composite').addEventListener('click', async () => {
        if (!vscode) return;
        const dataUrl = await rasterizeCompositeReport(2);
        vscode.postMessage({ type: 'saveChartAsset', chartName: 'full-report', format: 'png', data: dataUrl });
      });

      document.getElementById('btn-export-bundle').addEventListener('click', async () => {
        if (!vscode) return;
        const pngAssets = {};
        for (const c of chartData.charts) {
          const { dataUrl } = await rasterizeSvgToPng(c.svg, 2);
          pngAssets[c.key] = dataUrl;
        }
        pngAssets['full-report'] = await rasterizeCompositeReport(2);
        vscode.postMessage({ type: 'exportBundle', pngAssets });
      });

      document.getElementById('btn-refresh').addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'refresh' });
      });
    })();
  </script>
</body>
</html>`;
}

module.exports = {
  buildDashboardCsp,
  buildDashboardHtml,
  escapeHtml,
  renderEntryRowsHtml,
};
