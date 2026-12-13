'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getGlobalStoreDir } = require('./config');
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
  'note',
  'expected_outcome',
  'enrichment',
  'migration',
]);
const VALID_IDES = new Set(['vscode', 'antigravity']);
const VALID_RATINGS = new Set(['worked', 'partly', 'failed']);
const VALID_CATEGORIES = new Set(['issue', 'upgrade', 'feature', 'setup', 'other']);

function getTelemetryPaths(workspaceRoot) {
  const resolved = path.resolve(workspaceRoot);
  const vibelogDir =
    path.basename(resolved).toLowerCase() === '.vibelog'
      ? resolved
      : path.join(resolved, '.vibelog');
  return {
    vibelogDir,
    telemetryPath: path.join(vibelogDir, 'telemetry.jsonl'),
    logPath: path.join(vibelogDir, 'log.txt'),
    lockPath: path.join(vibelogDir, '.write.lock'),
    mediaDir: path.join(vibelogDir, 'media'),
    backupsDir: path.join(vibelogDir, 'backups'),
  };
}

/**
 * Returns true if `rootA` and `rootB` resolve to the exact same `.vibelog` directory.
 *
 * @param {string | null | undefined} rootA
 * @param {string | null | undefined} rootB
 * @returns {boolean}
 */
function isSameStoreDir(rootA, rootB) {
  if (!rootA || !rootB) {
    return false;
  }
  const dirA = getTelemetryPaths(rootA).vibelogDir;
  const dirB = getTelemetryPaths(rootB).vibelogDir;
  return process.platform === 'win32' ? dirA.toLowerCase() === dirB.toLowerCase() : dirA === dirB;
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

/**
 * Normalizes an optional entry category to one of the supported values or `null`.
 *
 * @param {unknown} category
 * @returns {'issue' | 'upgrade' | 'feature' | 'setup' | 'other' | null}
 */
function normalizeCategory(category) {
  if (typeof category === 'string') {
    const clean = category.trim().toLowerCase();
    if (VALID_CATEGORIES.has(clean)) {
      return clean;
    }
  }
  return null;
}

/**
 * Normalizes an optional plain-English summary string to non-empty trimmed text or `null`.
 *
 * @param {unknown} summary
 * @returns {string | null}
 */
function normalizeSummary(summary) {
  if (typeof summary === 'string') {
    const clean = summary.trim();
    return clean.length > 0 ? clean : null;
  }
  return null;
}

/**
 * Normalizes an ordered list of step strings, trimming whitespace and dropping blanks.
 *
 * @param {unknown} steps
 * @returns {string[]}
 */
function normalizeSteps(steps) {
  if (!Array.isArray(steps)) {
    return [];
  }
  const out = [];
  for (const item of steps) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean.length > 0) {
        out.push(clean);
      }
    }
  }
  return out;
}

const VALID_RATING_SOURCES = new Set(['user', 'auto']);

function normalizeRatingSource(source) {
  if (typeof source !== 'string') {
    return null;
  }
  const clean = source.trim().toLowerCase();
  return VALID_RATING_SOURCES.has(clean) ? clean : null;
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

function normalizeSourceCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out[k.trim().toLowerCase()] = Math.floor(v);
    }
  }
  return out;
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
    diagnostic_sources_fixed: normalizeSourceCounts(d.diagnostic_sources_fixed),
    diagnostic_sources_added: normalizeSourceCounts(d.diagnostic_sources_added),
  };
}

function normalizePluginsSnapshot(plugins) {
  const p = plugins && typeof plugins === 'object' ? plugins : {};
  const out = {
    active_at_start: normalizeStringArray(p.active_at_start),
    active_at_end: normalizeStringArray(p.active_at_end),
    activated_in_session: normalizeStringArray(p.activated_in_session),
  };
  const activePlugins = normalizeStringArray(p.active_plugins);
  if (activePlugins.length > 0) {
    out.active_plugins = activePlugins;
  }
  return out;
}

function mergeGitSnapshot(current, incoming) {
  const cur = normalizeGit(current);
  const next = normalizeGit(incoming);
  return {
    branch: next.branch ?? cur.branch,
    head_before: next.head_before ?? cur.head_before,
    head_after: next.head_after ?? cur.head_after,
    dirty_baseline: next.dirty_baseline ?? cur.dirty_baseline,
    untracked_before: next.untracked_before.length > 0 ? next.untracked_before : cur.untracked_before,
    untracked_after: next.untracked_after.length > 0 ? next.untracked_after : cur.untracked_after,
    files_touched: next.files_touched.length > 0 ? next.files_touched : cur.files_touched,
    lines_added: next.lines_added ?? cur.lines_added,
    lines_removed: next.lines_removed ?? cur.lines_removed,
  };
}

