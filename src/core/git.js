'use strict';

function normalizeGitPath(rawPath) {
  let p = String(rawPath || '').trim();
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
    p = p.slice(1, -1);
  }
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Parses `git status --porcelain=v1 -uall` (or line-split output).
 * Works cleanly even on an unborn HEAD (zero commits).
 *
 * @param {string} stdout
 * @returns {{ dirty: boolean, untracked: string[], changedFiles: string[] }}
 */
function parseGitStatusPorcelain(stdout) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return { dirty: false, untracked: [], changedFiles: [] };
  }
  const lines = stdout.split(/\r?\n/).filter((l) => l.length >= 3);
  const untracked = [];
  const changedSet = new Set();

  for (const line of lines) {
    const status = line.slice(0, 2);
    let filePart = line.slice(3);
    if (status.includes('R') || status.includes('C')) {
      const arrowIdx = filePart.indexOf(' -> ');
      if (arrowIdx !== -1) {
        filePart = filePart.slice(arrowIdx + 4);
      }
    }
    const cleanPath = normalizeGitPath(filePart);
    if (!cleanPath) continue;
    if (status === '??') {
      untracked.push(cleanPath);
    } else {
      changedSet.add(cleanPath);
    }
  }

  return {
    dirty: lines.length > 0,
    untracked: Array.from(new Set(untracked)).sort(),
    changedFiles: Array.from(changedSet).sort(),
  };
}

/**
 * Parses `git diff --numstat` output safely, skipping binary rows (`-\t-\tpath`)
 * without ever producing NaN while still recording touched file paths.
 *
 * @param {string} stdout
 * @returns {{ filesTouched: string[], linesAdded: number, linesRemoved: number }}
 */
function parseGitNumstat(stdout) {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    return { filesTouched: [], linesAdded: 0, linesRemoved: 0 };
  }
  const lines = stdout.split(/\r?\n/);
  const filesSet = new Set();
  let linesAdded = 0;
  let linesRemoved = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const rawAdd = parts[0].trim();
    const rawDel = parts[1].trim();
    let rawPath = parts.slice(2).join('\t').trim();
    // Handle rename notation `{old => new}` or `old => new` cleanly
    if (rawPath.includes(' => ')) {
      rawPath = rawPath.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1');
      if (rawPath.includes(' => ')) {
        rawPath = rawPath.split(' => ').pop();
      }
    }
    const cleanPath = normalizeGitPath(rawPath);
    if (cleanPath) {
      filesSet.add(cleanPath);
    }

    if (rawAdd !== '-' && /^\d+$/.test(rawAdd)) {
      linesAdded += Number(rawAdd);
    }
    if (rawDel !== '-' && /^\d+$/.test(rawDel)) {
      linesRemoved += Number(rawDel);
    }
  }

  return {
    filesTouched: Array.from(filesSet).sort(),
    linesAdded,
    linesRemoved,
  };
}

function emptyGitSnapshot() {
  return {
    branch: null,
    head_before: null,
    head_after: null,
    dirty_baseline: null,
    untracked_before: [],
    untracked_after: [],
    files_touched: [],
    lines_added: null,
    lines_removed: null,
  };
}

module.exports = {
  emptyGitSnapshot,
  normalizeGitPath,
  parseGitNumstat,
  parseGitStatusPorcelain,
};
