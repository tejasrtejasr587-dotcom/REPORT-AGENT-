'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { analyzeEntries } = require('../core/analyzer');
const { SUPPORTED_QUESTIONS, askCoach } = require('../core/coach');
const { applyCompoundChanges, previewCompoundChanges } = require('../core/compounder');
const { resolveConfig } = require('../core/config');
const { exportReportBundle } = require('../core/export');
const { migrateLegacyLog } = require('../core/migration');
const { createRedactor, scanTextForSecrets } = require('../core/redactor');
const { getTelemetryPaths, readEntries } = require('../core/telemetry');
const { createClock } = require('../core/time');
const { applyMcpConfigEdit, previewMcpConfigEdit } = require('../mcp/server');
const { collectDiagnosticsSnapshot } = require('./diagnosticsSnapshot');
const { captureGitEnd, captureGitStart } = require('./gitSnapshot');
const { createSessionManager } = require('./sessionManager');
const { createDashboardController } = require('./webviewPanel');

const activeRedactors = new Set();

const USER_SETTING_KEYS = {
  capture: ['mcpEnabled', 'autoCaptureEnabled'],
  scoring: [
    'worked',
    'partly',
    'failed',
    'retryPenalty',
    'errorFixedBonusPerError',
    'errorFixedCap',
    'errorAddedPenaltyPerError',
    'errorAddedCap',
  ],
  detectors: [
    'retryJaccardThreshold',
    'retryWindowMinutes',
    'retryPrefixChars',
    'vaguePromptChars',
  ],
  analytics: [
    'rollingWindowDays',
    'minWindowEntries',
    'alertDropThreshold',
    'minLessonsEntriesPerSide',
  ],
  redaction: ['customPatterns', 'workerTimeoutMs'],
  ui: ['theme'],
};

function getPrimaryWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

/**
 * Extracts ONLY user/application-scoped settings from VS Code configuration
 * (`inspect(...).globalValue`), ensuring workspace `.vscode/settings.json`
 * cannot sneak in capture opt-ins or bypass `.vibelog/config.json` precedence.
 */
function readUserSettingsFromVscode() {
  const cfg = vscode.workspace.getConfiguration('vibelog');
  const userSettings = {};

  for (const [section, keys] of Object.entries(USER_SETTING_KEYS)) {
    const sectionObj = {};
    for (const key of keys) {
      const inspected = cfg.inspect(`${section}.${key}`);
      if (inspected && inspected.globalValue !== undefined) {
        sectionObj[key] = inspected.globalValue;
      }
    }
    if (Object.keys(sectionObj).length > 0) {
      userSettings[section] = sectionObj;
    }
  }

  return userSettings;
}

function detectIde() {
  const appName = (vscode.env && vscode.env.appName ? vscode.env.appName : '').toLowerCase();
  if (appName.includes('antigravity')) {
    return 'antigravity';
  }
  if (appName.includes('visual studio code') || appName.includes('vscode')) {
    return 'vscode';
  }
  return null;
}

async function appendVibelogToGitignore(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  let existing = '';
  try {
    existing = await fs.readFile(gitignorePath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === '.vibelog' || l === '.vibelog/' || l === '/.vibelog' || l === '/.vibelog/')) {
    return false;
  }
  const needsNewline = existing.length > 0 && !existing.endsWith('\n');
  const addition = `${needsNewline ? '\n' : ''}.vibelog/\n`;
  await fs.writeFile(gitignorePath, existing + addition, 'utf8');
  return true;
}

