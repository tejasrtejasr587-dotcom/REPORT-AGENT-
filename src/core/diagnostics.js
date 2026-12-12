'use strict';

const path = require('node:path');

/**
 * Normalizes VS Code diagnostic.code (string | number | { value, target } | undefined)
 * into a stable string without ever producing "[object Object]".
 *
 * @param {unknown} code
 * @returns {string}
 */
function normalizeDiagnosticCode(code) {
  if (code === undefined || code === null) {
    return 'UNKNOWN';
  }
  if (typeof code === 'string') {
    const trimmed = code.trim();
    return trimmed.length > 0 ? trimmed : 'UNKNOWN';
  }
  if (typeof code === 'number') {
    return Number.isFinite(code) ? String(code) : 'UNKNOWN';
  }
  if (typeof code === 'object' && 'value' in code) {
    return normalizeDiagnosticCode(code.value);
  }
  return 'UNKNOWN';
}

/**
 * Converts a file path into a workspace-relative forward-slash path.
 *
 * @param {string} filePath
 * @param {string|null|undefined} [workspaceRoot]
 * @returns {string}
 */
function normalizeRelativePath(filePath, workspaceRoot) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return 'unknown';
  }
  let rel = filePath.trim();
  if (workspaceRoot && typeof workspaceRoot === 'string') {
    const normRoot = path.win32.normalize(workspaceRoot);
    const normFile = path.win32.normalize(rel);
    const isAbs = path.win32.isAbsolute(normFile) || path.posix.isAbsolute(rel);
    if (isAbs) {
      // Handle Windows drive-letter casing differences cleanly
      if (
        process.platform === 'win32' ||
        /^[A-Za-z]:[\\/]/.test(normFile) ||
        /^[A-Za-z]:[\\/]/.test(normRoot)
      ) {
        const lowerRoot = normRoot.toLowerCase();
        const lowerFile = normFile.toLowerCase();
        if (lowerFile === lowerRoot) {
          rel = '.';
        } else if (
          lowerFile.startsWith(lowerRoot.endsWith('\\') ? lowerRoot : `${lowerRoot}\\`)
        ) {
          const offset = lowerRoot.endsWith('\\') ? normRoot.length : normRoot.length + 1;
          rel = normFile.slice(offset);
        } else {
          rel = path.win32.relative(normRoot, normFile);
        }
      } else {
        rel = path.relative(workspaceRoot, rel);
      }
    }
  }
  rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return rel || 'unknown';
}

function isErrorSeverity(severity) {
  if (severity === 0) {
    return true;
  }
  if (typeof severity === 'string') {
    return severity.trim().toLowerCase() === 'error';
  }
  return false;
}

function normalizeDiagnosticSource(source) {
  if (typeof source !== 'string') {
    return null;
  }
  const clean = source.trim().toLowerCase();
  return clean.length > 0 ? clean : null;
}

/**
 * Filters and normalizes diagnostic items to strictly `error` severity.
 *
 * @param {Array<Record<string, any>>} items
 * @param {string|null|undefined} [workspaceRoot]
 */
function normalizeErrorDiagnostics(items, workspaceRoot = null) {
  if (!Array.isArray(items)) {
    return [];
  }
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    if (!isErrorSeverity(item.severity)) {
      continue;
    }
    const rawPath = item.relativePath !== undefined ? item.relativePath : item.filePath || item.path;
    const source = normalizeDiagnosticSource(item.source);
    out.push({
      relativePath: normalizeRelativePath(rawPath, workspaceRoot),
      code: normalizeDiagnosticCode(item.code),
      severity: 'error',
      message: typeof item.message === 'string' ? item.message.trim() : String(item.message ?? ''),
      ...(source ? { source } : {}),
    });
  }
  return out;
}

function diagnosticMultisetKey(d) {
  return JSON.stringify([d.relativePath, d.code, d.severity, d.message]);
}

function buildMultiset(items) {
  const map = new Map();
  for (const item of items) {
    const key = diagnosticMultisetKey(item);
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, { item, count: 1 });
    }
  }
  return map;
}

/**
 * Computes true multiset diff of error diagnostics between `before` and `after`
 * snapshots on `(relativePath, code, severity, message)`.
 *
 * @param {Array<Record<string, any>>} beforeRaw
 * @param {Array<Record<string, any>>} afterRaw
 * @param {string|null|undefined} [workspaceRoot]
 */
function diffDiagnosticSnapshots(beforeRaw, afterRaw, workspaceRoot = null) {
  const before = normalizeErrorDiagnostics(beforeRaw, workspaceRoot);
  const after = normalizeErrorDiagnostics(afterRaw, workspaceRoot);

  const beforeMap = buildMultiset(before);
  const afterMap = buildMultiset(after);

  let errors_fixed = 0;
  const diagnostic_sources_fixed = {};
  for (const [key, beforeEntry] of beforeMap.entries()) {
    const afterCount = afterMap.has(key) ? afterMap.get(key).count : 0;
    if (beforeEntry.count > afterCount) {
      const fixedDelta = beforeEntry.count - afterCount;
      errors_fixed += fixedDelta;
      if (beforeEntry.item.source) {
        diagnostic_sources_fixed[beforeEntry.item.source] =
          (diagnostic_sources_fixed[beforeEntry.item.source] || 0) + fixedDelta;
      }
    }
  }

  let errors_added = 0;
  const addedCodesSet = new Set();
  const diagnostic_sources_added = {};
  for (const [key, afterEntry] of afterMap.entries()) {
    const beforeCount = beforeMap.has(key) ? beforeMap.get(key).count : 0;
    if (afterEntry.count > beforeCount) {
      const addedDelta = afterEntry.count - beforeCount;
      errors_added += addedDelta;
      addedCodesSet.add(afterEntry.item.code);
      if (afterEntry.item.source) {
        diagnostic_sources_added[afterEntry.item.source] =
          (diagnostic_sources_added[afterEntry.item.source] || 0) + addedDelta;
      }
    }
  }

  return {
    before,
    after,
    errors_fixed,
    errors_added,
    error_codes_added: Array.from(addedCodesSet).sort(),
    diagnostic_sources_fixed,
    diagnostic_sources_added,
  };
}

module.exports = {
  diffDiagnosticSnapshots,
  isErrorSeverity,
  normalizeDiagnosticCode,
  normalizeDiagnosticSource,
  normalizeErrorDiagnostics,
  normalizeRelativePath,
};
