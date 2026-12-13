'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { getDefaultVisibleReportsDir } = require('./config');
const { withWriteLock } = require('./lock');
const { assertPathInsideDir } = require('./media');
const { createRedactor } = require('./redactor');
const { createClock } = require('./time');

const ALLOWED_REPORT_TYPES = new Set(['pptx', 'markdown', 'html', 'notepad', 'bundle']);
const MAX_INDEX_ITEMS = 100;
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TYPE_TO_LABEL = Object.freeze({
  pptx: 'Deck',
  markdown: 'Report',
  html: 'Dashboard',
  notepad: 'Summary',
  bundle: 'Bundle',
});

function sanitizeFileSegment(raw, fallback = 'Project') {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || fallback;
}

/**
 * Resolves the active user-scoped Visible Reports folder path (`reports.visibleDir` or Desktop default).
 */
function resolveVisibleReportsDir(config = {}, homeDir = os.homedir()) {
  const configured = config?.reports?.visibleDir;
  if (typeof configured === 'string' && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return getDefaultVisibleReportsDir(homeDir);
}

function buildVisibleReportFileName({
  projectName = 'Project',
  type = 'markdown',
  ext = null,
  dateKey = '2026-01-01',
} = {}) {
  const safeType = ALLOWED_REPORT_TYPES.has(type) ? type : 'markdown';
  const suffixLabel = TYPE_TO_LABEL[safeType] || 'Report';
  const defaultExt =
    safeType === 'pptx'
      ? 'pptx'
      : safeType === 'html'
        ? 'html'
        : safeType === 'notepad'
          ? 'txt'
          : 'md';
  const cleanExt = String(ext || defaultExt)
    .replace(/^\.+/, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toLowerCase() || defaultExt;
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))
    ? String(dateKey)
    : 'report';
  const safeProject = sanitizeFileSegment(projectName, 'Project');
  return `${safeDate}_${safeProject}_${suffixLabel}.${cleanExt}`;
}

async function readReportsIndex(visibleDir) {
  if (!visibleDir || typeof visibleDir !== 'string') {
    return { schema_version: 1, updatedAt: null, reports: [] };
  }
  const rootDir = path.resolve(visibleDir);
  const indexPath = assertPathInsideDir(rootDir, path.join(rootDir, 'index.json'));
  try {
    const text = await fs.readFile(indexPath, 'utf8');
    const parsed = JSON.parse(text);
    const reports = Array.isArray(parsed?.reports) ? parsed.reports : [];
    return {
      schema_version: 1,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      reports: reports.filter((r) => r && typeof r.fileName === 'string' && typeof r.filePath === 'string'),
    };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) {
      return { schema_version: 1, updatedAt: null, reports: [] };
    }
    throw err;
  }
}

async function pickUniqueVisiblePath(rootDir, initialFileName) {
  const ext = path.extname(initialFileName);
  const stem = initialFileName.slice(0, initialFileName.length - ext.length);
  for (let i = 1; i <= 99; i += 1) {
    const candidateName = i === 1 ? initialFileName : `${stem}-${i}${ext}`;
    const candidatePath = assertPathInsideDir(rootDir, path.join(rootDir, candidateName));
    try {
      await fs.access(candidatePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { fileName: candidateName, filePath: candidatePath };
      }
      throw err;
    }
  }
  const fallbackName = `${stem}-${crypto.randomUUID().slice(0, 6)}${ext}`;
  return {
    fileName: fallbackName,
    filePath: assertPathInsideDir(rootDir, path.join(rootDir, fallbackName)),
  };
}

