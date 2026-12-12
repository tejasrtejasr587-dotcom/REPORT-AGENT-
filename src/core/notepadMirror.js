'use strict';

/**
 * Pure Core plain-English Windows Notepad mirror formatter and writer.
 * Zero external dependencies and zero `vscode` imports.
 * Uses fail-closed secret redaction, Windows CRLF (`\r\n`) output, and a
 * shared lockfile stored cleanly in `os.tmpdir()` (never in user Desktop).
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { withWriteLock } = require('./lock');
const { createClock, parseIsoWithOffset } = require('./time');

const NOTEPAD_SEPARATOR = '='.repeat(50);

/**
 * Validates that `rawPath` is either empty (disabled) or a safe absolute `.txt`
 * file path without control characters or relative ambiguities.
 *
 * @param {unknown} rawPath
 * @returns {{ valid: boolean, value: string, enabled: boolean, reason?: string }}
 */
function validateNotepadPath(rawPath) {
  if (rawPath === undefined || rawPath === null || rawPath === '') {
    return { valid: true, value: '', enabled: false };
  }
  if (typeof rawPath !== 'string') {
    return { valid: false, value: '', enabled: false, reason: 'notepad.filePath must be a string' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: '', enabled: false };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { valid: false, value: '', enabled: false, reason: 'notepad.filePath contains invalid control characters' };
  }
  if (/[\\/]$/.test(trimmed)) {
    return { valid: false, value: '', enabled: false, reason: 'notepad.filePath must point to a .txt file, not a directory' };
  }
  const isAbsWin = /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  const isAbsPosix = process.platform !== 'win32' && path.posix.isAbsolute(trimmed);
  if (!isAbsWin && !isAbsPosix) {
    return { valid: false, value: '', enabled: false, reason: 'notepad.filePath must be an absolute file path' };
  }
  if (path.extname(trimmed).toLowerCase() !== '.txt') {
    return { valid: false, value: '', enabled: false, reason: 'notepad.filePath must end with .txt' };
  }

  return {
    valid: true,
    value: path.normalize(trimmed),
    enabled: true,
  };
}

/**
 * Computes a deterministic lockfile path inside `os.tmpdir()` based on the
 * normalized lowercased target `.txt` file path so dotfiles never pollute user folders.
 *
 * @param {string} targetFilePath
 * @returns {string}
 */
function getNotepadLockPath(targetFilePath) {
  const resolved = path.resolve(String(targetFilePath));
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `vibelog-notepad-${hash}.lock`);
}

function toCrlf(text) {
  return String(text ?? '').replace(/\r?\n/g, '\r\n');
}

function formatReadableTimestamp(isoStr, clock = createClock()) {
  const source = typeof isoStr === 'string' && isoStr.trim() ? isoStr : clock.nowIso();
  const parsed = parseIsoWithOffset(source);
  if (!parsed) {
    return String(source);
  }
  const h24 = parsed.hour;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const hh = String(h12).padStart(2, '0');
  const mm = String(parsed.minute).padStart(2, '0');
  return `${parsed.dateKey} ${hh}:${mm} ${ampm}`;
}

function formatOutcomeLabel(rating) {
  if (rating === 'worked') return 'Worked';
  if (rating === 'partly') return 'Partly Worked';
  if (rating === 'failed') return 'Failed';
  return 'Unrated';
}

function formatCategoryLabel(category) {
  if (typeof category !== 'string') return '';
  const clean = category.trim().toLowerCase();
  if (clean === 'issue') return 'Issue Solved';
  if (clean === 'upgrade') return 'Upgrade';
  if (clean === 'feature') return 'Feature';
  if (clean === 'setup') return 'Setup';
  if (clean === 'other') return 'Other';
  return clean;
}

function formatResultLine({ eventType, rating, score }) {
  const scoreText =
    typeof score === 'number' && Number.isFinite(score) ? `${Math.round(score)}/100` : 'n/a';
  if (eventType === 'note') {
    return score !== null && score !== undefined
      ? `Note Added | Score: ${scoreText}`
      : 'Note Added';
  }
  if (eventType === 'attachment') {
    return score !== null && score !== undefined
      ? `Screenshot Attached | Score: ${scoreText}`
      : 'Screenshot Attached';
  }
  if (eventType === 'rating') {
    return `${formatOutcomeLabel(rating)} | Score: ${scoreText} (rating updated)`;
  }
  return `${formatOutcomeLabel(rating)} | Score: ${scoreText}`;
}

/**
 * Formats a session entry or compact update in plain English using Windows CRLF (`\r\n`)
 * with zero JSON, zero brackets metadata headers, and zero technical jargon.
 *
 * @param {Record<string, any>} payload
 * @param {ReturnType<typeof createClock>} [clock]
 * @returns {string}
 */
