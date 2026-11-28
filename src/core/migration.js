'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { withWriteLock } = require('./lock');
const { scanTextForSecrets } = require('./redactor');
const {
  SCHEMA_VERSION,
  getTelemetryPaths,
  normalizeIde,
  normalizeModel,
  normalizeRating,
  readRawTelemetryRecords,
} = require('./telemetry');
const { createClock, parseIsoWithOffset } = require('./time');

/**
 * Computes deterministic legacy ID: sha256(raw_block + ":" + ordinal).
 *
 * @param {string} rawBlock
 * @param {number} ordinal
 * @returns {string}
 */
function computeLegacyEntryId(rawBlock, ordinal) {
  return crypto
    .createHash('sha256')
    .update(`${rawBlock}:${ordinal}`, 'utf8')
    .digest('hex');
}

function parseHeaderMetadata(headerLines) {
  const meta = {
    entry_id: null,
    timestamp: null,
    ide: null,
    model: null,
    rating: null,
    score: null,
    workspace_name: null,
    branch: null,
    active_file: null,
    tags: [],
  };

  const joined = headerLines.join(' ').trim();
  if (!joined) {
    return meta;
  }

  // Extract key=value tokens if present
  const kvRe = /\b(entry_id|ts|timestamp|ide|model|rating|score|workspace|branch|file|tags)=([^\s\]]+)/gi;
  let match;
  while ((match = kvRe.exec(joined)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2];
    if (key === 'entry_id') {
      if (val && val !== 'null') {
        meta.entry_id = val;
      }
    } else if (key === 'ts' || key === 'timestamp') {
      if (parseIsoWithOffset(val)) {
        meta.timestamp = val;
      }
    } else if (key === 'ide') {
      meta.ide = normalizeIde(val === 'null' ? null : val);
    } else if (key === 'model') {
      meta.model = normalizeModel(val === 'null' ? null : val);
    } else if (key === 'rating') {
      meta.rating = normalizeRating(val === 'unrated' || val === 'null' ? null : val);
    } else if (key === 'score') {
      const n = Number(val);
      if (val !== 'null' && Number.isFinite(n)) {
        meta.score = n;
      }
    } else if (key === 'workspace') {
      meta.workspace_name = val === 'unknown' || val === 'null' ? null : val;
    } else if (key === 'branch') {
      meta.branch = val === 'unknown' || val === 'null' ? null : val;
    } else if (key === 'file') {
      meta.active_file = val === 'none' || val === 'null' ? null : val;
    } else if (key === 'tags') {
      if (val !== 'none' && val !== 'null') {
        meta.tags = val
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
      }
    }
  }

  // Fallback: detect standalone ISO timestamp and colon-style labels in header
  if (!meta.timestamp) {
    const isoMatch = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(
      joined
    );
    if (isoMatch && parseIsoWithOffset(isoMatch[1])) {
      meta.timestamp = isoMatch[1];
    }
  }
  if (!meta.ide) {
    const ideColon = /\bide:\s*([^\s|,\]]+)/i.exec(joined);
    if (ideColon) {
      meta.ide = normalizeIde(ideColon[1]);
    }
  }
  if (!meta.rating) {
    const ratingColon = /\brating:\s*([^\s|,\]]+)/i.exec(joined);
    if (ratingColon) {
      meta.rating = normalizeRating(ratingColon[1]);
    }
  }

  return meta;
}

/**
 * Splits legacy `.vibelog/log.txt` into raw entry blocks delimited by `=====`.
 * Ignores `[UPDATE ...]` delta mirror blocks so re-migrating a modern mirror
 * does not double-count updates as standalone entries.
 *
 * @param {string} rawText
 * @param {string} fallbackTimestamp
 */