async function writeFileAtomically(rootDir, targetPath, data) {
  const tmpPath = assertPathInsideDir(
    rootDir,
    path.join(rootDir, `.tmp-report-${process.pid}-${crypto.randomUUID()}`)
  );
  try {
    await fs.writeFile(tmpPath, data);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        if (err && TRANSIENT_FS_CODES.has(err.code) && attempt < 4) {
          await sleep(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Saves a clean, human-named report copy into the Visible Reports Hub folder and
 * appends a record to `<visibleDir>/index.json` under `.reports-index.lock`.
 */
async function saveReportToVisibleHub({
  visibleDir,
  projectName = 'Workspace',
  type = 'markdown',
  ext = null,
  content,
  redactor = null,
  clock = createClock(),
  lockOptions = {},
} = {}) {
  if (!visibleDir || typeof visibleDir !== 'string' || !visibleDir.trim()) {
    throw new Error('saveReportToVisibleHub requires a valid visibleDir path');
  }
  const trimmedDir = visibleDir.trim();
  if (/[\0\r\n]/.test(trimmedDir)) {
    throw new Error('Invalid characters in visibleDir path');
  }
  const isAbsWin = /^[A-Za-z]:[\\/]/.test(trimmedDir);
  const isAbsPosix = process.platform !== 'win32' && path.posix.isAbsolute(trimmedDir);
  if (!isAbsWin && !isAbsPosix) {
    throw new Error('visibleDir must be a local absolute directory path (UNC/relative paths rejected)');
  }
  if (redactor !== undefined && redactor !== null && typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to saveReportToVisibleHub');
  }

  const resolvedDir = path.resolve(trimmedDir);
  const safeType = ALLOWED_REPORT_TYPES.has(type) ? type : 'markdown';
  const dateKey = clock.nowIso().slice(0, 10);
  const baseName = buildVisibleReportFileName({ projectName, type: safeType, ext, dateKey });

  const isBinaryReport = safeType === 'pptx' || safeType === 'bundle';
  let payloadBuffer;
  if (isBinaryReport && (Buffer.isBuffer(content) || content instanceof Uint8Array)) {
    payloadBuffer = Buffer.from(content);
  } else {
    const rawStr =
      Buffer.isBuffer(content) || content instanceof Uint8Array
        ? Buffer.from(content).toString('utf8')
        : String(content ?? '');
    let ownedRedactor = null;
    const activeRedactor = redactor || (ownedRedactor = createRedactor());
    try {
      const redacted = await activeRedactor.redactText(rawStr);
      payloadBuffer = Buffer.from(redacted.text, 'utf8');
    } finally {
      if (ownedRedactor) {
        await ownedRedactor.dispose().catch(() => {});
      }
    }
  }

  await fs.mkdir(resolvedDir, { recursive: true });
  const lockPath = assertPathInsideDir(resolvedDir, path.join(resolvedDir, '.reports-index.lock'));
  const indexPath = assertPathInsideDir(resolvedDir, path.join(resolvedDir, 'index.json'));

  let savedRecord;
  await withWriteLock(
    lockPath,
    async () => {
      const target = await pickUniqueVisiblePath(resolvedDir, baseName);
      await writeFileAtomically(resolvedDir, target.filePath, payloadBuffer);

      const index = await readReportsIndex(resolvedDir);
      const cleanProjectName = sanitizeFileSegment(projectName, 'Workspace');
      savedRecord = {
        id: `rep_${crypto.randomUUID().slice(0, 12)}`,
        createdAt: clock.nowIso(),
        projectName: cleanProjectName,
        type: safeType,
        fileName: target.fileName,
        filePath: target.filePath,
        bytes: payloadBuffer.length,
      };
      const nextReports = [savedRecord, ...index.reports].slice(0, MAX_INDEX_ITEMS);
      const nextIndexText = `${JSON.stringify(
        {
          schema_version: 1,
          updatedAt: clock.nowIso(),
          reports: nextReports,
        },
        null,
        2
      )}\n`;
      await writeFileAtomically(resolvedDir, indexPath, Buffer.from(nextIndexText, 'utf8'));
    },
    lockOptions
  );

  return {
    saved: true,
    visibleDir: resolvedDir,
    indexPath,
    record: savedRecord,
  };
}

module.exports = {
  ALLOWED_REPORT_TYPES,
  MAX_INDEX_ITEMS,
  buildVisibleReportFileName,
  readReportsIndex,
  resolveVisibleReportsDir,
  sanitizeFileSegment,
  saveReportToVisibleHub,
};
