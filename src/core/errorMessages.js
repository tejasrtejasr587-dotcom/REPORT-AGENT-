'use strict';

/**
 * Plain-English user-facing error catalog for VibeLog.
 * Guarantees concise titles (< 60 chars), actionable steps (>= 2), zero paths,
 * zero stack traces, and zero internal technical jargon.
 */

const ERROR_CODES = Object.freeze({
  REDACTION_FAILED: 'REDACTION_FAILED',
  REDACTION_TIMEOUT: 'REDACTION_TIMEOUT',
  LOCK_TIMEOUT: 'LOCK_TIMEOUT',
  LOCK_STALE_RECOVERY: 'LOCK_STALE_RECOVERY',
  GIT_NOT_FOUND: 'GIT_NOT_FOUND',
  GIT_UNBORN_HEAD: 'GIT_UNBORN_HEAD',
  GIT_TIMEOUT: 'GIT_TIMEOUT',
  NO_ACTIVE_SESSION: 'NO_ACTIVE_SESSION',
  SESSION_ALREADY_ACTIVE: 'SESSION_ALREADY_ACTIVE',
  TELEMETRY_WRITE_FAILED: 'TELEMETRY_WRITE_FAILED',
  EXPORT_FOLDER_CREATE_FAILED: 'EXPORT_FOLDER_CREATE_FAILED',
  PNG_INVALID: 'PNG_INVALID',
  PNG_TOO_LARGE: 'PNG_TOO_LARGE',
  PATH_TRAVERSAL_BLOCKED: 'PATH_TRAVERSAL_BLOCKED',
  MIGRATION_BACKUP_FAILED: 'MIGRATION_BACKUP_FAILED',
  WORKSPACE_UNTRUSTED: 'WORKSPACE_UNTRUSTED',
  CONFIG_INVALID_VALUE: 'CONFIG_INVALID_VALUE',
  WORKER_CRASHED: 'WORKER_CRASHED',
});

