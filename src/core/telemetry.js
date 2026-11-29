'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { withWriteLock } = require('./lock');
const { createClock } = require('./time');

const LESSON_VERSION_HEADER_RE =
  /<!--\s*vibelog-lesson-version:\s*(vibelog-lesson-[a-f0-9]+)\s*-->/i;

async function readActiveLessonVersion(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return null;
  }
  const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');
  let content;
  try {
    content = await fs.readFile(lessonsPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  const match = LESSON_VERSION_HEADER_RE.exec(content);
  if (match) {
    return match[1];
  }
  const digest = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12);
  return `vibelog-lesson-${digest}`;
}

const SCHEMA_VERSION = 1;
const VALID_EVENT_TYPES = new Set([
  'session_start',
  'session_end',
  'rating',
  'attachment',
  'migration',
]);
const VALID_IDES = new Set(['vscode', 'antigravity']);
const VALID_RATINGS = new Set(['worked', 'partly', 'failed']);

function getTelemetryPaths(workspaceRoot) {
  const vibelogDir = path.join(workspaceRoot, '.vibelog');
  return {
    vibelogDir,
    telemetryPath: path.join(vibelogDir, 'telemetry.jsonl'),
    logPath: path.join(vibelogDir, 'log.txt'),
    lockPath: path.join(vibelogDir, '.write.lock'),
    mediaDir: path.join(vibelogDir, 'media'),
    backupsDir: path.join(vibelogDir, 'backups'),
  };
}

function normalizeIde(ide) {
  if (typeof ide === 'string' && VALID_IDES.has(ide.toLowerCase())) {
    return ide.toLowerCase();
  }
  return null;
}

