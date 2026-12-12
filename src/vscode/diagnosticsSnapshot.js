'use strict';

const vscode = require('vscode');
const {
  normalizeDiagnosticCode,
  normalizeDiagnosticSource,
  normalizeRelativePath,
} = require('../core/diagnostics');

/**
 * Maps VS Code DiagnosticSeverity enum values (`0 = Error`, `1 = Warning`,
 * `2 = Info`, `3 = Hint`) and returns normalized error-severity items only,
 * preserving safe `source` labels for Plugin Intelligence attribution.
 *
 * @param {string | null | undefined} workspaceRoot
 * @returns {Array<{ relativePath: string, code: string, severity: 'error', message: string, source?: string }>}
 */
function collectDiagnosticsSnapshot(workspaceRoot) {
  const allEntries = vscode.languages.getDiagnostics();
  const out = [];

  for (const [uri, diagnostics] of allEntries) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
      continue;
    }
    const fsPath = uri && uri.fsPath ? uri.fsPath : String(uri || '');
    const relativePath = normalizeRelativePath(fsPath, workspaceRoot);

    for (const diag of diagnostics) {
      if (!diag || diag.severity !== vscode.DiagnosticSeverity.Error) {
        continue;
      }
      const source = normalizeDiagnosticSource(diag.source);
      out.push({
        relativePath,
        code: normalizeDiagnosticCode(diag.code),
        severity: 'error',
        message: typeof diag.message === 'string' ? diag.message.trim() : String(diag.message ?? ''),
        ...(source ? { source } : {}),
      });
    }
  }

  return out;
}

/**
 * Collects both error and warning diagnostics across open files in the workspace
 * for Completed-Project X-Ray and Knowledge Graph attribution.
 */
function collectAllWorkspaceDiagnostics(workspaceRoot) {
  const allEntries = vscode.languages.getDiagnostics();
  const out = [];
  const errSev = vscode.DiagnosticSeverity?.Error ?? 0;
  const warnSev = vscode.DiagnosticSeverity?.Warning ?? 1;

  for (const [uri, diagnostics] of allEntries) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
      continue;
    }
    const fsPath = uri && uri.fsPath ? uri.fsPath : String(uri || '');
    const relativePath = normalizeRelativePath(fsPath, workspaceRoot);

    for (const diag of diagnostics) {
      if (!diag) continue;
      if (diag.severity !== errSev && diag.severity !== warnSev) continue;
      const source = normalizeDiagnosticSource(diag.source);
      out.push({
        file: relativePath,
        code: normalizeDiagnosticCode(diag.code),
        severity: diag.severity === errSev ? 'error' : 'warning',
        message: typeof diag.message === 'string' ? diag.message.trim() : String(diag.message ?? ''),
        ...(source ? { source } : {}),
      });
    }
  }

  return out;
}

module.exports = {
  collectAllWorkspaceDiagnostics,
  collectDiagnosticsSnapshot,
};