function mergePluginsSnapshot(current, incoming) {
  const cur = normalizePluginsSnapshot(current);
  const next = normalizePluginsSnapshot(incoming);
  const incomingActive = next.active_plugins || [];
  const merged = {
    active_at_start: next.active_at_start.length > 0 ? next.active_at_start : cur.active_at_start,
    active_at_end:
      next.active_at_end.length > 0
        ? normalizeStringArray([...cur.active_at_end, ...next.active_at_end])
        : incomingActive.length > 0
          ? normalizeStringArray([...cur.active_at_end, ...incomingActive])
          : cur.active_at_end,
    activated_in_session: normalizeStringArray([
      ...(cur.activated_in_session || []),
      ...next.activated_in_session,
      ...incomingActive,
    ]),
  };
  const combinedActive = normalizeStringArray([...(cur.active_plugins || []), ...incomingActive]);
  if (combinedActive.length > 0) {
    merged.active_plugins = combinedActive;
  }
  return merged;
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
    plugins: normalizePluginsSnapshot(null),
    prompt: null,
    output: null,
    prompt_chars: 0,
    output_chars: 0,
    rating: null,
    rating_source: null,
    score: null,
    score_breakdown: null,
    flags: { vague: false, retry: false },
    tags: [],
    category: null,
    summary: null,
    steps: [],
    lesson_version: null,
    screenshot_paths: [],
    notes: [],
    chat_thread_id: null,
    chat_title: null,
    expected_outcome: null,
    content_hash: null,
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

function formatOptionalStructuredMirrorLines({ category, summary, steps }) {
  const lines = [];
  if (category) {
    lines.push(`CATEGORY: ${sanitizeHeaderValue(category)}`);
  }
  if (summary) {
    lines.push('SUMMARY:', sanitizeMirrorBody(summary));
  }
  if (Array.isArray(steps) && steps.length > 0) {
    lines.push('STEPS:');
    steps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${sanitizeMirrorBody(String(step))}`);
    });
  }
  return lines;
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

  const structuredLines = formatOptionalStructuredMirrorLines({
    category: entry.category,
    summary: entry.summary,
    steps: entry.steps,
  });

  return [
    headerLine,
    metaLine,
    '[prompt]',
    sanitizeMirrorBody(entry.prompt),
    '[output]',
    sanitizeMirrorBody(entry.output),
    ...structuredLines,
    '=====',
    '',
  ].join('\n');
}

function formatMirrorUpdateBlock({
  entry_id,
  ts,
  event_type,
  rating,
  score,
  tags,
  screenshot_paths,
  note,
  category,
  summary,
  steps,
}) {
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
  if (note !== undefined) {
    parts.push(`note=${sanitizeHeaderValue(note, '')}`);
  }

  const structuredLines = formatOptionalStructuredMirrorLines({ category, summary, steps });

  return [
    `[UPDATE entry_id=${sanitizeHeaderValue(entry_id)} ts=${sanitizeHeaderValue(ts)} event=${sanitizeHeaderValue(event_type)}]`,
    parts.join(' ') || 'updated=true',
    ...structuredLines,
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

    const isCompactDelta =
      raw.event_type === 'rating' ||
      raw.event_type === 'attachment' ||
      raw.event_type === 'note' ||
      raw.event_type === 'expected_outcome' ||
      raw.event_type === 'enrichment';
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
        entry.git = isNew ? normalizeGit(raw.git) : mergeGitSnapshot(entry.git, raw.git);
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
              diagnostic_sources_fixed:
                Object.keys(nextDiag.diagnostic_sources_fixed).length > 0
                  ? nextDiag.diagnostic_sources_fixed
                  : entry.diagnostics.diagnostic_sources_fixed || {},
              diagnostic_sources_added:
                Object.keys(nextDiag.diagnostic_sources_added).length > 0
                  ? nextDiag.diagnostic_sources_added
                  : entry.diagnostics.diagnostic_sources_added || {},
            };
      }
      if (raw.plugins !== undefined && (isNew || raw.plugins !== null)) {
        entry.plugins = isNew
          ? normalizePluginsSnapshot(raw.plugins)
          : mergePluginsSnapshot(entry.plugins, raw.plugins);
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
      // Compact delta update: preserve original timestamp, prompt, output.
      entry.event_type = raw.event_type;
      if (raw.event_timestamp !== undefined) {
        entry.event_timestamp = raw.event_timestamp;
        entry.updated_at = raw.event_timestamp;
      } else if (raw.timestamp !== undefined) {
        entry.event_timestamp = raw.timestamp;
        entry.updated_at = raw.timestamp;
      }
      if (raw.lesson_version !== undefined) entry.lesson_version = raw.lesson_version;

      if (raw.event_type === 'enrichment') {
        if (!entry.active_file && typeof raw.active_file === 'string' && raw.active_file.trim()) {
          entry.active_file = raw.active_file.trim();
        }
        if (!entry.language && typeof raw.language === 'string' && raw.language.trim()) {
          entry.language = raw.language.trim();
        }
        if (raw.git && typeof raw.git === 'object') {
          entry.git = mergeGitSnapshot(entry.git, raw.git);
        }
        if (raw.diagnostics && typeof raw.diagnostics === 'object') {
          const nextDiag = normalizeDiagnostics(raw.diagnostics);
          const curDiag = entry.diagnostics;
          entry.diagnostics = {
            before: curDiag.before.length > 0 ? curDiag.before : nextDiag.before,
            after: nextDiag.after.length > 0 ? nextDiag.after : curDiag.after,
            errors_fixed: curDiag.errors_fixed > 0 ? curDiag.errors_fixed : nextDiag.errors_fixed,
            errors_added: curDiag.errors_added > 0 ? curDiag.errors_added : nextDiag.errors_added,
            error_codes_added:
              curDiag.error_codes_added.length > 0
                ? curDiag.error_codes_added
                : nextDiag.error_codes_added,
            diagnostic_sources_fixed:
              Object.keys(curDiag.diagnostic_sources_fixed || {}).length > 0
                ? curDiag.diagnostic_sources_fixed
                : nextDiag.diagnostic_sources_fixed,
            diagnostic_sources_added:
              Object.keys(curDiag.diagnostic_sources_added || {}).length > 0
                ? curDiag.diagnostic_sources_added
                : nextDiag.diagnostic_sources_added,
          };
        }
        if (raw.plugins && typeof raw.plugins === 'object') {
          entry.plugins = mergePluginsSnapshot(entry.plugins, raw.plugins);
        }
      }
    }

    // Fields updatable by both full events and compact delta events
    if (raw.rating !== undefined) entry.rating = normalizeRating(raw.rating);
    if (raw.rating_source !== undefined && raw.rating_source !== null) {
      const normalizedSource = normalizeRatingSource(raw.rating_source);
      if (normalizedSource !== null) {
        entry.rating_source = normalizedSource;
      }
    }
    if (raw.score !== undefined) entry.score = raw.score;
    if (raw.score_breakdown !== undefined) entry.score_breakdown = raw.score_breakdown;
    if (raw.flags !== undefined && raw.flags && typeof raw.flags === 'object') {
      entry.flags = {
        vague: Boolean(raw.flags.vague),
        retry: Boolean(raw.flags.retry),
      };
    }
    if (raw.tags !== undefined) entry.tags = normalizeTags(raw.tags);
    if (raw.category !== undefined && raw.category !== null) {
      const normalizedCategory = normalizeCategory(raw.category);
      if (normalizedCategory !== null) {
        entry.category = normalizedCategory;
      }
    }
    if (raw.summary !== undefined && raw.summary !== null) {
      const normalizedSummary = normalizeSummary(raw.summary);
      if (normalizedSummary !== null) {
        entry.summary = normalizedSummary;
      }
    }
    if (Array.isArray(raw.steps) && raw.steps.length > 0) {
      const normalizedSteps = normalizeSteps(raw.steps);
      if (normalizedSteps.length > 0) {
        entry.steps = normalizedSteps;
      }
    }
    if (raw.screenshot_paths !== undefined) {
      const merged = new Set(entry.screenshot_paths);
      for (const p of normalizeStringArray(raw.screenshot_paths, true)) {
        merged.add(p);
      }
      entry.screenshot_paths = Array.from(merged);
    }
    if (typeof raw.note_text === 'string' && raw.note_text.length > 0) {
      entry.notes.push({
        ts: raw.event_timestamp || raw.timestamp || null,
        text: raw.note_text,
      });
    }
    if (typeof raw.chat_thread_id === 'string' && raw.chat_thread_id.trim()) {
      entry.chat_thread_id = raw.chat_thread_id.trim();
    }
    if (typeof raw.chat_title === 'string' && raw.chat_title.trim()) {
      entry.chat_title = raw.chat_title.trim();
    }
    if (raw.expected_outcome !== undefined) {
      entry.expected_outcome =
        typeof raw.expected_outcome === 'string' && raw.expected_outcome.trim()
          ? raw.expected_outcome.trim()
          : null;
    }
    if (typeof raw.content_hash === 'string' && raw.content_hash.trim()) {
      entry.content_hash = raw.content_hash.trim();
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

  const normalizedSummary = normalizeSummary(payload.summary);
  const redactedSummary =
    normalizedSummary !== null ? (await redactor.redactText(normalizedSummary)).text : null;

  const redactedSteps = [];
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (typeof step === 'string' && step.trim()) {
        const res = await redactor.redactText(step.trim());
        if (res.text.trim()) {
          redactedSteps.push(res.text);
        }
      }
    }
  }

  const normalizedChatTitle =
    typeof payload.chat_title === 'string' && payload.chat_title.trim()
      ? payload.chat_title.trim().slice(0, 160)
      : null;
  const redactedChatTitle =
    normalizedChatTitle !== null ? (await redactor.redactText(normalizedChatTitle)).text : null;

  const normalizedExpectedOutcome =
    typeof payload.expected_outcome === 'string' && payload.expected_outcome.trim()
      ? payload.expected_outcome.trim().slice(0, 1000)
      : null;
  const redactedExpectedOutcome =
    normalizedExpectedOutcome !== null
      ? (await redactor.redactText(normalizedExpectedOutcome)).text
      : null;

  return {
    prompt: redactedPrompt,
    output: redactedOutput,
    tags: normalizeTags(redactedTags),
    summary: redactedSummary,
    steps: redactedSteps,
    chat_title: redactedChatTitle,
    expected_outcome: redactedExpectedOutcome,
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
    plugins: normalizePluginsSnapshot(input.plugins),
    prompt: redacted.prompt,
    output: redacted.output,
    prompt_chars: typeof redacted.prompt === 'string' ? redacted.prompt.length : 0,
    output_chars: typeof redacted.output === 'string' ? redacted.output.length : 0,
    rating: normalizeRating(input.rating),
    rating_source: normalizeRatingSource(input.rating_source),
    score: typeof input.score === 'number' && Number.isFinite(input.score) ? input.score : null,
    score_breakdown: input.score_breakdown ?? null,
    flags: {
      vague: Boolean(input.flags && input.flags.vague),
      retry: Boolean(input.flags && input.flags.retry),
    },
    tags: redacted.tags,
    category: normalizeCategory(input.category),
    summary: redacted.summary,
    steps: redacted.steps,
    lesson_version: resolvedLessonVersion,
    screenshot_paths: normalizeStringArray(input.screenshot_paths, true),
    ...(typeof input.chat_thread_id === 'string' && input.chat_thread_id.trim()
      ? { chat_thread_id: input.chat_thread_id.trim() }
      : {}),
    ...(redacted.chat_title ? { chat_title: redacted.chat_title } : {}),
    ...(redacted.expected_outcome ? { expected_outcome: redacted.expected_outcome } : {}),
    ...(typeof input.content_hash === 'string' && input.content_hash.trim()
      ? { content_hash: input.content_hash.trim() }
      : {}),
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
          category: record.category,
          summary: record.summary,
          steps: record.steps,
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
    ...(update.rating_source !== undefined ? { rating_source: normalizeRatingSource(update.rating_source) } : {}),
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
 * Appends a compact `enrichment` delta record onto an existing telemetry entry
 * (e.g. enriching an out-of-band MCP record with host Git, diagnostics, and active plugins)
 * without overwriting the original prompt, output, rating, or timestamp.
 */
async function appendEnrichmentUpdate(workspaceRoot, entryId, enrichment = {}, options = {}) {
  const { redactor, clock = createClock(), lockOptions = {}, force = false } = options || {};
  if (typeof entryId !== 'string' || entryId.trim().length === 0) {
    throw new Error('appendEnrichmentUpdate requires a valid entry_id');
  }
  const cleanId = entryId.trim();
  const payload = enrichment && typeof enrichment === 'object' ? enrichment : {};

  // Fail-closed redaction on all incoming textual enrichment metadata BEFORE acquiring disk lock
  const baseRedacted = await redactIncomingFields(redactor, {
    prompt: typeof payload.active_file === 'string' && payload.active_file.trim()
      ? payload.active_file.trim()
      : undefined,
    summary: typeof payload.git?.branch === 'string' ? payload.git.branch : undefined,
    tags: Array.isArray(payload.git?.files_touched) ? payload.git.files_touched : [],
  });

  const ts = options.event_timestamp || payload.event_timestamp || clock.nowIso();
  const rawGit = payload.git ? normalizeGit(payload.git) : null;
  const normalizedGit = rawGit
    ? {
        ...rawGit,
        branch: baseRedacted.summary ?? rawGit.branch,
        files_touched:
          baseRedacted.tags.length > 0 ? baseRedacted.tags : rawGit.files_touched,
      }
    : null;

  let normalizedDiagnostics = null;
  if (payload.diagnostics) {
    const rawDiag = normalizeDiagnostics(payload.diagnostics);
    const scrubDiagList = async (items) => {
      const out = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const nextItem = { ...item };
        if (typeof nextItem.message === 'string' && nextItem.message.trim()) {
          nextItem.message = (await redactor.redactText(nextItem.message)).text;
        }
        if (typeof nextItem.relativePath === 'string' && nextItem.relativePath.trim()) {
          nextItem.relativePath = (await redactor.redactText(nextItem.relativePath)).text;
        }
        out.push(nextItem);
      }
      return out;
    };
    const scrubbedCodes = [];
    for (const c of rawDiag.error_codes_added) {
      scrubbedCodes.push((await redactor.redactText(c)).text);
    }
    normalizedDiagnostics = {
      ...rawDiag,
      before: await scrubDiagList(rawDiag.before),
      after: await scrubDiagList(rawDiag.after),
      error_codes_added: scrubbedCodes,
    };
  }
  const normalizedPlugins = payload.plugins ? normalizePluginsSnapshot(payload.plugins) : null;

  const delta = {
    schema_version: SCHEMA_VERSION,
    entry_id: cleanId,
    event_type: 'enrichment',
    event_timestamp: ts,
    ...(typeof baseRedacted.prompt === 'string' && baseRedacted.prompt.trim()
      ? { active_file: baseRedacted.prompt.trim() }
      : {}),
    ...(typeof payload.language === 'string' && payload.language.trim()
      ? { language: payload.language.trim() }
      : {}),
    ...(normalizedGit ? { git: normalizedGit } : {}),
    ...(normalizedDiagnostics ? { diagnostics: normalizedDiagnostics } : {}),
    ...(normalizedPlugins ? { plugins: normalizedPlugins } : {}),
  };

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  let skippedReason = null;
  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const exists = existing.some((r) => r.entry_id === cleanId);
      if (!exists) {
        throw new Error(`Cannot enrich unknown entry_id: ${cleanId}`);
      }
      if (
        !force &&
        existing.some((r) => r.entry_id === cleanId && r.event_type === 'enrichment')
      ) {
        skippedReason = 'already_enriched';
        return;
      }

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');

      const summaryParts = [];
      if (normalizedGit?.files_touched?.length) {
        summaryParts.push(`files=${normalizedGit.files_touched.length}`);
      }
      if (normalizedPlugins) {
        const pluginCount = new Set([
          ...normalizedPlugins.activated_in_session,
          ...normalizedPlugins.active_at_end,
          ...(normalizedPlugins.active_plugins || []),
        ]).size;
        if (pluginCount > 0) summaryParts.push(`plugins=${pluginCount}`);
      }
      if (normalizedDiagnostics) {
        summaryParts.push(
          `diag=+${normalizedDiagnostics.errors_added}/-${normalizedDiagnostics.errors_fixed}`
        );
      }
      await fs.appendFile(
        logPath,
        formatMirrorUpdateBlock({
          entry_id: cleanId,
          ts,
          event_type: 'enrichment',
          note: summaryParts.join(',') || 'host_enriched=true',
        }),
        'utf8'
      );
    },
    lockOptions
  );

  if (skippedReason) {
    return { skipped: true, reason: skippedReason, entry_id: cleanId };
  }
  return delta;
}

/**
 * Appends a compact `expected_outcome` delta record to `.vibelog/telemetry.jsonl`
 * and mirrors to `.vibelog/log.txt` under `.write.lock` after fail-closed redaction.
 */
async function appendExpectedOutcomeUpdate(workspaceRoot, entryId, expectedOutcome, options = {}) {
  const { redactor, clock = createClock(), lockOptions = {} } = options || {};
  if (typeof entryId !== 'string' || entryId.trim().length === 0) {
    throw new Error('appendExpectedOutcomeUpdate requires a valid entry_id');
  }
  const cleanRaw = typeof expectedOutcome === 'string' ? expectedOutcome.trim() : '';
  const redacted = await redactIncomingFields(redactor, {
    expected_outcome: cleanRaw || null,
  });
  const ts = options.event_timestamp || clock.nowIso();

  const delta = {
    schema_version: SCHEMA_VERSION,
    entry_id: entryId.trim(),
    event_type: 'expected_outcome',
    event_timestamp: ts,
    expected_outcome: redacted.expected_outcome,
  };

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const exists = existing.some((r) => r.entry_id === delta.entry_id);
      if (!exists) {
        throw new Error(`Cannot update expected_outcome for unknown entry_id: ${delta.entry_id}`);
      }

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
      await fs.appendFile(
        logPath,
        formatMirrorUpdateBlock({
          entry_id: delta.entry_id,
          ts,
          event_type: 'expected_outcome',
          note: delta.expected_outcome ? `expected=${delta.expected_outcome}` : 'expected=cleared',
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

/**
 * Appends a compact `note` delta record to `.vibelog/telemetry.jsonl` and
 * a compact `[UPDATE ...]` block to `.vibelog/log.txt` under `.write.lock`
 * after fail-closed secret redaction.
 *
 * @param {string} workspaceRoot
 * @param {string} entryId
 * @param {string} noteText
 * @param {{ redactor: any, clock?: ReturnType<typeof createClock>, lockOptions?: Record<string, any>, event_timestamp?: string }} [options]
 */
async function appendNoteUpdate(workspaceRoot, entryId, noteText, options = {}) {
  const { redactor, clock = createClock(), lockOptions = {} } = options || {};
  if (typeof entryId !== 'string' || entryId.trim().length === 0) {
    throw new Error('appendNoteUpdate requires a valid entry_id');
  }
  if (typeof noteText !== 'string' || noteText.trim().length === 0) {
    throw new Error('appendNoteUpdate requires non-empty note text');
  }

  // Redact incoming note BEFORE acquiring lock or touching disk (fail-closed)
  const redacted = await redactIncomingFields(redactor, { prompt: noteText.trim() });
  const ts = options.event_timestamp || clock.nowIso();

  const delta = {
    schema_version: SCHEMA_VERSION,
    entry_id: entryId,
    event_type: 'note',
    event_timestamp: ts,
    note_text: redacted.prompt,
  };

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const exists = existing.some((r) => r.entry_id === entryId);
      if (!exists) {
        throw new Error(`Cannot add note to unknown entry_id: ${entryId}`);
      }

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
      await fs.appendFile(
        logPath,
        formatMirrorUpdateBlock({
          entry_id: entryId,
          ts,
          event_type: 'note',
          note: delta.note_text,
        }),
        'utf8'
      );
    },
    lockOptions
  );

  return delta;
}

function toBaseMirroredRecord(entry, workspaceNameFallback = null) {
  const hasNotes = Array.isArray(entry.notes) && entry.notes.length > 0;
  const record = {
    schema_version: SCHEMA_VERSION,
    entry_id: entry.entry_id,
    event_type: VALID_EVENT_TYPES.has(entry.event_type) ? entry.event_type : 'session_end',
    timestamp: entry.timestamp || entry.started_at || entry.event_timestamp || null,
    event_timestamp: entry.event_timestamp || entry.timestamp || null,
    duration_sec:
      typeof entry.duration_sec === 'number' && Number.isFinite(entry.duration_sec)
        ? entry.duration_sec
        : null,
    session_id: entry.session_id ?? null,
    retry_chain_id: entry.retry_chain_id ?? null,
    ide: normalizeIde(entry.ide),
    model: normalizeModel(entry.model),
    workspace_name: entry.workspace_name || workspaceNameFallback || null,
    active_file: entry.active_file ?? null,
    language: entry.language ?? null,
    capture_source: entry.capture_source || 'manual',
    git: normalizeGit(entry.git),
    diagnostics: normalizeDiagnostics(entry.diagnostics),
    plugins: normalizePluginsSnapshot(entry.plugins),
    prompt: entry.prompt ?? null,
    output: entry.output ?? null,
    prompt_chars: typeof entry.prompt === 'string' ? entry.prompt.length : entry.prompt_chars ?? 0,
    output_chars: typeof entry.output === 'string' ? entry.output.length : entry.output_chars ?? 0,
    rating: normalizeRating(entry.rating),
    score: typeof entry.score === 'number' && Number.isFinite(entry.score) ? entry.score : null,
    score_breakdown: entry.score_breakdown ?? null,
    flags: {
      vague: Boolean(entry.flags && entry.flags.vague),
      retry: Boolean(entry.flags && entry.flags.retry),
    },
    tags: normalizeTags(entry.tags),
    category: normalizeCategory(entry.category),
    summary: normalizeSummary(entry.summary),
    steps: normalizeSteps(entry.steps),
    lesson_version: entry.lesson_version ?? null,
    screenshot_paths: normalizeStringArray(entry.screenshot_paths, true),
    ...(entry.chat_thread_id ? { chat_thread_id: entry.chat_thread_id } : {}),
    ...(entry.chat_title ? { chat_title: entry.chat_title } : {}),
    ...(entry.expected_outcome ? { expected_outcome: entry.expected_outcome } : {}),
    ...(entry.content_hash ? { content_hash: entry.content_hash } : {}),
  };

  const noteDeltas = hasNotes
    ? entry.notes
        .filter((n) => n && typeof n.text === 'string' && n.text.trim())
        .map((n) => ({
          schema_version: SCHEMA_VERSION,
          entry_id: entry.entry_id,
          event_type: 'note',
          event_timestamp: n.ts || record.event_timestamp,
          note_text: n.text,
        }))
    : [];

  return { record, noteDeltas };
}

/**
 * Mirrors an already-redacted telemetry record or compact delta into
 * `targetStoreRoot` under that store's own atomic `.write.lock`.
 *
 * @param {string} targetStoreRoot
 * @param {Record<string, any>} payload
 * @param {{ lockOptions?: Record<string, any> }} [options]
 */
async function mirrorTelemetryToStore(targetStoreRoot, payload, options = {}) {
  const { lockOptions = {} } = options || {};
  if (!targetStoreRoot || !payload || typeof payload.entry_id !== 'string' || !payload.entry_id) {
    return { written: false, skipped: true, reason: 'invalid_payload' };
  }

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(targetStoreRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  let didWrite = false;
  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const hasEntry = existing.some((r) => r.entry_id === payload.entry_id);
      const isDelta =
        payload.event_type === 'note' ||
        payload.event_type === 'rating' ||
        payload.event_type === 'attachment' ||
        payload.event_type === 'expected_outcome' ||
        payload.event_type === 'enrichment';

      if (!isDelta && hasEntry) {
        const sameEvent = existing.some(
          (r) =>
            r.entry_id === payload.entry_id &&
            r.event_type === payload.event_type &&
            (r.event_timestamp || r.timestamp) === (payload.event_timestamp || payload.timestamp)
        );
        if (sameEvent) {
          return;
        }
      }

      const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
      await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(payload)}\n`, 'utf8');

      if (hasEntry && (isDelta || payload.event_type === 'session_end')) {
        const updateBlock = formatMirrorUpdateBlock({
          entry_id: payload.entry_id,
          ts: payload.event_timestamp || payload.timestamp,
          event_type: payload.event_type,
          rating: payload.rating,
          score: payload.score,
          tags: payload.tags,
          screenshot_paths: payload.screenshot_paths,
          note: payload.note_text,
          category: payload.category,
          summary: payload.summary,
          steps: payload.steps,
        });
        await fs.appendFile(logPath, updateBlock, 'utf8');
      } else {
        await fs.appendFile(logPath, formatMirrorEntryBlock(payload), 'utf8');
      }
      didWrite = true;
    },
    lockOptions
  );

  return { written: didWrite, skipped: !didWrite, telemetryPath };
}