function normalizeModel(model) {
  if (typeof model === 'string') {
    const trimmed = model.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function normalizeRating(rating) {
  if (typeof rating === 'string' && VALID_RATINGS.has(rating)) {
    return rating;
  }
  return null;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const tag of tags) {
    if (typeof tag === 'string') {
      const cleaned = tag.trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function normalizeStringArray(arr, normalizePaths = false) {
  if (!Array.isArray(arr)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item === 'string' && item.length > 0) {
      const val = normalizePaths ? item.replace(/\\/g, '/') : item;
      if (!seen.has(val)) {
        seen.add(val);
        out.push(val);
      }
    }
  }
  return out;
}

function normalizeGit(git) {
  const g = git && typeof git === 'object' ? git : {};
  return {
    branch: typeof g.branch === 'string' ? g.branch : null,
    head_before: typeof g.head_before === 'string' ? g.head_before : null,
    head_after: typeof g.head_after === 'string' ? g.head_after : null,
    dirty_baseline: typeof g.dirty_baseline === 'boolean' ? g.dirty_baseline : null,
    untracked_before: normalizeStringArray(g.untracked_before),
    untracked_after: normalizeStringArray(g.untracked_after),
    files_touched: normalizeStringArray(g.files_touched),
    lines_added: typeof g.lines_added === 'number' && Number.isFinite(g.lines_added) ? g.lines_added : null,
    lines_removed: typeof g.lines_removed === 'number' && Number.isFinite(g.lines_removed) ? g.lines_removed : null,
  };
}

function normalizeDiagnostics(diagnostics) {
  const d = diagnostics && typeof diagnostics === 'object' ? diagnostics : {};
  return {
    before: Array.isArray(d.before) ? d.before : [],
    after: Array.isArray(d.after) ? d.after : [],
    errors_fixed: typeof d.errors_fixed === 'number' && Number.isFinite(d.errors_fixed) ? d.errors_fixed : 0,
    errors_added: typeof d.errors_added === 'number' && Number.isFinite(d.errors_added) ? d.errors_added : 0,
    error_codes_added: Array.isArray(d.error_codes_added)
      ? d.error_codes_added.filter((c) => typeof c === 'string')
      : [],
  };
}

function createEmptyEntry(entryId) {
  return {
    schema_version: SCHEMA_VERSION,
    entry_id: entryId,
    event_type: 'session_start',
    timestamp: null,
    event_timestamp: null,
    started_at: null,
    ended_at: null,
    updated_at: null,
    duration_sec: null,
    session_id: null,
    retry_chain_id: null,
    ide: null,
    model: null,
    workspace_name: null,
    active_file: null,
    language: null,
    capture_source: 'manual',
    git: normalizeGit(null),
    diagnostics: normalizeDiagnostics(null),
    prompt: null,
    output: null,
    prompt_chars: 0,
    output_chars: 0,
    rating: null,
    score: null,
    score_breakdown: null,
    flags: { vague: false, retry: false },
    tags: [],
    lesson_version: null,
    screenshot_paths: [],
  };
}

function sanitizeHeaderValue(value, fallback = 'null') {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }
  return String(value).replace(/[\r\n]+/g, ' ').trim() || fallback;
}

/**
 * Escapes lines inside [prompt] or [output] if they happen to contain a literal
 * block terminator `=====` or section marker so mirror remains readable and
 * unambiguous.
 */
function sanitizeMirrorBody(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  return text.replace(/\r\n/g, '\n').replace(/^=====$/gm, '\\=====');
}

function formatMirrorEntryBlock(entry) {
  const flagNames = [];
  if (entry.flags && entry.flags.vague) flagNames.push('vague');
  if (entry.flags && entry.flags.retry) flagNames.push('retry');

  const headerLine = [
    `[ENTRY entry_id=${sanitizeHeaderValue(entry.entry_id)}`,
    `ts=${sanitizeHeaderValue(entry.timestamp)}`,
    `ide=${sanitizeHeaderValue(entry.ide)}`,
    `model=${sanitizeHeaderValue(entry.model)}`,
    `rating=${sanitizeHeaderValue(entry.rating, 'unrated')}`,
    `score=${sanitizeHeaderValue(entry.score)}]`,
  ].join(' ');

  const metaLine = [
    `workspace=${sanitizeHeaderValue(entry.workspace_name, 'unknown')}`,
    `branch=${sanitizeHeaderValue(entry.git && entry.git.branch, 'unknown')}`,
    `file=${sanitizeHeaderValue(entry.active_file, 'none')}`,
    `tags=${entry.tags && entry.tags.length > 0 ? entry.tags.map((t) => sanitizeHeaderValue(t, '')).join(',') : 'none'}`,
    `flags=${flagNames.length > 0 ? flagNames.join(',') : 'none'}`,
  ].join(' ');

  return [
    headerLine,
    metaLine,
    '[prompt]',
    sanitizeMirrorBody(entry.prompt),
    '[output]',
    sanitizeMirrorBody(entry.output),
    '=====',
    '',
  ].join('\n');
}

function formatMirrorUpdateBlock({ entry_id, ts, event_type, rating, score, tags, screenshot_paths }) {
  const parts = [];
  if (rating !== undefined) {
    parts.push(`rating=${sanitizeHeaderValue(rating, 'unrated')}`);
  }
  if (score !== undefined) {
    parts.push(`score=${sanitizeHeaderValue(score)}`);
  }
  if (tags !== undefined) {
    parts.push(
      `tags=${Array.isArray(tags) && tags.length > 0 ? tags.map((t) => sanitizeHeaderValue(t, '')).join(',') : 'none'}`
    );
  }
  if (screenshot_paths !== undefined) {
    parts.push(
      `screenshots=${Array.isArray(screenshot_paths) && screenshot_paths.length > 0 ? screenshot_paths.map((p) => sanitizeHeaderValue(p, '')).join(',') : 'none'}`
    );
  }

  return [
    `[UPDATE entry_id=${sanitizeHeaderValue(entry_id)} ts=${sanitizeHeaderValue(ts)} event=${sanitizeHeaderValue(event_type)}]`,
    parts.join(' ') || 'updated=true',
    '=====',
    '',
  ].join('\n');
}

/**
 * Replays JSONL records in exact file order.
 * Compact `rating` and `attachment` delta events update only changed fields
 * without clobbering original `timestamp`, `prompt`, `output`, `git`, or `diagnostics`.
 *
 * @param {Array<Record<string, any>>} records
 * @returns {Array<Record<string, any>>}
 */
function replayTelemetryRecords(records, options = {}) {
  const onWarning = typeof options.onWarning === 'function' ? options.onWarning : null;
  const warn = (msg) => {
    if (onWarning) {
      onWarning(msg);
    } else {
      console.warn(`[VibeLog] ${msg}`);
    }
  };
  const byId = new Map();

  for (const raw of records) {
    if (!raw || typeof raw !== 'object') {
      warn('Skipping non-object telemetry record');
      continue;
    }
    if (typeof raw.entry_id !== 'string' || raw.entry_id.length === 0) {
      warn('Skipping telemetry record missing required string entry_id');
      continue;
    }
    if (typeof raw.schema_version !== 'number') {
      warn(`Skipping telemetry record ${raw.entry_id} missing required schema_version`);
      continue;
    }
    if (!VALID_EVENT_TYPES.has(raw.event_type)) {
      warn(`Skipping telemetry record ${raw.entry_id} with invalid event_type: ${raw.event_type}`);
      continue;
    }

    const isCompactDelta = raw.event_type === 'rating' || raw.event_type === 'attachment';
    let entry = byId.get(raw.entry_id);
    const isNew = !entry;

    if (!entry) {
      entry = createEmptyEntry(raw.entry_id);
      byId.set(raw.entry_id, entry);
    }

    entry.schema_version = raw.schema_version;

    if (!isCompactDelta || isNew) {
      entry.event_type = raw.event_type;
      if (raw.timestamp !== undefined && raw.timestamp !== null) {
        entry.timestamp = raw.timestamp;
        if (raw.event_type === 'session_start' && !entry.started_at) {
          entry.started_at = raw.timestamp;
        }
        if (raw.event_type === 'session_end') {
          entry.ended_at = raw.timestamp;
        }
      } else if (isNew && raw.event_timestamp) {
        entry.timestamp = raw.event_timestamp;
      }

      if (raw.event_timestamp !== undefined) {
        entry.event_timestamp = raw.event_timestamp;
      } else if (raw.timestamp !== undefined) {
        entry.event_timestamp = raw.timestamp;
      }

      if (raw.duration_sec !== undefined && (isNew || raw.duration_sec !== null)) {
        entry.duration_sec = raw.duration_sec;
      }
      if (raw.session_id !== undefined && (isNew || raw.session_id !== null)) {
        entry.session_id = raw.session_id;
      }
      if (raw.retry_chain_id !== undefined && (isNew || raw.retry_chain_id !== null)) {
        entry.retry_chain_id = raw.retry_chain_id;
      }
      if (raw.ide !== undefined && (isNew || raw.ide !== null)) {
        entry.ide = normalizeIde(raw.ide);
      }
      if (raw.model !== undefined && (isNew || raw.model !== null)) {
        entry.model = normalizeModel(raw.model);
      }
      if (raw.workspace_name !== undefined && (isNew || raw.workspace_name !== null)) {
        entry.workspace_name = raw.workspace_name;
      }
      if (raw.active_file !== undefined && (isNew || raw.active_file !== null)) {
        entry.active_file = raw.active_file;
      }
      if (raw.language !== undefined && (isNew || raw.language !== null)) {
        entry.language = raw.language;
      }
      if (raw.capture_source !== undefined && (isNew || raw.capture_source !== null)) {
        entry.capture_source = raw.capture_source;
      }
      if (raw.git !== undefined && (isNew || raw.git !== null)) {
        const nextGit = normalizeGit(raw.git);
        entry.git = isNew
          ? nextGit
          : {
              branch: nextGit.branch ?? entry.git.branch,
              head_before: nextGit.head_before ?? entry.git.head_before,
              head_after: nextGit.head_after ?? entry.git.head_after,
              dirty_baseline: nextGit.dirty_baseline ?? entry.git.dirty_baseline,
              untracked_before:
                nextGit.untracked_before.length > 0
                  ? nextGit.untracked_before
                  : entry.git.untracked_before,
              untracked_after:
                nextGit.untracked_after.length > 0
                  ? nextGit.untracked_after
                  : entry.git.untracked_after,
              files_touched:
                nextGit.files_touched.length > 0
                  ? nextGit.files_touched
                  : entry.git.files_touched,
              lines_added: nextGit.lines_added ?? entry.git.lines_added,
              lines_removed: nextGit.lines_removed ?? entry.git.lines_removed,
            };
      }
      if (raw.diagnostics !== undefined && (isNew || raw.diagnostics !== null)) {
        const nextDiag = normalizeDiagnostics(raw.diagnostics);
        entry.diagnostics = isNew
          ? nextDiag
          : {
              before: nextDiag.before.length > 0 ? nextDiag.before : entry.diagnostics.before,
              after: nextDiag.after.length > 0 ? nextDiag.after : entry.diagnostics.after,
              errors_fixed: nextDiag.errors_fixed,
              errors_added: nextDiag.errors_added,
              error_codes_added: nextDiag.error_codes_added,
            };
      }

      if (raw.prompt !== undefined && (isNew || raw.prompt !== null)) {
        entry.prompt = raw.prompt;
        entry.prompt_chars =
          typeof raw.prompt_chars === 'number'
            ? raw.prompt_chars
            : typeof raw.prompt === 'string'
              ? raw.prompt.length
              : 0;
      } else if (raw.prompt_chars !== undefined && (isNew || raw.prompt_chars > 0)) {
        entry.prompt_chars = raw.prompt_chars;
      }

      if (raw.output !== undefined && (isNew || raw.output !== null)) {
        entry.output = raw.output;
        entry.output_chars =
          typeof raw.output_chars === 'number'
            ? raw.output_chars
            : typeof raw.output === 'string'
              ? raw.output.length
              : 0;
      } else if (raw.output_chars !== undefined && (isNew || raw.output_chars > 0)) {
        entry.output_chars = raw.output_chars;
      }

      if (raw.lesson_version !== undefined && (isNew || raw.lesson_version !== null)) {
        entry.lesson_version = raw.lesson_version;
      }
    } else {
      // Compact delta update: preserve original timestamp, prompt, output, git, diagnostics.
      entry.event_type = raw.event_type;
      if (raw.event_timestamp !== undefined) {
        entry.event_timestamp = raw.event_timestamp;
        entry.updated_at = raw.event_timestamp;
      } else if (raw.timestamp !== undefined) {
        entry.event_timestamp = raw.timestamp;
        entry.updated_at = raw.timestamp;
      }
      if (raw.lesson_version !== undefined) entry.lesson_version = raw.lesson_version;
    }

    // Fields updatable by both full events and compact delta events
    if (raw.rating !== undefined) entry.rating = normalizeRating(raw.rating);
    if (raw.score !== undefined) entry.score = raw.score;
    if (raw.score_breakdown !== undefined) entry.score_breakdown = raw.score_breakdown;
    if (raw.flags !== undefined && raw.flags && typeof raw.flags === 'object') {
      entry.flags = {
        vague: Boolean(raw.flags.vague),
        retry: Boolean(raw.flags.retry),
      };
    }
    if (raw.tags !== undefined) entry.tags = normalizeTags(raw.tags);
    if (raw.screenshot_paths !== undefined) {
      const merged = new Set(entry.screenshot_paths);
      for (const p of normalizeStringArray(raw.screenshot_paths, true)) {
        merged.add(p);
      }
      entry.screenshot_paths = Array.from(merged);
    }
  }

  return Array.from(byId.values());
}

async function readRawTelemetryRecords(telemetryPath, options = {}) {
  const onWarning = typeof options.onWarning === 'function' ? options.onWarning : null;
  let content;
  try {
    content = await fs.readFile(telemetryPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const lines = content.split(/\r?\n/);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      continue;
    }
    try {
      records.push(JSON.parse(line));
    } catch (err) {
      const msg = `Skipping malformed/truncated JSONL line ${i + 1} in ${telemetryPath}: ${err.message}`;
      if (onWarning) {
        onWarning(msg);
      } else {
        console.warn(`[VibeLog] ${msg}`);
      }
    }
  }
  return records;
}

async function readEntries(workspaceRoot, options = {}) {
  const { telemetryPath } = getTelemetryPaths(workspaceRoot);
  const warnings = [];
  const collectWarning = (msg) => {
    warnings.push(msg);
    if (typeof options.onWarning === 'function') {
      options.onWarning(msg);
    } else {
      console.warn(`[VibeLog] ${msg}`);
    }
  };
  const records = await readRawTelemetryRecords(telemetryPath, { onWarning: collectWarning });
  const entries = replayTelemetryRecords(records, { onWarning: collectWarning });
  return options.includeWarnings ? { entries, warnings } : entries;
}

/**
 * Ensures appending a new line to an existing file whose last line was truncated
 * without a trailing newline starts cleanly on a new line.
 */
async function ensureTrailingNewlineBeforeAppend(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size === 0) {
      return '';
    }
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(1);
      await fh.read(buf, 0, 1, stat.size - 1);
      return buf[0] === 0x0a ? '' : '\n';
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return '';
    }
    throw err;
  }
}