function parseLegacyLogBlocks(rawText, fallbackTimestamp) {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const rawChunks = normalized.split(/^=====\s*$/m);
  const parsed = [];

  for (let i = 0; i < rawChunks.length; i += 1) {
    const rawBlock = rawChunks[i].replace(/^\n+|\n+$/g, '');
    if (!rawBlock) {
      continue;
    }
    const lines = rawBlock.split('\n');
    if (lines[0] && lines[0].startsWith('[UPDATE ')) {
      continue;
    }
    const ordinal = parsed.length;

    const promptIdx = lines.findIndex((l) => l.trim() === '[prompt]');
    const outputIdx = lines.findIndex((l) => l.trim() === '[output]');

    let headerLines = [];
    let promptLines = [];
    let outputLines = [];

    if (promptIdx !== -1) {
      headerLines = lines.slice(0, promptIdx);
      if (outputIdx !== -1 && outputIdx > promptIdx) {
        promptLines = lines.slice(promptIdx + 1, outputIdx);
        outputLines = lines.slice(outputIdx + 1);
      } else {
        promptLines = lines.slice(promptIdx + 1);
      }
    } else if (outputIdx !== -1) {
      headerLines = lines.slice(0, outputIdx);
      outputLines = lines.slice(outputIdx + 1);
    } else {
      headerLines = lines.slice(0, 1);
      promptLines = lines.slice(1);
    }

    const meta = parseHeaderMetadata(headerLines);
    const entryId = meta.entry_id || computeLegacyEntryId(rawBlock, ordinal);

    parsed.push({
      ordinal,
      rawBlock,
      entry_id: entryId,
      timestamp: meta.timestamp || fallbackTimestamp,
      ide: meta.ide,
      model: meta.model,
      rating: meta.rating,
      score: meta.score,
      workspace_name: meta.workspace_name,
      branch: meta.branch,
      active_file: meta.active_file,
      tags: meta.tags,
      prompt: promptLines.join('\n').replace(/^\\=====$/gm, '====='),
      output: outputLines.join('\n').replace(/^\\=====$/gm, '====='),
    });
  }

  return parsed;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function createBackupSnapshot(workspaceRoot, stamp) {
  const { vibelogDir, telemetryPath, logPath, backupsDir } = getTelemetryPaths(workspaceRoot);
  const configPath = path.join(vibelogDir, 'config.json');

  let backupDir = path.join(backupsDir, `pre-migration-${stamp}`);
  let suffix = 1;
  while (await fileExists(backupDir)) {
    backupDir = path.join(backupsDir, `pre-migration-${stamp}-${suffix}`);
    suffix += 1;
  }
  await fs.mkdir(backupDir, { recursive: true });

  const backedUpFiles = [];
  for (const [src, name] of [
    [logPath, 'log.txt'],
    [telemetryPath, 'telemetry.jsonl'],
    [configPath, 'config.json'],
  ]) {
    if (await fileExists(src)) {
      const dst = path.join(backupDir, name);
      await fs.copyFile(src, dst);
      backedUpFiles.push(dst);
    }
  }

  return { backupDir, backedUpFiles };
}

async function checkGitignoreNeedsVibelog(workspaceRoot) {
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  try {
    const content = await fs.readFile(gitignorePath, 'utf8');
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    const alreadyIgnored = lines.some(
      (l) => l === '.vibelog' || l === '.vibelog/' || l === '/.vibelog' || l === '/.vibelog/'
    );
    return !alreadyIgnored;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return true;
    }
    return false;
  }
}

/**
 * Safely migrates legacy `.vibelog/log.txt` into `.vibelog/telemetry.jsonl`:
 *  - Never modifies or rewrites `.vibelog/log.txt` in place
 *  - Scans legacy `log.txt` read-only for potential secrets & proposes `.gitignore`
 *  - Creates a full backup snapshot before writing `telemetry.jsonl`
 *  - Redacts migrated prompt/output fail-closed before appending `telemetry.jsonl`
 *  - Uses deterministic IDs `sha256(raw_block + ":" + ordinal)` for idempotency
 */