const ERROR_CATALOG = Object.freeze({
  [ERROR_CODES.REDACTION_FAILED]: {
    title: 'Could not check your text for secrets',
    body: 'VibeLog stopped before saving anything so private tokens stay protected.',
    steps: [
      'Check your custom secret filter rules in User Settings for syntax mistakes.',
      'Remove or simplify any complex custom pattern and try your action again.',
    ],
    severity: 'error',
    canRetry: true,
  },
  [ERROR_CODES.REDACTION_TIMEOUT]: {
    title: 'Secret check took too long',
    body: 'A custom filter pattern timed out, so VibeLog aborted safely without writing data.',
    steps: [
      'Review recently added custom secret patterns for slow nested wildcards.',
      'Increase the secret-check timeout setting or shorten the note and retry.',
    ],
    severity: 'error',
    canRetry: true,
  },
  [ERROR_CODES.LOCK_TIMEOUT]: {
    title: 'Another VibeLog write is still in progress',
    body: 'VibeLog waited for another editor window to finish saving and stopped cleanly.',
    steps: [
      'Wait a few seconds for any other active editor action to complete.',
      'Run the command again once background activity settles.',
    ],
    severity: 'warning',
    canRetry: true,
  },
  [ERROR_CODES.LOCK_STALE_RECOVERY]: {
    title: 'Cleaned up an unfinished save marker',
    body: 'An earlier interrupted write left a stale marker behind and VibeLog recovered it.',
    steps: [
      'Your latest entry is safe to retry right now.',
      'Check your session status if you were in the middle of recording work.',
    ],
    severity: 'info',
    canRetry: true,
  },
  [ERROR_CODES.GIT_NOT_FOUND]: {
    title: 'Git is not available on this computer',
    body: 'VibeLog cannot read branch or file change details because Git was not found.',
    steps: [
      'Install Git for Windows or restart your editor after updating system PATH.',
      'You can keep logging sessions normally without Git details.',
    ],
    severity: 'info',
    canRetry: true,
  },
  [ERROR_CODES.GIT_UNBORN_HEAD]: {
    title: 'No commits in this repository yet',
    body: 'VibeLog tracked your working changes, though there is no first commit to compare against.',
    steps: [
      'Make an initial commit whenever you are ready to establish a history baseline.',
      'Continue recording sessions normally in the meantime.',
    ],
    severity: 'info',
    canRetry: false,
  },
  [ERROR_CODES.GIT_TIMEOUT]: {
    title: 'Git change check timed out',
    body: 'Reading repository status took too long, so VibeLog continued without Git numbers.',
    steps: [
      'Check whether another large Git operation is running in the background.',
      'Retry ending or checking your session once Git finishes.',
    ],
    severity: 'warning',
    canRetry: true,
  },
  [ERROR_CODES.NO_ACTIVE_SESSION]: {
    title: 'No active session is running right now',
    body: 'Start tracking a coding task first before adding notes or finishing a session.',
    steps: [
      'Open the VibeLog prompt bar and type "start" to begin tracking.',
      'Once a session is active, add notes or type "done it worked".',
    ],
    severity: 'warning',
    canRetry: false,
  },
  [ERROR_CODES.SESSION_ALREADY_ACTIVE]: {
    title: 'A VibeLog session is already in progress',
    body: 'Finish or check your current session before starting another one.',
    steps: [
      'Type "done it worked", "done partly", or "done it failed" to finish the current task.',
      'Or type "status" to inspect how long the active session has been running.',
    ],
    severity: 'warning',
    canRetry: false,
  },
  [ERROR_CODES.TELEMETRY_WRITE_FAILED]: {
    title: 'Could not save your session record',
    body: 'VibeLog could not write to the project data folder cleanly.',
    steps: [
      'Confirm the project folder is writable and not blocked by security software.',
      'Free up disk space if needed and retry saving the session.',
    ],
    severity: 'error',
    canRetry: true,
  },
  [ERROR_CODES.EXPORT_FOLDER_CREATE_FAILED]: {
    title: 'Could not create the export folder',
    body: 'VibeLog needed a new export folder inside the workspace but creation failed.',
    steps: [
      'Verify you have write permission inside the open project folder.',
      'Close any program locking workspace subfolders and try exporting again.',
    ],
    severity: 'error',
    canRetry: true,
  },
  [ERROR_CODES.PNG_INVALID]: {
    title: 'Clipboard item is not a valid PNG image',
    body: 'Only genuine PNG screenshots can be attached to a VibeLog session.',
    steps: [
      'Copy a fresh screenshot as a PNG image and paste again inside the dashboard.',
      'Avoid pasting plain text, SVG markup, or unsupported image formats.',
    ],
    severity: 'warning',
    canRetry: true,
  },
  [ERROR_CODES.PNG_TOO_LARGE]: {
    title: 'Screenshot exceeds the 5 MB size limit',
    body: 'VibeLog rejected the image so your local history folder stays fast and compact.',
    steps: [
      'Crop the screenshot or save a smaller PNG under 5 MB.',
      'Paste the smaller image again in the dashboard preview dialog.',
    ],
    severity: 'warning',
    canRetry: true,
  },
  [ERROR_CODES.PATH_TRAVERSAL_BLOCKED]: {
    title: 'Blocked an unsafe folder location',
    body: 'VibeLog stopped a request that pointed outside the allowed workspace area.',
    steps: [
      'Keep chart exports and attachments inside the active workspace.',
      'Retry using a standard built-in command or chart button.',
    ],
    severity: 'error',
    canRetry: false,
  },
  [ERROR_CODES.MIGRATION_BACKUP_FAILED]: {
    title: 'Could not back up existing logs first',
    body: 'VibeLog aborted log import so your existing text history stays completely untouched.',
    steps: [
      'Check folder write permissions in the current workspace.',
      'Make sure enough disk space is available for a safety backup and retry.',
    ],
    severity: 'error',
    canRetry: true,
  },
  [ERROR_CODES.WORKSPACE_UNTRUSTED]: {
    title: 'Workspace is currently restricted',
    body: 'VibeLog pauses writes, repository checks, and workspace rules until you trust this folder.',
    steps: [
      'Click "Manage Workspace Trust" in the editor banner if you recognize this project.',
      'Trust the folder first, then run your VibeLog command again.',
    ],
    severity: 'warning',
    canRetry: true,
  },
  [ERROR_CODES.CONFIG_INVALID_VALUE]: {
    title: 'Ignored an invalid setting value',
    body: 'One of your VibeLog settings was outside its allowed range, so safe defaults are active.',
    steps: [
      'Run "VibeLog: Validate Configuration" to inspect the notice in the output panel.',
      'Update the out-of-range setting in User Settings or workspace preferences.',
    ],
    severity: 'warning',
    canRetry: false,
  },
  [ERROR_CODES.WORKER_CRASHED]: {
    title: 'Secret filter restarted after stopping unexpectedly',
    body: 'VibeLog canceled the pending save to stay safe and started a fresh secret checker.',
    steps: [
      'Review any custom filter patterns in settings if this keeps happening.',
      'Retry your action now that the background checker has restarted.',
    ],
    severity: 'error',
    canRetry: true,
  },
});

const UNKNOWN_ERROR_FALLBACK = Object.freeze({
  title: 'Something went wrong with VibeLog',
  body: 'VibeLog stopped cleanly to protect your workspace data.',
  steps: [
    'Open the VibeLog output panel to view technical details for this event.',
    'Check that your workspace is trusted and retry the command.',
  ],
  severity: 'error',
  canRetry: true,
});

/**
 * Translates an internal VibeLog error code into plain-English copy with safe
 * recovery steps. Never throws, even on unknown or missing codes.
 *
 * @param {string | null | undefined} errorCode
 * @param {Record<string, any>} [_context]
 * @returns {{ title: string, body: string, steps: string[], severity: 'error' | 'warning' | 'info', canRetry: boolean }}
 */
function getErrorMessage(errorCode, _context = {}) {
  const key = typeof errorCode === 'string' ? errorCode.trim().toUpperCase() : '';
  const entry = Object.prototype.hasOwnProperty.call(ERROR_CATALOG, key)
    ? ERROR_CATALOG[key]
    : UNKNOWN_ERROR_FALLBACK;

  return {
    title: entry.title,
    body: entry.body,
    steps: [...entry.steps],
    severity: entry.severity,
    canRetry: entry.canRetry,
  };
}

module.exports = {
  ERROR_CODES,
  getErrorMessage,
};