/**
 * Redacts incoming prompt/output/tags BEFORE acquiring lock or writing disk.
 * Fail-closed: rejects on redactor timeout or error without modifying files.
 */
async function redactIncomingFields(redactor, payload) {
  if (!redactor || typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: a valid redactor instance is required for telemetry writes');
  }

  const redactedPrompt =
    typeof payload.prompt === 'string'
      ? (await redactor.redactText(payload.prompt)).text
      : payload.prompt ?? null;

  const redactedOutput =
    typeof payload.output === 'string'
      ? (await redactor.redactText(payload.output)).text
      : payload.output ?? null;

  const redactedTags = [];
  if (Array.isArray(payload.tags)) {
    for (const tag of payload.tags) {
      if (typeof tag === 'string' && tag.trim()) {
        const res = await redactor.redactText(tag.trim());
        redactedTags.push(res.text);
      }
    }
  }

  return {
    prompt: redactedPrompt,
    output: redactedOutput,
    tags: normalizeTags(redactedTags),
  };
}

/**
 * Creates a new telemetry entry (or session_start / session_end full record),
 * appending to both `.vibelog/telemetry.jsonl` and `.vibelog/log.txt` under
 * `.vibelog/.write.lock` after fail-closed redaction.
 */
async function appendEntry(workspaceRoot, input, deps) {
  const { redactor, clock = createClock(), lockOptions = {} } = deps || {};
  const redacted = await redactIncomingFields(redactor, input);
  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);

  const entryId = input.entry_id || `vl_${crypto.randomUUID()}`;
  const ts = input.timestamp || clock.nowIso();
  const eventType = VALID_EVENT_TYPES.has(input.event_type) ? input.event_type : 'session_end';

  let resolvedLessonVersion = null;
  if (typeof input.lesson_version === 'string') {
    resolvedLessonVersion = input.lesson_version;
  } else if (input.lesson_version === undefined && eventType !== 'migration') {
    resolvedLessonVersion = await readActiveLessonVersion(workspaceRoot);
  }

  const record = {
    schema_version: SCHEMA_VERSION,
    entry_id: entryId,
    event_type: eventType,
    timestamp: ts,
    event_timestamp: input.event_timestamp || ts,
    duration_sec:
      typeof input.duration_sec === 'number' && Number.isFinite(input.duration_sec)
        ? input.duration_sec
        : null,
    session_id: typeof input.session_id === 'string' ? input.session_id : null,
    retry_chain_id: typeof input.retry_chain_id === 'string' ? input.retry_chain_id : null,
    ide: normalizeIde(input.ide),
    model: normalizeModel(input.model),
    workspace_name: typeof input.workspace_name === 'string' ? input.workspace_name : null,
    active_file: typeof input.active_file === 'string' ? input.active_file : null,
    language: typeof input.language === 'string' ? input.language : null,
    capture_source: typeof input.capture_source === 'string' ? input.capture_source : 'manual',
    git: normalizeGit(input.git),
    diagnostics: normalizeDiagnostics(input.diagnostics),
    prompt: redacted.prompt,
    output: redacted.output,
    prompt_chars: typeof redacted.prompt === 'string' ? redacted.prompt.length : 0,
    output_chars: typeof redacted.output === 'string' ? redacted.output.length : 0,
    rating: normalizeRating(input.rating),
    score: typeof input.score === 'number' && Number.isFinite(input.score) ? input.score : null,
    score_breakdown: input.score_breakdown ?? null,
    flags: {
      vague: Boolean(input.flags && input.flags.vague),
      retry: Boolean(input.flags && input.flags.retry),
    },
    tags: redacted.tags,
    lesson_version: resolvedLessonVersion,
    screenshot_paths: normalizeStringArray(input.screenshot_paths, true),
  };

  await fs.mkdir(vibelogDir, { recursive: true });

  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const alreadyMirrored = existing.some(
        (r) =>
          r.entry_id === entryId &&
          (r.event_type === 'session_start' ||
            r.event_type === 'session_end' ||
            r.event_type === 'migration')
      );

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');

      if (alreadyMirrored) {
        const updateBlock = formatMirrorUpdateBlock({
          entry_id: entryId,
          ts: record.event_timestamp,
          event_type: record.event_type,
          rating: record.rating,
          score: record.score,
          tags: record.tags,
          screenshot_paths: record.screenshot_paths,
        });
        await fs.appendFile(logPath, updateBlock, 'utf8');
      } else {
        await fs.appendFile(logPath, formatMirrorEntryBlock(record), 'utf8');
      }
    },
    lockOptions
  );

  return record;
}