function formatNotepadBlock(payload = {}, clock = createClock()) {
  const entry = payload.entry && typeof payload.entry === 'object' ? payload.entry : payload;
  const eventType = payload.eventType || entry.event_type || 'session_end';
  const ts =
    payload.eventTimestamp ||
    entry.event_timestamp ||
    entry.timestamp ||
    entry.updated_at ||
    clock.nowIso();

  const dateLine = formatReadableTimestamp(ts, clock);
  const project = String(entry.workspace_name || 'unknown project').replace(/[\r\n]+/g, ' ').trim();
  const branch =
    entry.git && typeof entry.git.branch === 'string' && entry.git.branch.trim()
      ? entry.git.branch.replace(/[\r\n]+/g, ' ').trim()
      : null;
  const projectLine = branch ? `${project} (branch: ${branch})` : project;

  const resultLine = formatResultLine({
    eventType,
    rating: payload.rating !== undefined ? payload.rating : entry.rating,
    score: payload.score !== undefined ? payload.score : entry.score,
  });

  const fixed = Math.max(0, Number(entry.diagnostics?.errors_fixed) || 0);
  const added = Math.max(0, Number(entry.diagnostics?.errors_added) || 0);
  const errorsLine =
    eventType === 'note' || eventType === 'attachment'
      ? `${fixed} fixed, ${added} added (session total)`
      : `${fixed} fixed, ${added} added`;

  const categoryLabel = formatCategoryLabel(
    payload.category !== undefined ? payload.category : entry.category
  );

  const rawSummary = payload.summary !== undefined ? payload.summary : entry.summary;
  const summaryText =
    typeof rawSummary === 'string' && rawSummary.trim().length > 0 ? rawSummary.trim() : '';

  const rawSteps = Array.isArray(payload.steps)
    ? payload.steps
    : Array.isArray(entry.steps)
      ? entry.steps
      : [];
  const cleanSteps = rawSteps
    .filter((s) => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim());

  const promptText =
    typeof entry.prompt === 'string' && entry.prompt.trim().length > 0
      ? entry.prompt.trim()
      : '(no prompt recorded)';

  const noteParts = [];
  if (typeof payload.noteText === 'string' && payload.noteText.trim().length > 0) {
    noteParts.push(payload.noteText.trim());
  } else if (eventType === 'attachment' && Array.isArray(payload.screenshotPaths || entry.screenshot_paths)) {
    const shots = payload.screenshotPaths || entry.screenshot_paths;
    if (shots.length > 0) {
      noteParts.push(`Attached image: ${shots.join(', ')}`);
    }
  } else {
    if (typeof entry.output === 'string' && entry.output.trim().length > 0) {
      noteParts.push(entry.output.trim());
    }
    if (Array.isArray(entry.notes) && entry.notes.length > 0) {
      for (const n of entry.notes) {
        if (n && typeof n.text === 'string' && n.text.trim()) {
          noteParts.push(`Note: ${n.text.trim()}`);
        }
      }
    }
  }
  const notesOutputText = noteParts.length > 0 ? noteParts.join('\r\n') : '(none)';

  const lines = [
    NOTEPAD_SEPARATOR,
    `DATE:    ${dateLine}`,
    `PROJECT: ${projectLine}`,
    `RESULT:  ${resultLine}`,
    `ERRORS:  ${errorsLine}`,
  ];
  if (categoryLabel) {
    lines.push(`CATEGORY: ${categoryLabel}`);
  }
  lines.push('PROMPT:', toCrlf(promptText));
  if (summaryText) {
    lines.push('SUMMARY:', toCrlf(summaryText));
  }
  if (cleanSteps.length > 0) {
    lines.push('STEPS TAKEN:');
    cleanSteps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${toCrlf(step)}`);
    });
  }
  lines.push('NOTES / OUTPUT:', toCrlf(notesOutputText), NOTEPAD_SEPARATOR, '');

  return `${lines.join('\r\n')}\r\n`;
}

function buildInitialHeader(clock = createClock()) {
  return [
    'VIBELOG PLAIN-TEXT SESSION LOG',
    `Created: ${formatReadableTimestamp(clock.nowIso(), clock)}`,
    'All entries are appended automatically after secret redaction.',
    '',
    '',
  ].join('\r\n');
}

async function prepareFileBeforeAppend(filePath, clock) {
  let stat = null;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }

  if (!stat || stat.size === 0) {
    return buildInitialHeader(clock);
  }

  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(1);
    await fh.read(buf, 0, 1, stat.size - 1);
    return buf[0] === 0x0a ? '' : '\r\n';
  } finally {
    await fh.close();
  }
}

/**
 * Ensures the target `.txt` file and its parent directory exist cleanly with a
 * plain-English header when missing or empty, under the shared temp write lock.
 *
 * @param {string} filePath
 * @param {{ clock?: ReturnType<typeof createClock>, lockOptions?: Record<string, any> }} [options]
 */
async function ensureNotepadFile(filePath, options = {}) {
  const check = validateNotepadPath(filePath);
  if (!check.valid || !check.enabled) {
    throw new Error(check.reason || 'A valid absolute .txt file path is required');
  }

  const clock = options.clock || createClock();
  const lockOptions = options.lockOptions || {};
  const targetPath = check.value;
  const lockPath = getNotepadLockPath(targetPath);

  await withWriteLock(
    lockPath,
    async () => {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      let stat = null;
      try {
        stat = await fs.stat(targetPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (!stat || stat.size === 0) {
        await fs.writeFile(targetPath, buildInitialHeader(clock), 'utf8');
      }
    },
    lockOptions
  );

  return { filePath: targetPath, lockPath };
}

/**
 * Redacts all user strings fail-closed via `redactor.redactText()` BEFORE
 * acquiring the write lock or creating files, then appends a CRLF plain-English
 * record to `filePath` under the shared temp lockfile.
 *
 * @param {{
 *   filePath: string,
 *   entry?: Record<string, any>,
 *   eventType?: 'session_end' | 'rating' | 'note' | 'attachment' | 'manual' | string,
 *   noteText?: string,
 *   eventTimestamp?: string,
 *   rating?: string | null,
 *   score?: number | null,
 *   screenshotPaths?: string[],
 *   redactor: any,
 *   clock?: ReturnType<typeof createClock>,
 *   lockOptions?: Record<string, any>,
 * }} params
 */
async function appendToNotepadMirror(params = {}) {
  const {
    filePath,
    entry = {},
    eventType,
    noteText,
    eventTimestamp,
    rating,
    score,
    category,
    summary,
    steps,
    screenshotPaths,
    redactor,
    clock = createClock(),
    lockOptions = {},
  } = params;

  const check = validateNotepadPath(filePath);
  if (!check.valid) {
    throw new Error(check.reason || 'Invalid notepad file path');
  }
  if (!check.enabled) {
    return { written: false, skipped: true, reason: 'not_configured' };
  }

  if (!redactor || typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: a valid redactor instance is required for Notepad mirror writes');
  }

  // Fail-closed redaction BEFORE acquiring lock or touching filesystem
  const safePrompt =
    typeof entry.prompt === 'string' && entry.prompt.length > 0
      ? (await redactor.redactText(entry.prompt)).text
      : entry.prompt;
  const safeOutput =
    typeof entry.output === 'string' && entry.output.length > 0
      ? (await redactor.redactText(entry.output)).text
      : entry.output;
  const safeNoteText =
    typeof noteText === 'string' && noteText.length > 0
      ? (await redactor.redactText(noteText)).text
      : noteText;

  const rawSummary = summary !== undefined ? summary : entry.summary;
  const safeSummary =
    typeof rawSummary === 'string' && rawSummary.length > 0
      ? (await redactor.redactText(rawSummary)).text
      : rawSummary;

  const rawSteps = Array.isArray(steps) ? steps : Array.isArray(entry.steps) ? entry.steps : [];
  const safeSteps = [];
  for (const step of rawSteps) {
    if (typeof step === 'string' && step.trim().length > 0) {
      safeSteps.push((await redactor.redactText(step.trim())).text);
    }
  }

  const safeNotes = [];
  if (Array.isArray(entry.notes)) {
    for (const n of entry.notes) {
      if (n && typeof n.text === 'string' && n.text.length > 0) {
        const redactedItem = (await redactor.redactText(n.text)).text;
        safeNotes.push({ ...n, text: redactedItem });
      }
    }
  }

  const redactedEntry = {
    ...entry,
    prompt: safePrompt,
    output: safeOutput,
    summary: safeSummary,
    steps: safeSteps,
    notes: safeNotes,
  };

  const block = formatNotepadBlock(
    {
      entry: redactedEntry,
      eventType,
      noteText: safeNoteText,
      eventTimestamp,
      rating,
      score,
      category,
      summary: safeSummary,
      steps: safeSteps,
      screenshotPaths,
    },
    clock
  );

  const targetPath = check.value;
  const lockPath = getNotepadLockPath(targetPath);

  await withWriteLock(
    lockPath,
    async () => {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      const prefix = await prepareFileBeforeAppend(targetPath, clock);
      await fs.appendFile(targetPath, `${prefix}${block}`, 'utf8');
    },
    lockOptions
  );

  return {
    written: true,
    filePath: targetPath,
    lockPath,
    bytes: Buffer.byteLength(block, 'utf8'),
  };
}

module.exports = {
  NOTEPAD_SEPARATOR,
  appendToNotepadMirror,
  ensureNotepadFile,
  formatNotepadBlock,
  formatReadableTimestamp,
  getNotepadLockPath,
  validateNotepadPath,
};
