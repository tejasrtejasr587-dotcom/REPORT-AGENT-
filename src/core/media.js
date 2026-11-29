'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { withWriteLock } = require('./lock');
const { appendAttachmentUpdate, getTelemetryPaths } = require('./telemetry');
const { createClock } = require('./time');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const ALLOWED_CHART_NAMES = new Set([
  'daily-score',
  'before-after',
  'waterfall',
  'pareto',
  'error-delta-histogram',
  'hour-ide-heatmap',
  'full-report',
]);

const CHART_KEY_TO_FILE_BASE = {
  dailyScore: 'daily-score',
  beforeAfter: 'before-after',
  waterfall: 'waterfall',
  pareto: 'pareto',
  errorDeltaHistogram: 'error-delta-histogram',
  hourIdeHeatmap: 'hour-ide-heatmap',
};

/**
 * Validates `entry_id` strictly against `[A-Za-z0-9_-]` to eliminate path traversal.
 *
 * @param {string} entryId
 * @returns {string}
 */
function assertSafeEntryId(entryId) {
  if (typeof entryId !== 'string' || !ENTRY_ID_RE.test(entryId)) {
    throw new Error(
      'Invalid entry_id: must match ^[A-Za-z0-9_-]{1,128}$ (path traversal characters rejected)'
    );
  }
  return entryId;
}

/**
 * Validates a chart asset name against the explicit allowlist.
 *
 * @param {string} chartName
 * @returns {string}
 */
function assertAllowedChartName(chartName) {
  if (typeof chartName !== 'string') {
    throw new Error('Invalid chart name: must be a string');
  }
  const mapped = CHART_KEY_TO_FILE_BASE[chartName] || chartName;
  if (!ALLOWED_CHART_NAMES.has(mapped)) {
    throw new Error(`Unsupported chart name: ${chartName}`);
  }
  return mapped;
}

/**
 * Verifies a path resolves strictly inside `baseDir` (case-insensitive on Windows).
 */
function assertPathInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);

  const cmpBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const cmpTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const prefix = cmpBase.endsWith(path.sep) ? cmpBase : `${cmpBase}${path.sep}`;

  if (!cmpTarget.startsWith(prefix)) {
    throw new Error(`Path escapes target directory: ${targetPath}`);
  }
  return resolvedTarget;
}

/**
 * Decodes and validates a PNG payload (Buffer/Uint8Array or base64/data URL),
 * enforcing PNG magic bytes (`89 50 4E 47 0D 0A 1A 0A`) and the 5 MB cap.
 *
 * @param {Buffer | Uint8Array | string} input
 * @returns {Buffer}
 */
function decodeAndValidatePng(input) {
  let buf;
  if (Buffer.isBuffer(input)) {
    buf = input;
  } else if (input instanceof Uint8Array) {
    buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    let b64 = trimmed;
    if (trimmed.startsWith('data:')) {
      const commaIdx = trimmed.indexOf(',');
      const meta = commaIdx >= 0 ? trimmed.slice(0, commaIdx).toLowerCase() : '';
      if (!meta.startsWith('data:image/png') || !meta.includes(';base64')) {
        throw new Error('Invalid image data URL: only data:image/png;base64,... is accepted');
      }
      b64 = trimmed.slice(commaIdx + 1);
    }
    const maxB64Len = Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 128;
    if (b64.length === 0 || b64.length > maxB64Len) {
      throw new Error(`PNG payload exceeds 5 MB cap or is empty`);
    }
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) {
      throw new Error('Invalid base64 encoding in PNG payload');
    }
    buf = Buffer.from(b64, 'base64');
  } else {
    throw new Error('Unsupported PNG payload type');
  }

  if (buf.length < PNG_MAGIC.length) {
    throw new Error('PNG payload too small (missing PNG signature)');
  }
  if (buf.length > MAX_MEDIA_BYTES) {
    throw new Error(`PNG payload (${buf.length} bytes) exceeds 5 MB limit (${MAX_MEDIA_BYTES})`);
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('Invalid PNG signature (expected 89 50 4E 47 0D 0A 1A 0A)');
  }
  return buf;
}

async function findNextAttachmentIndex(mediaDir, safeEntryId) {
  let entries;
  try {
    entries = await fs.readdir(mediaDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 1;
    }
    throw err;
  }

  const prefix = `${safeEntryId}_`;
  let maxN = 0;
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.png')) continue;
    const numPart = name.slice(prefix.length, -4);
    if (/^\d+$/.test(numPart)) {
      const n = Number(numPart);
      if (Number.isSafeInteger(n) && n > maxN) {
        maxN = n;
      }
    }
  }
  return maxN + 1;
}

/**
 * Validates and persists a user-confirmed pasted PNG attachment into
 * `.vibelog/media/<entry_id>_<n>.png` and appends a compact `attachment` event.
 *
 * @param {string} workspaceRoot
 * @param {{
 *   entry_id: string,
 *   pngData: Buffer | Uint8Array | string,
 *   confirmed: boolean,
 * }} input
 * @param {{ clock?: ReturnType<typeof createClock>, lockOptions?: Record<string, any> }} [deps]
 */
async function savePastedPngAttachment(workspaceRoot, input, deps = {}) {
  if (!input || input.confirmed !== true) {
    throw new Error('Explicit user preview confirmation is required before saving pasted images');
  }
  const safeEntryId = assertSafeEntryId(input.entry_id);
  const pngBuffer = decodeAndValidatePng(input.pngData);

  const { mediaDir, lockPath } = getTelemetryPaths(workspaceRoot);
  const clock = deps.clock || createClock();
  const lockOptions = deps.lockOptions || {};

  await fs.mkdir(mediaDir, { recursive: true });

  let savedFileName = null;
  let savedFullPath = null;
  let relPath = null;

  await withWriteLock(
    `${lockPath}.media`,
    async () => {
      let index = await findNextAttachmentIndex(mediaDir, safeEntryId);
      while (true) {
        const candidateName = `${safeEntryId}_${index}.png`;
        const candidatePath = assertPathInsideDir(mediaDir, path.join(mediaDir, candidateName));
        try {
          const fh = await fs.open(candidatePath, 'wx');
          try {
            await fh.writeFile(pngBuffer);
          } finally {
            await fh.close();
          }
          savedFileName = candidateName;
          savedFullPath = candidatePath;
          relPath = `.vibelog/media/${candidateName}`;
          break;
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            index += 1;
            continue;
          }
          throw err;
        }
      }
    },
    lockOptions
  );

  let delta;
  try {
    delta = await appendAttachmentUpdate(
      workspaceRoot,
      {
        entry_id: safeEntryId,
        screenshot_paths: [relPath],
      },
      { clock, lockOptions }
    );
  } catch (err) {
    if (savedFullPath) {
      await fs.unlink(savedFullPath).catch(() => {});
    }
    throw err;
  }

  return {
    entry_id: safeEntryId,
    fileName: savedFileName,
    fullPath: savedFullPath,
    relativePath: relPath,
    bytes: pngBuffer.length,
    delta,
  };
}

module.exports = {
  ALLOWED_CHART_NAMES,
  CHART_KEY_TO_FILE_BASE,
  MAX_MEDIA_BYTES,
  PNG_MAGIC,
  assertAllowedChartName,
  assertPathInsideDir,
  assertSafeEntryId,
  decodeAndValidatePng,
  savePastedPngAttachment,
};
