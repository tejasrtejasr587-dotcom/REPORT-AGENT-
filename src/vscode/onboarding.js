'use strict';

/**
 * 5-step interactive onboarding flow storing only completion and non-sensitive
 * goal preference inside `context.globalState` and gating `.vibelog/config.json`
 * updates strictly on an open, trusted workspace.
 */

const fs = require('node:fs/promises');
const path = require('node:path');

const ONBOARDING_DONE_KEY = 'vibelog.onboardingCompleted';
const ONBOARDING_USE_CASE_KEY = 'vibelog.primaryUseCase';

/**
 * Returns true if onboarding was previously completed or explicitly skipped.
 *
 * @param {{ globalState?: { get: (k: string, d?: any) => any } }} context
 * @returns {boolean}
 */
function hasCompletedOnboarding(context) {
  return Boolean(context?.globalState?.get(ONBOARDING_DONE_KEY, false));
}

/**
 * Clears stored onboarding state so users can re-run setup cleanly.
 *
 * @param {{ globalState?: { update: (k: string, v: any) => Promise<any> } }} context
 */
async function resetOnboardingState(context) {
  if (context?.globalState?.update) {
    await context.globalState.update(ONBOARDING_DONE_KEY, false);
    await context.globalState.update(ONBOARDING_USE_CASE_KEY, undefined);
  }
}

/**
 * Safely merges `ux.autoDetectCommit` into `.vibelog/config.json` ONLY when a
 * workspace folder exists and `isTrusted === true`.
 */
async function updateWorkspaceAutoDetectCommit(workspaceRoot, isTrusted, enabled) {
  if (!workspaceRoot || isTrusted !== true) {
    return { written: false, reason: !workspaceRoot ? 'no_workspace' : 'untrusted' };
  }
  const configPath = path.join(workspaceRoot, '.vibelog', 'config.json');
  let parsed = {};
  try {
    const existingText = await fs.readFile(configPath, 'utf8');
    const obj = JSON.parse(existingText);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = obj;
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      return { written: false, reason: 'invalid_existing_config' };
    }
  }

  const next = {
    ...parsed,
    ux: {
      ...(parsed.ux && typeof parsed.ux === 'object' && !Array.isArray(parsed.ux) ? parsed.ux : {}),
      autoDetectCommit: Boolean(enabled),
    },
  };

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { written: true, configPath };
}

/**
 * Runs the 5-step VibeLog onboarding workflow (Welcome -> Primary Use Case ->
 * Auto-detect Commit -> Optional Demo Data -> Ready).
 *
 * @param {{ globalState?: { get: Function, update: Function } }} context
 * @param {any} actionRouter
 * @param {{
 *   force?: boolean,
 *   vscodeApi?: any,
 *   workspaceRootFn?: () => string | null,
 *   isTrustedFn?: () => boolean,
 *   onOpenPromptBar?: () => void,
 *   onConfigUpdated?: () => void,
 * }} [options]
 */