/**
 * Appends a compact `rating` delta record to `.vibelog/telemetry.jsonl` and
 * a compact `[UPDATE ...]` block to `.vibelog/log.txt` under `.write.lock`.
 */
async function appendRatingUpdate(workspaceRoot, update, deps) {
  const { redactor, clock = createClock(), lockOptions = {} } = deps || {};
  if (!update || typeof update.entry_id !== 'string' || !update.entry_id) {
    throw new Error('appendRatingUpdate requires entry_id');
  }

  let cleanTags;
  if (update.tags !== undefined) {
    const redacted = await redactIncomingFields(redactor, { tags: update.tags });
    cleanTags = redacted.tags;
  }

  const ts = update.event_timestamp || clock.nowIso();
  const validScore =
    update.score === null
      ? null
      : typeof update.score === 'number' && Number.isFinite(update.score)
        ? update.score
        : undefined;
  const delta = {
    schema_version: SCHEMA_VERSION,
    entry_id: update.entry_id,
    event_type: 'rating',
    event_timestamp: ts,
    ...(update.rating !== undefined ? { rating: normalizeRating(update.rating) } : {}),
    ...(validScore !== undefined ? { score: validScore } : {}),
    ...(update.score_breakdown !== undefined ? { score_breakdown: update.score_breakdown } : {}),
    ...(cleanTags !== undefined ? { tags: cleanTags } : {}),
    ...(update.flags !== undefined ? { flags: update.flags } : {}),
  };

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const exists = existing.some((r) => r.entry_id === update.entry_id);
      if (!exists) {
        throw new Error(`Cannot rate unknown entry_id: ${update.entry_id}`);
      }

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
      await fs.appendFile(
        logPath,
        formatMirrorUpdateBlock({
          entry_id: update.entry_id,
          ts,
          event_type: 'rating',
          rating: delta.rating,
          score: delta.score,
          tags: delta.tags,
        }),
        'utf8'
      );
    },
    lockOptions
  );

  return delta;
}

