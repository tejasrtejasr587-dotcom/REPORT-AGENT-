'use strict';

const vscode = require('vscode');
const { normalizeDiagnosticCode, normalizeRelativePath } = require('../core/diagnostics');

/**
 * Maps VS Code DiagnosticSeverity enum values (`0 = Error`, `1 = Warning`,
 * `2 = Info`, `3 = Hint`) and returns normalized error-severity items only.
 *
 * @param {string | null | undefined} workspaceRoot
 * @returns {Array<{ relativePath: string, code: string, severity: 'error', message: string }>}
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
      out.push({
        relativePath,
        code: normalizeDiagnosticCode(diag.code),
        severity: 'error',
        message: typeof diag.message === 'string' ? diag.message.trim() : String(diag.message ?? ''),
      });
    }
  }

  return out;
}

module.exports = {
  collectDiagnosticsSnapshot,
};