/**
 * Mirrors a trusted workspace session event (`session_end`, `note`, `rating`,
 * or `attachment`) into the global store without nesting locks. If `entry_id`
 * does not exist in `globalStoreDir` yet, writes the full replayed entry first
 * so the global store never receives orphan partial deltas.
 *
 * @param {string} globalStoreDir
 * @param {string | null} workspaceRoot
 * @param {Record<string, any>} payload
 * @param {{ lockOptions?: Record<string, any> }} [options]
 */
async function mirrorWorkspaceEventToGlobalStore(globalStoreDir, workspaceRoot, payload = {}, options = {}) {
  const { lockOptions = {} } = options || {};
  if (!globalStoreDir) {
    return { written: false, skipped: true, reason: 'not_configured' };
  }
  if (workspaceRoot && isSameStoreDir(workspaceRoot, globalStoreDir)) {
    return { written: false, skipped: true, reason: 'same_store' };
  }

  const entryId = payload.entry?.entry_id || payload.entry_id;
  if (typeof entryId !== 'string' || !entryId) {
    return { written: false, skipped: true, reason: 'missing_entry_id' };
  }

  const eventType = payload.eventType || payload.entry?.event_type || 'session_end';
  const fallbackWsName =
    payload.entry?.workspace_name || (workspaceRoot ? path.basename(workspaceRoot) : 'standalone');

  let fullEntry = payload.entry && typeof payload.entry === 'object' ? { ...payload.entry } : null;
  if (workspaceRoot) {
    const wsEntries = await readEntries(workspaceRoot).catch(() => []);
    const found = wsEntries.find((e) => e.entry_id === entryId);
    if (found) {
      fullEntry = {
        ...found,
        ...(fullEntry || {}),
        prompt: found.prompt ?? fullEntry?.prompt ?? null,
        output: fullEntry?.output !== undefined ? fullEntry.output : found.output,
        workspace_name: fullEntry?.workspace_name || found.workspace_name || fallbackWsName,
        git: found.git && (found.git.branch || found.git.head_before || found.git.head_after) ? found.git : fullEntry?.git,
        diagnostics: found.diagnostics || fullEntry?.diagnostics,
        notes: Array.isArray(found.notes) && found.notes.length > 0 ? found.notes : fullEntry?.notes || [],
      };
    }
  }

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(globalStoreDir);
  await fs.mkdir(vibelogDir, { recursive: true });

  let writtenRecords = 0;
  await withWriteLock(
    lockPath,
    async () => {
      const existing = await readRawTelemetryRecords(telemetryPath);
      const hasEntry = existing.some((r) => r.entry_id === entryId);

      if (!hasEntry) {
        const source = fullEntry || { entry_id: entryId, event_type: eventType };
        const { record, noteDeltas } = toBaseMirroredRecord(source, fallbackWsName);
        if (eventType === 'session_end') {
          record.event_type = 'session_end';
          if (payload.rating !== undefined) record.rating = normalizeRating(payload.rating);
          if (payload.score !== undefined) record.score = payload.score;
        }
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
        await fs.appendFile(logPath, formatMirrorEntryBlock(record), 'utf8');
        writtenRecords += 1;

        for (const nd of noteDeltas) {
          const ndPrefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
          await fs.appendFile(telemetryPath, `${ndPrefix}${JSON.stringify(nd)}\n`, 'utf8');
          await fs.appendFile(
            logPath,
            formatMirrorUpdateBlock({
              entry_id: entryId,
              ts: nd.event_timestamp,
              event_type: 'note',
              note: nd.note_text,
            }),
            'utf8'
          );
          writtenRecords += 1;
        }
        return;
      }

      if (eventType === 'note' && typeof payload.noteText === 'string' && payload.noteText.trim()) {
        const delta = {
          schema_version: SCHEMA_VERSION,
          entry_id: entryId,
          event_type: 'note',
          event_timestamp: payload.eventTimestamp || fullEntry?.event_timestamp || null,
          note_text: payload.noteText,
        };
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
        await fs.appendFile(
          logPath,
          formatMirrorUpdateBlock({
            entry_id: entryId,
            ts: delta.event_timestamp,
            event_type: 'note',
            note: delta.note_text,
          }),
          'utf8'
        );
        writtenRecords += 1;
      } else if (eventType === 'rating') {
        const delta = {
          schema_version: SCHEMA_VERSION,
          entry_id: entryId,
          event_type: 'rating',
          event_timestamp: payload.eventTimestamp || fullEntry?.event_timestamp || null,
          ...(payload.rating !== undefined ? { rating: normalizeRating(payload.rating) } : {}),
          ...(payload.score !== undefined ? { score: payload.score } : {}),
        };
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
        await fs.appendFile(
          logPath,
          formatMirrorUpdateBlock({
            entry_id: entryId,
            ts: delta.event_timestamp,
            event_type: 'rating',
            rating: delta.rating,
            score: delta.score,
          }),
          'utf8'
        );
        writtenRecords += 1;
      } else if (eventType === 'attachment' && Array.isArray(payload.screenshotPaths)) {
        const delta = {
          schema_version: SCHEMA_VERSION,
          entry_id: entryId,
          event_type: 'attachment',
          event_timestamp: payload.eventTimestamp || fullEntry?.event_timestamp || null,
          screenshot_paths: normalizeStringArray(payload.screenshotPaths, true),
        };
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(delta)}\n`, 'utf8');
        await fs.appendFile(
          logPath,
          formatMirrorUpdateBlock({
            entry_id: entryId,
            ts: delta.event_timestamp,
            event_type: 'attachment',
            screenshot_paths: delta.screenshot_paths,
          }),
          'utf8'
        );
        writtenRecords += 1;
      } else if (eventType === 'session_end') {
        const source = fullEntry || payload.entry || { entry_id: entryId };
        const { record } = toBaseMirroredRecord(source, fallbackWsName);
        record.event_type = 'session_end';
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
        await fs.appendFile(
          logPath,
          formatMirrorUpdateBlock({
            entry_id: entryId,
            ts: record.event_timestamp || record.timestamp,
            event_type: 'session_end',
            rating: record.rating,
            score: record.score,
            tags: record.tags,
            screenshot_paths: record.screenshot_paths,
            category: record.category,
            summary: record.summary,
            steps: record.steps,
          }),
          'utf8'
        );
        writtenRecords += 1;
      }
    },
    lockOptions
  );

  return { written: writtenRecords > 0, count: writtenRecords, telemetryPath };
}

/**
 * Seeds `globalStoreRoot` with any missing entries from `workspaceRoot`,
 * deduplicating strictly by `entry_id` under `globalStoreRoot`'s write lock.
 *
 * @param {string} workspaceRoot
 * @param {string} globalStoreRoot
 * @param {{ lockOptions?: Record<string, any> }} [options]
 */
async function syncWorkspaceToGlobalStore(workspaceRoot, globalStoreRoot, options = {}) {
  const { lockOptions = {} } = options || {};
  if (!workspaceRoot || !globalStoreRoot || isSameStoreDir(workspaceRoot, globalStoreRoot)) {
    return { syncedCount: 0, skipped: true };
  }

  const wsEntries = await readEntries(workspaceRoot);
  if (wsEntries.length === 0) {
    return { syncedCount: 0, totalGlobalEntries: 0 };
  }

  const wsName = path.basename(path.resolve(workspaceRoot));
  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(globalStoreRoot);
  await fs.mkdir(vibelogDir, { recursive: true });

  let syncedCount = 0;
  let totalGlobalEntries = 0;

  await withWriteLock(
    lockPath,
    async () => {
      const existingRaw = await readRawTelemetryRecords(telemetryPath);
      const existingIds = new Set(existingRaw.map((r) => r.entry_id));

      for (const entry of wsEntries) {
        if (!entry || !entry.entry_id || existingIds.has(entry.entry_id)) {
          continue;
        }
        const { record, noteDeltas } = toBaseMirroredRecord(entry, wsName);
        const prefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
        await fs.appendFile(telemetryPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
        await fs.appendFile(logPath, formatMirrorEntryBlock(record), 'utf8');

        for (const nd of noteDeltas) {
          const ndPrefix = await ensureTrailingNewlineBeforeAppend(telemetryPath);
          await fs.appendFile(telemetryPath, `${ndPrefix}${JSON.stringify(nd)}\n`, 'utf8');
          await fs.appendFile(
            logPath,
            formatMirrorUpdateBlock({
              entry_id: record.entry_id,
              ts: nd.event_timestamp,
              event_type: 'note',
              note: nd.note_text,
            }),
            'utf8'
          );
        }

        existingIds.add(entry.entry_id);
        syncedCount += 1;
      }

      const finalRaw = await readRawTelemetryRecords(telemetryPath);
      totalGlobalEntries = replayTelemetryRecords(finalRaw).length;
    },
    lockOptions
  );

  return { syncedCount, totalGlobalEntries, telemetryPath };
}

module.exports = {
  SCHEMA_VERSION,
  VALID_CATEGORIES,
  VALID_EVENT_TYPES,
  VALID_IDES,
  VALID_RATINGS,
  appendAttachmentUpdate,
  appendEnrichmentUpdate,
  appendEntry,
  appendExpectedOutcomeUpdate,
  appendNoteUpdate,
  appendRatingUpdate,
  createEmptyEntry,
  ensureTrailingNewlineBeforeAppend,
  formatMirrorEntryBlock,
  formatMirrorUpdateBlock,
  getGlobalStoreDir,
  getTelemetryPaths,
  isSameStoreDir,
  mirrorTelemetryToStore,
  mirrorWorkspaceEventToGlobalStore,
  normalizeCategory,
  normalizeIde,
  normalizeModel,
  normalizeRating,
  normalizeSteps,
  normalizeSummary,
  readActiveLessonVersion,
  readEntries,
  readRawTelemetryRecords,
  replayTelemetryRecords,
  syncWorkspaceToGlobalStore,
};