async function migrateLegacyLog(workspaceRoot, deps) {
  const { redactor, clock = createClock(), lockOptions = {} } = deps || {};
  if (!redactor || typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: migrateLegacyLog requires a valid redactor');
  }

  const { vibelogDir, telemetryPath, logPath, lockPath } = getTelemetryPaths(workspaceRoot);
  if (!(await fileExists(logPath))) {
    return {
      foundLegacyLog: false,
      backupDir: null,
      backedUpFiles: [],
      migratedCount: 0,
      skippedCount: 0,
      migratedIds: [],
      secretScan: { hasFindings: false, findings: [] },
      proposeGitignore: false,
    };
  }

  const rawText = await fs.readFile(logPath, 'utf8');
  const secretScan = scanTextForSecrets(rawText);
  const { backupDir, backedUpFiles } = await createBackupSnapshot(
    workspaceRoot,
    clock.nowSafeStamp()
  );

  const parsedBlocks = parseLegacyLogBlocks(rawText, clock.nowIso());

  // Redact all incoming text fail-closed BEFORE acquiring lock or writing telemetry.jsonl
  const preparedRecords = [];
  for (const block of parsedBlocks) {
    const redactedPrompt = (await redactor.redactText(block.prompt)).text;
    const redactedOutput = (await redactor.redactText(block.output)).text;
    const redactedTags = [];
    for (const tag of block.tags) {
      redactedTags.push((await redactor.redactText(tag)).text);
    }

    preparedRecords.push({
      schema_version: SCHEMA_VERSION,
      entry_id: block.entry_id,
      event_type: 'migration',
      timestamp: block.timestamp,
      event_timestamp: clock.nowIso(),
      duration_sec: null,
      session_id: null,
      retry_chain_id: null,
      ide: block.ide,
      model: block.model,
      workspace_name: block.workspace_name,
      active_file: block.active_file,
      language: null,
      capture_source: 'migration',
      git: {
        branch: block.branch,
        head_before: null,
        head_after: null,
        dirty_baseline: null,
        untracked_before: [],
        untracked_after: [],
        files_touched: [],
        lines_added: null,
        lines_removed: null,
      },
      diagnostics: {
        before: [],
        after: [],
        errors_fixed: 0,
        errors_added: 0,
        error_codes_added: [],
      },
      prompt: redactedPrompt,
      output: redactedOutput,
      prompt_chars: redactedPrompt.length,
      output_chars: redactedOutput.length,
      rating: block.rating,
      score: block.score,
      score_breakdown: null,
      flags: { vague: false, retry: false },
      tags: redactedTags,
      lesson_version: null,
      screenshot_paths: [],
    });
  }

  await fs.mkdir(vibelogDir, { recursive: true });

  const migratedIds = [];
  let skippedCount = 0;

  await withWriteLock(
    lockPath,
    async () => {
      const existingRecords = await readRawTelemetryRecords(telemetryPath);
      const knownIds = new Set(existingRecords.map((r) => r.entry_id));

      const linesToAppend = [];
      for (const rec of preparedRecords) {
        if (knownIds.has(rec.entry_id)) {
          skippedCount += 1;
          continue;
        }
        knownIds.add(rec.entry_id);
        migratedIds.push(rec.entry_id);
        linesToAppend.push(`${JSON.stringify(rec)}\n`);
      }

      if (linesToAppend.length > 0) {
        await fs.appendFile(telemetryPath, linesToAppend.join(''), 'utf8');
      }
    },
    lockOptions
  );

  const proposeGitignore = secretScan.hasFindings
    ? await checkGitignoreNeedsVibelog(workspaceRoot)
    : false;

  return {
    foundLegacyLog: true,
    backupDir,
    backedUpFiles,
    migratedCount: migratedIds.length,
    skippedCount,
    migratedIds,
    secretScan,
    proposeGitignore,
  };
}

module.exports = {
  checkGitignoreNeedsVibelog,
  computeLegacyEntryId,
  createBackupSnapshot,
  migrateLegacyLog,
  parseLegacyLogBlocks,
};
