'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const vscode = require('vscode');
const { analyzeEntries } = require('../core/analyzer');
const { renderAllCharts } = require('../core/charts');
const { buildDashboardHtml } = require('../core/dashboardHtml');
const { exportReportBundle, saveSingleChartAsset } = require('../core/export');
const { savePastedPngAttachment } = require('../core/media');
const { getTelemetryPaths, readEntries } = require('../core/telemetry');
const { createClock } = require('../core/time');

function createDashboardController({
  getWorkspaceRoot,
  getResolvedConfig,
  outputChannel,
  clock = createClock(),
}) {
  let activePanel = null;
  let activeWorkspaceRoot = null;

  async function renderPanel() {
    if (!activePanel || !activeWorkspaceRoot) {
      return;
    }

    const { config, capabilities } = getResolvedConfig();
    const { entries, warnings } = await readEntries(activeWorkspaceRoot, {
      includeWarnings: true,
    });
    for (const w of warnings) {
      outputChannel.appendLine(`[telemetry] ${w}`);
    }

    const themeName = config.ui.theme;
    const analysis = analyzeEntries(entries, config);
    const charts = renderAllCharts(analysis, { theme: themeName });

    // Map .vibelog/media/*.png paths to safe webview URIs scoped to localResourceRoots
    const mediaUriMap = {};
    for (const e of analysis.entries) {
      for (const relPath of e.screenshot_paths || []) {
        if (!mediaUriMap[relPath]) {
          const full = path.resolve(activeWorkspaceRoot, relPath);
          const mediaRoot = path.resolve(getTelemetryPaths(activeWorkspaceRoot).mediaDir);
          const cmpRoot = process.platform === 'win32' ? mediaRoot.toLowerCase() : mediaRoot;
          const cmpFull = process.platform === 'win32' ? full.toLowerCase() : full;
          if (cmpFull.startsWith(cmpRoot.endsWith(path.sep) ? cmpRoot : `${cmpRoot}${path.sep}`)) {
            mediaUriMap[relPath] = activePanel.webview
              .asWebviewUri(vscode.Uri.file(full))
              .toString();
          }
        }
      }
    }

    const nonce = crypto.randomBytes(16).toString('base64');
    activePanel.webview.html = buildDashboardHtml({
      cspSource: activePanel.webview.cspSource,
      nonce,
      analysis,
      charts,
      themeName,
      isTrusted: capabilities.trusted,
      mediaUriMap,
    });
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'refresh') {
      await renderPanel();
      return;
    }

    if (!vscode.workspace.isTrusted || !activeWorkspaceRoot) {
      vscode.window.showWarningMessage(
        'VibeLog: Write/export actions are disabled in untrusted workspaces.'
      );
      return;
    }

    try {
      if (msg.type === 'confirmAttachment') {
        const saved = await savePastedPngAttachment(
          activeWorkspaceRoot,
          {
            entry_id: msg.entryId,
            pngData: msg.pngBase64,
            confirmed: true,
          },
          { clock }
        );
        vscode.window.showInformationMessage(
          `VibeLog: Saved ${saved.relativePath} (${Math.round(saved.bytes / 1024)} KB).`
        );
        await renderPanel();
      } else if (msg.type === 'saveChartAsset') {
        const saved = await saveSingleChartAsset(
          activeWorkspaceRoot,
          {
            chartName: msg.chartName,
            format: msg.format,
            data: msg.data,
          },
          clock
        );
        vscode.window.showInformationMessage(`VibeLog: Saved ${saved.fileName}.`);
      } else if (msg.type === 'exportBundle') {
        const { config } = getResolvedConfig();
        const entries = await readEntries(activeWorkspaceRoot);
        const result = await exportReportBundle(activeWorkspaceRoot, entries, config, {
          clock,
          pngAssets: msg.pngAssets,
        });
        vscode.window.showInformationMessage(
          `VibeLog: Exported ${result.writtenFiles.length} files to ${result.bundleDir}`
        );
      }
    } catch (err) {
      outputChannel.appendLine(`[webview-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog Webview action failed: ${err.message}`);
    }
  }

  async function openDashboard() {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    const { mediaDir } = getTelemetryPaths(workspaceRoot);

    if (activePanel && activeWorkspaceRoot === workspaceRoot) {
      activePanel.reveal(vscode.ViewColumn.One);
      await renderPanel();
      return;
    }

    if (activePanel) {
      activePanel.dispose();
    }

    activeWorkspaceRoot = workspaceRoot;
    activePanel = vscode.window.createWebviewPanel(
      'vibelog.dashboard',
      'VibeLog Analytics',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        // Restrict strictly to .vibelog/media only
        localResourceRoots: [vscode.Uri.file(mediaDir)],
      }
    );

    activePanel.onDidDispose(() => {
      activePanel = null;
      activeWorkspaceRoot = null;
    });

    activePanel.webview.onDidReceiveMessage((msg) => {
      handleMessage(msg).catch((err) => {
        outputChannel.appendLine(`[webview-fatal] ${err.message}`);
      });
    });

    await renderPanel();
  }

  async function refreshIfOpen() {
    if (activePanel) {
      await renderPanel();
    }
  }

  function dispose() {
    if (activePanel) {
      activePanel.dispose();
      activePanel = null;
      activeWorkspaceRoot = null;
    }
  }

  return {
    dispose,
    openDashboard,
    refreshIfOpen,
  };
}

module.exports = {
  createDashboardController,
};