/**
 * Appends a compact `attachment` delta record to `.vibelog/telemetry.jsonl`
 * and a compact `[UPDATE ...]` block to `.vibelog/log.txt` under `.write.lock`.
 */
async function appendAttachmentUpdate(workspaceRoot, update, deps) {
  const { clock = createClock(), lockOptions = {} } = deps || {};
  if (!update || typeof update.entry_id !== 'string' || !update.entry_id) {
    throw new Error('appendAttachmentUpdate requires entry_id');
  }
  const incomingPaths = normalizeStringArray(update.screenshot_paths, true);
  if (incomingPaths.length === 0) {
    throw new Error('appendAttachmentUpdate requires at least one screenshot path');
  }

  const ts = update.event_timestamp || clock.nowIso();
  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  let delta;
  await withWriteLock(
    lockPath,
    async () => {
      const records = await readRawTelemetryRecords(telemetryPath);
      const entries = replayTelemetryRecords(records);
      const existingEntry = entries.find((e) => e.entry_id === update.entry_id);
      if (!existingEntry) {
        throw new Error(`Cannot attach screenshot to unknown entry_id: ${update.entry_id}`);
      }

      const merged = Array.from(new Set([...existingEntry.screenshot_paths, ...incomingPaths]));
      delta = {
        schema_version: SCHEMA_VERSION,
        entry_id: update.entry_id,
        event_type: 'attachment',
        event_timestamp: ts,
        screenshot_paths: merged,
      };

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
      await fs.appendFile(
        logPath,
        formatMirrorUpdateBlock({
          entry_id: update.entry_id,
          ts,
          event_type: 'attachment',
          screenshot_paths: merged,
        }),
        'utf8'
      );
    },
    lockOptions
  );

  return delta;
}

module.exports = {
  SCHEMA_VERSION,
  VALID_EVENT_TYPES,
  VALID_IDES,
  VALID_RATINGS,
  appendAttachmentUpdate,
  appendEntry,
  appendRatingUpdate,
  createEmptyEntry,
  ensureTrailingNewlineBeforeAppend,
  formatMirrorEntryBlock,
  formatMirrorUpdateBlock,
  getTelemetryPaths,
  normalizeIde,
  normalizeModel,
  normalizeRating,
  readActiveLessonVersion,
  readEntries,
  readRawTelemetryRecords,
  replayTelemetryRecords,
};