function activate(context) {
  const outputChannel = vscode.window.createOutputChannel('VibeLog');
  const clock = createClock();

  let currentResolved = resolveConfig({
    workspaceRoot: getPrimaryWorkspaceRoot(),
    isTrusted: vscode.workspace.isTrusted,
    userSettings: readUserSettingsFromVscode(),
  });

  const redactor = createRedactor({
    customPatterns: currentResolved.config.redaction.customPatterns,
    workerTimeoutMs: currentResolved.config.redaction.workerTimeoutMs,
  });
  activeRedactors.add(redactor);

  const sessionManager = createSessionManager({
    workspaceState: context.workspaceState,
    redactor,
    clock,
    captureGitStart,
    captureGitEnd,
    collectDiagnosticsSnapshot,
    detectIde,
  });

  const dashboardController = createDashboardController({
    getWorkspaceRoot: getPrimaryWorkspaceRoot,
    getResolvedConfig: () => currentResolved,
    outputChannel,
    clock,
  });

  function refreshConfig(notifyWarnings = true) {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    currentResolved = resolveConfig({
      workspaceRoot,
      isTrusted: vscode.workspace.isTrusted,
      userSettings: readUserSettingsFromVscode(),
    });
    redactor.updateConfig({
      customPatterns: currentResolved.config.redaction.customPatterns,
      workerTimeoutMs: currentResolved.config.redaction.workerTimeoutMs,
    });

    for (const warning of currentResolved.warnings) {
      outputChannel.appendLine(`[config] ${warning}`);
    }
    if (notifyWarnings && currentResolved.warnings.length > 0) {
      vscode.window.showWarningMessage(
        `VibeLog config notice (${currentResolved.warnings.length}): ${currentResolved.warnings[0]}`
      );
    }
    return currentResolved;
  }

  async function runProposeGitignore() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot modify .gitignore in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      'Add .vibelog/ to .gitignore so local logs and backups are not committed?',
      { modal: true },
      'Add .vibelog/ to .gitignore'
    );
    if (choice !== 'Add .vibelog/ to .gitignore') {
      return;
    }
    const added = await appendVibelogToGitignore(workspaceRoot);
    vscode.window.showInformationMessage(
      added
        ? 'VibeLog: Added .vibelog/ to .gitignore.'
        : 'VibeLog: .vibelog/ is already listed in .gitignore.'
    );
  }

  async function runScanLegacySecrets() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const { logPath } = getTelemetryPaths(workspaceRoot);
    let raw;
    try {
      raw = await fs.readFile(logPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        vscode.window.showInformationMessage('VibeLog: No .vibelog/log.txt file found.');
        return;
      }
      throw err;
    }

    const scan = scanTextForSecrets(raw);
    if (!scan.hasFindings) {
      vscode.window.showInformationMessage(
        'VibeLog: No built-in secret patterns detected in .vibelog/log.txt.'
      );
      return;
    }

    outputChannel.appendLine(
      `[secret-scan] Detected ${scan.findings.length} potential secret(s) in .vibelog/log.txt (read-only; file not modified).`
    );
    for (const f of scan.findings) {
      outputChannel.appendLine(`  line ${f.line}: ${f.type} (${f.preview})`);
    }

    const action = await vscode.window.showWarningMessage(
      `VibeLog detected ${scan.findings.length} potential secret(s) in legacy .vibelog/log.txt. Existing logs were NOT modified.`,
      'Propose .gitignore',
      'Show Details'
    );
    if (action === 'Propose .gitignore') {
      await runProposeGitignore();
    } else if (action === 'Show Details') {
      outputChannel.show(true);
    }
  }

  async function runMigrateLegacy() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot migrate workspace logs in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    refreshConfig(false);
    try {
      const result = await migrateLegacyLog(workspaceRoot, { redactor, clock });
      if (!result.foundLegacyLog) {
        vscode.window.showInformationMessage('VibeLog: No legacy .vibelog/log.txt found.');
        return;
      }
      outputChannel.appendLine(
        `[migration] Backup: ${result.backupDir}; migrated=${result.migratedCount}, skipped=${result.skippedCount}`
      );
      if (result.secretScan.hasFindings) {
        const msg = `VibeLog migrated ${result.migratedCount} entries (backup created) and detected ${result.secretScan.findings.length} potential secret(s) in legacy log.txt (redacted in telemetry.jsonl; log.txt left untouched).`;
        const actions = result.proposeGitignore ? ['Add .vibelog/ to .gitignore'] : [];
        const picked = await vscode.window.showWarningMessage(msg, ...actions);
        if (picked === 'Add .vibelog/ to .gitignore') {
          await runProposeGitignore();
        }
      } else {
        vscode.window.showInformationMessage(
          `VibeLog migration complete: ${result.migratedCount} migrated, ${result.skippedCount} already present. Backup saved.`
        );
      }
    } catch (err) {
      outputChannel.appendLine(`[migration-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog migration aborted safely: ${err.message}`);
    }
  }

  function runValidateConfig() {
    const resolved = refreshConfig(false);
    if (resolved.warnings.length === 0) {
      vscode.window.showInformationMessage(
        `VibeLog config valid (trusted=${resolved.capabilities.trusted}, ide=${detectIde() || 'null'}, theme=${resolved.config.ui.theme}).`
      );
    } else {
      outputChannel.show(true);
      vscode.window.showWarningMessage(
        `VibeLog config validated with ${resolved.warnings.length} warning(s). See VibeLog output.`
      );
    }
  }

  async function runStartSession() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot start a session or snapshot git in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const prompt = await vscode.window.showInputBox({
      prompt: 'Enter task prompt for this VibeLog session',
      placeHolder: 'Describe what you are asking the assistant to do...',
    });
    if (prompt === undefined) {
      return;
    }
    const tagsRaw = await vscode.window.showInputBox({
      prompt: 'Optional comma-separated tags (leave empty for none)',
      placeHolder: 'auth, bugfix',
    });
    if (tagsRaw === undefined) {
      return;
    }
    const tags = tagsRaw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const activeEditor = vscode.window.activeTextEditor;
    const activeFile = activeEditor ? activeEditor.document.uri.fsPath : null;
    const language = activeEditor ? activeEditor.document.languageId : null;
    const wsName = vscode.workspace.workspaceFolders?.[0]?.name || null;

    try {
      const started = await sessionManager.startSession({
        workspaceRoot,
        workspaceName: wsName,
        isTrusted: vscode.workspace.isTrusted,
        prompt,
        tags,
        model: null,
        activeFile,
        language,
      });
      vscode.window.showInformationMessage(`VibeLog session started (${started.entry_id}).`);
    } catch (err) {
      vscode.window.showErrorMessage(`VibeLog Start Session aborted: ${err.message}`);
    }
  }

  async function runEndSession() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot end a session or write workspace logs in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }

    refreshConfig(false);
    const output = await vscode.window.showInputBox({
      prompt: 'Enter outcome summary for this VibeLog session',
      placeHolder: 'What changed or resulted?',
    });
    if (output === undefined) {
      return;
    }
    const pickedRating = await vscode.window.showQuickPick(
      ['worked', 'partly', 'failed', 'unrated'],
      { placeHolder: 'Rate this session outcome' }
    );
    if (!pickedRating) {
      return;
    }
    const rating = pickedRating === 'unrated' ? null : pickedRating;

    try {
      const ended = await sessionManager.endSession({
        workspaceRoot,
        isTrusted: vscode.workspace.isTrusted,
        config: currentResolved.config,
        output,
        rating,
      });
      vscode.window.showInformationMessage(
        `VibeLog session ended (${ended.entry_id}, score=${ended.score ?? 'unrated'}).`
      );
    } catch (err) {
      vscode.window.showErrorMessage(`VibeLog End Session aborted: ${err.message}`);
    }
  }

  async function runAnalyzeWorkspace() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    const { entries, warnings } = await readEntries(workspaceRoot, { includeWarnings: true });
    for (const w of warnings) {
      outputChannel.appendLine(`[telemetry] ${w}`);
    }
    const analysis = analyzeEntries(entries, currentResolved.config);
    outputChannel.appendLine(
      `[analysis] entries=${analysis.summary.totalEntries} scored=${analysis.summary.scoredEntries} mean=${analysis.summary.overallMeanScore !== null ? analysis.summary.overallMeanScore.toFixed(2) : 'n/a'} alert=${analysis.regressionAlert.triggered}`
    );
    outputChannel.show(true);
    if (analysis.regressionAlert.triggered) {
      vscode.window.showWarningMessage(
        `VibeLog Regression Alert: ${analysis.regressionAlert.reason}`
      );
    } else {
      vscode.window.showInformationMessage(
        `VibeLog analyzed ${analysis.summary.totalEntries} entries (mean score: ${analysis.summary.overallMeanScore !== null ? analysis.summary.overallMeanScore.toFixed(1) : 'n/a'}).`
      );
    }
  }

  async function runExportBundle() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot export workspace report bundles in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    const entries = await readEntries(workspaceRoot);
    const result = await exportReportBundle(workspaceRoot, entries, currentResolved.config, {
      clock,
    });
    vscode.window.showInformationMessage(
      `VibeLog exported report bundle (${result.writtenFiles.length} files) to ${result.bundleDir}`
    );
  }

  async function runAskCoach() {
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    const picked = await vscode.window.showQuickPick(
      [...SUPPORTED_QUESTIONS, 'Enter custom question...'],
      { placeHolder: 'Ask your VibeLog telemetry (deterministic, evidence-cited)' }
    );
    if (!picked) {
      return;
    }
    let question = picked;
    if (picked === 'Enter custom question...') {
      const custom = await vscode.window.showInputBox({
        prompt: 'Enter analytical question for VibeLog Coach',
        placeHolder: SUPPORTED_QUESTIONS[0],
      });
      if (!custom) return;
      question = custom;
    }
    const entries = await readEntries(workspaceRoot);
    const res = askCoach(question, entries, currentResolved.config);
    outputChannel.appendLine(`[coach] Q: ${question}`);
    outputChannel.appendLine(`[coach] Status: ${res.status}`);
    outputChannel.appendLine(`[coach] A: ${res.answer}`);
    outputChannel.show(true);
    vscode.window.showInformationMessage(res.answer.slice(0, 240));
  }

  async function runCompoundLessons() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot compound LESSONS.md or AGENTS.md in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    refreshConfig(false);
    const entries = await readEntries(workspaceRoot);
    try {
      const preview = await previewCompoundChanges(
        workspaceRoot,
        entries,
        currentResolved.config
      );
      outputChannel.appendLine(`[compounder] Proposed lesson_version: ${preview.lessonVersion}`);
      outputChannel.appendLine(preview.agentsDiff);
      outputChannel.show(true);

      const choice = await vscode.window.showInformationMessage(
        `Update .vibelog/LESSONS.md and the managed VIBELOG block in AGENTS.md? Review diff in VibeLog output first.`,
        { modal: true },
        'Approve & Apply'
      );
      if (choice !== 'Approve & Apply') {
        return;
      }
      const applied = await applyCompoundChanges(workspaceRoot, preview, {
        approved: true,
        isTrusted: vscode.workspace.isTrusted,
      });
      vscode.window.showInformationMessage(
        `VibeLog compounded lessons (${applied.lessonVersion}) to LESSONS.md and AGENTS.md.`
      );
    } catch (err) {
      outputChannel.appendLine(`[compounder-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog Compounder aborted: ${err.message}`);
    }
  }

  async function runConfigureMcp() {
    if (!vscode.workspace.isTrusted) {
      vscode.window.showWarningMessage(
        'VibeLog cannot configure local MCP integration in an untrusted workspace.'
      );
      return;
    }
    const workspaceRoot = getPrimaryWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('VibeLog: Open a folder workspace first.');
      return;
    }
    const resolved = refreshConfig(false);
    if (!resolved.capabilities.canRunMcpHooks) {
      vscode.window.showWarningMessage(
        'Enable "vibelog.capture.mcpEnabled": true in your VS Code User Settings before configuring MCP.'
      );
      return;
    }
    const targetConfigPath = path.join(workspaceRoot, '.vscode', 'mcp.json');
    try {
      const preview = await previewMcpConfigEdit({
        targetConfigPath,
        workspaceRoot,
      });
      outputChannel.appendLine(`[mcp-config] Proposed edit for ${targetConfigPath}:`);
      outputChannel.appendLine(preview.nextText);
      outputChannel.show(true);

      const choice = await vscode.window.showInformationMessage(
        `Write VibeLog MCP server entry into ${targetConfigPath}? Preview shown in VibeLog output.`,
        { modal: true },
        'Approve MCP Config Write'
      );
      if (choice !== 'Approve MCP Config Write') {
        return;
      }
      await applyMcpConfigEdit(preview, {
        approved: true,
        isTrusted: vscode.workspace.isTrusted,
      });
      vscode.window.showInformationMessage(`VibeLog updated ${targetConfigPath}.`);
    } catch (err) {
      outputChannel.appendLine(`[mcp-config-error] ${err.message}`);
      vscode.window.showErrorMessage(`VibeLog MCP configuration failed: ${err.message}`);
    }
  }

  refreshConfig(true);

  context.subscriptions.push(
    outputChannel,
    dashboardController,
    {
      dispose: () => {
        activeRedactors.delete(redactor);
        redactor.dispose().catch(() => {});
      },
    },
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      refreshConfig(true);
      dashboardController.refreshIfOpen().catch(() => {});
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('vibelog')) {
        refreshConfig(true);
        dashboardController.refreshIfOpen().catch(() => {});
      }
    }),
    vscode.commands.registerCommand('vibelog.startSession', runStartSession),
    vscode.commands.registerCommand('vibelog.endSession', runEndSession),
    vscode.commands.registerCommand('vibelog.analyzeWorkspace', runAnalyzeWorkspace),
    vscode.commands.registerCommand('vibelog.openDashboard', () => dashboardController.openDashboard()),
    vscode.commands.registerCommand('vibelog.exportBundle', runExportBundle),
    vscode.commands.registerCommand('vibelog.askCoach', runAskCoach),
    vscode.commands.registerCommand('vibelog.compoundLessons', runCompoundLessons),
    vscode.commands.registerCommand('vibelog.configureMcp', runConfigureMcp),
    vscode.commands.registerCommand('vibelog.migrateLegacy', runMigrateLegacy),
    vscode.commands.registerCommand('vibelog.scanLegacySecrets', runScanLegacySecrets),
    vscode.commands.registerCommand('vibelog.validateConfig', runValidateConfig),
    vscode.commands.registerCommand('vibelog.proposeGitignore', runProposeGitignore)
  );
}

async function deactivate() {
  const disposals = [];
  for (const r of activeRedactors) {
    activeRedactors.delete(r);
    disposals.push(r.dispose().catch(() => {}));
  }
  await Promise.all(disposals);
}

module.exports = {
  activate,
  appendVibelogToGitignore,
  deactivate,
  detectIde,
  readUserSettingsFromVscode,
};