async function runOnboarding(context, actionRouter, options = {}) {
  if (!options.force && hasCompletedOnboarding(context)) {
    return { skipped: true, reason: 'already_completed' };
  }

  const vsc = options.vscodeApi || require('vscode');
  const getWsRoot =
    typeof options.workspaceRootFn === 'function'
      ? options.workspaceRootFn
      : () => {
          const folders = vsc.workspace?.workspaceFolders;
          return folders && folders.length > 0 ? folders[0].uri.fsPath : null;
        };
  const getTrusted =
    typeof options.isTrustedFn === 'function'
      ? options.isTrustedFn
      : () => vsc.workspace?.isTrusted === true;

  // Step 1: Welcome
  const welcomeChoice = await vsc.window.showInformationMessage(
    'Welcome to VibeLog (1/5): Private, local-first AI coding telemetry & coaching. Set up in 30 seconds?',
    'Get Started',
    'Skip Setup'
  );
  if (welcomeChoice === 'Skip Setup') {
    await context?.globalState?.update(ONBOARDING_DONE_KEY, true);
    return { completed: false, skipped: true };
  }
  if (welcomeChoice !== 'Get Started') {
    return { completed: false, dismissed: true };
  }

  // Step 2: Primary Use Case (stored strictly as fixed enum string in globalState)
  const pickedGoal = await vsc.window.showQuickPick(
    [
      { label: 'Track AI coding sessions & scores', useCase: 'session_tracking' },
      { label: 'Spot recurring errors & retry habits', useCase: 'error_coaching' },
      { label: 'Export reports & charts for reviews', useCase: 'reporting' },
    ],
    {
      title: 'VibeLog Setup (2/5): Primary Use Case',
      placeHolder: 'Choose what you plan to focus on first',
    }
  );
  if (!pickedGoal) {
    return { completed: false, dismissed: true };
  }
  await context?.globalState?.update(ONBOARDING_USE_CASE_KEY, pickedGoal.useCase);

  // Step 3: Auto-detect Commit (workspace config write requires open trusted folder)
  const pickedCommit = await vsc.window.showQuickPick(
    [
      {
        label: 'Manual Prompt Bar only (Recommended)',
        description: 'Open VibeLog anytime with Ctrl+Alt+V',
        autoDetectCommit: false,
      },
      {
        label: 'Prompt me after Git commits',
        description: 'Ask to wrap up an active session when a commit lands',
        autoDetectCommit: true,
      },
    ],
    {
      title: 'VibeLog Setup (3/5): Git Commit Reminders',
      placeHolder: 'Enable commit-based session wrap-up reminders?',
    }
  );
  if (!pickedCommit) {
    return { completed: false, dismissed: true };
  }

  let commitSettingWritten = false;
  if (pickedCommit.autoDetectCommit) {
    const wsRoot = getWsRoot();
    const isTrusted = getTrusted();
    if (wsRoot && isTrusted) {
      const writeRes = await updateWorkspaceAutoDetectCommit(wsRoot, isTrusted, true);
      commitSettingWritten = writeRes.written;
      if (commitSettingWritten) {
        options.onConfigUpdated?.();
      }
    }
  }

  // Step 4: Optional Demo Data (protected by ActionRouter existing-log confirmation guard)
  const pickedDemo = await vsc.window.showQuickPick(
    [
      {
        label: 'Start fresh with my own sessions',
        description: 'No sample entries added',
        loadDemo: false,
      },
      {
        label: 'Load 30 sample demo sessions (14 days)',
        description: 'Explore charts, summaries, and Coach questions immediately',
        loadDemo: true,
      },
    ],
    {
      title: 'VibeLog Setup (4/5): Sample Demo Data',
      placeHolder: 'Would you like sample data loaded to explore features?',
    }
  );
  if (!pickedDemo) {
    return { completed: false, dismissed: true };
  }

  let demoResult = null;
  if (pickedDemo.loadDemo && actionRouter && typeof actionRouter.loadDemo === 'function') {
    demoResult = await actionRouter.loadDemo();
  }

  // Step 5: Ready
  await context?.globalState?.update(ONBOARDING_DONE_KEY, true);
  const readyAction = await vsc.window.showInformationMessage(
    'VibeLog is Ready (5/5)! Press Ctrl+Alt+V or click VibeLog in the status bar anytime to begin.',
    'Open Prompt Bar'
  );
  if (readyAction === 'Open Prompt Bar') {
    options.onOpenPromptBar?.();
  }

  return {
    completed: true,
    useCase: pickedGoal.useCase,
    autoDetectCommit: pickedCommit.autoDetectCommit,
    commitSettingWritten,
    demoResult,
  };
}

module.exports = {
  ONBOARDING_DONE_KEY,
  ONBOARDING_USE_CASE_KEY,
  hasCompletedOnboarding,
  resetOnboardingState,
  runOnboarding,
  updateWorkspaceAutoDetectCommit,
};
