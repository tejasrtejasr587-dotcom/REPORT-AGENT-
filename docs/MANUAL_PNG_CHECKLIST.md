# Manual High-DPI (2x) PNG Verification Checklist (Windows 11)

Run this manual visual checklist inside **VS Code (`1.146.0+`)** and **Antigravity IDE** on local Windows 11 after loading the extension host and opening **VibeLog: Open Analytics Dashboard**:

## 1. Strict CSP & Zero-Network Verification
- [ ] Open Webview Developer Tools (**Developer: Open Webview Developer Tools**).
- [ ] Check the **Console** tab: confirm zero CSP violations or inline script errors.
- [ ] Check the **Network** tab while opening the dashboard, exporting PNGs, and pasting an image: confirm zero outbound HTTP/HTTPS requests (`connect-src 'none'`).

## 2. High-DPI (`2x`) Individual & Composite PNG Export
- [ ] Click **Save PNG (2x)** on each of the 6 charts (`daily-score`, `before-after`, `waterfall`, `pareto`, `error-delta-histogram`, `hour-ide-heatmap`).
- [ ] Click **Save Full Report PNG (2x)** and **Export Report Bundle (SVGs + 2x PNGs)**.
- [ ] Inspect each generated `.png` under `.vibelog/exports/...` in Windows Photos / Edge:
  - [ ] Image pixel dimensions are exactly `2x` the SVG viewport (`1600x720` for `daily-score.png`, `1120x640` for `before-after.png`, `1520x680` for `waterfall.png` & `pareto.png`, `1520x640` for `error-delta-histogram.png`, `1640x500` for `hour-ide-heatmap.png`).
  - [ ] Serif headings and axis tick labels are sharp at 100% and 200% zoom with no clipping or overlapping text.
  - [ ] Empty calendar days in `daily-score.png` show true visual path gaps (no bridging segment across missing days).
  - [ ] `before-after.png` clearly displays the subtitle `Correlational comparison (not causal)`.
  - [ ] `full-report.png` renders all 6 charts stacked cleanly with readable header banner and zero transparent/missing background.

## 3. Theme Contrast Verification
- [ ] Repeat **Export Report Bundle** / **Save PNG (2x)** under all three `vibelog.ui.theme` settings:
  - [ ] `light-editorial`: warm `#FAF8F5` background, crisp `#1F2421` text, sage/terracotta bars.
  - [ ] `ide-sync`: `#1E1E1E` dark background, `#E6E6E6` text, zero unstyled transparent regions or broken `var(--vscode-...)` colors.
  - [ ] `print-ready`: `#FFFFFF` paper background, `#000000` ink, clear grayscale differentiation.

## 4. Paste Image Attachment & Preview Confirmation
- [ ] Copy a screenshot to the Windows clipboard (`Win+Shift+S` or PrtScn).
- [ ] Select a target `entry_id` in the dashboard and press `Ctrl+V`.
- [ ] Confirm the **Confirm Pasted Screenshot Attachment** preview modal appears with rendered PNG preview and byte count.
- [ ] Click **Cancel**: verify NO file is created in `.vibelog/media/` and no `attachment` event is appended to `.vibelog/telemetry.jsonl`.
- [ ] Paste again and click **Confirm & Save PNG**:
  - [ ] Verify `.vibelog/media/<entry_id>_1.png` exists on disk and opens cleanly as a valid PNG.
  - [ ] Verify `.vibelog/telemetry.jsonl` appended a compact `attachment` event and `.vibelog/log.txt` appended an `[UPDATE ...]` block without altering earlier `[ENTRY ...]` blocks.
  - [ ] Verify thumbnail renders inside the dashboard via `webview.asWebviewUri(...)` scoped strictly to `.vibelog/media`.
