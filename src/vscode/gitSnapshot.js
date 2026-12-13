'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
  emptyGitSnapshot,
  parseGitNumstat,
  parseGitStatusPorcelain,
} = require('../core/git');

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 3000;
const GIT_MAX_BUFFER = 1024 * 1024;

function parseBranchForEachRef(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    return [];
  }
  const out = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    const name = (parts[0] || '').trim();
    if (!name) continue;
    const upstream = (parts[1] || '').trim() || null;
    const trackText = (parts[2] || '').trim();
    const isCurrent = parts[3] === '*';
    const lastCommitDate = (parts[4] || '').trim() || null;
    const lastCommitSubject = (parts.slice(5).join('\t') || '').trim() || null;
    let ahead = 0;
    let behind = 0;
    const aM = /ahead\s+(\d+)/i.exec(trackText);
    const bM = /behind\s+(\d+)/i.exec(trackText);
    if (aM) ahead = Number.parseInt(aM[1], 10) || 0;
    if (bM) behind = Number.parseInt(bM[1], 10) || 0;
    out.push({
      name,
      isCurrent,
      upstream,
      ahead,
      behind,
      lastCommitDate,
      lastCommitSubject,
    });
  }
  return out;
}

async function runGit(args, cwd, gitBin = 'git') {
  try {
    const { stdout } = await execFileAsync(gitBin, args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) };
  } catch (err) {
    return { ok: false, stdout: '', error: err };
  }
}

async function detectBranchAndRepo(cwd, gitBin = 'git') {
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, gitBin);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { isRepo: false, branch: null, head: null };
  }

  let branch = null;
  const revBranch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, gitBin);
  if (revBranch.ok && revBranch.stdout.trim()) {
    branch = revBranch.stdout.trim();
  } else {
    const symBranch = await runGit(['symbolic-ref', '--short', 'HEAD'], cwd, gitBin);
    if (symBranch.ok && symBranch.stdout.trim()) {
      branch = symBranch.stdout.trim();
    }
  }

  let head = null;
  const revHead = await runGit(['rev-parse', 'HEAD'], cwd, gitBin);
  if (revHead.ok && revHead.stdout.trim()) {
    head = revHead.stdout.trim();
  }

  return { isRepo: true, branch, head };
}

/**
 * Captures git start snapshot (`branch`, `head_before`, `dirty_baseline`, `untracked_before`).
 * Never throws: degrades cleanly to null fields on non-git folders, missing `git`,
 * untrusted workspaces, or unborn `HEAD`.
 */
async function captureGitStart(workspaceRoot, options = {}) {
  const gitBin = options.gitBin || 'git';
  if (!workspaceRoot || options.isTrusted === false) {
    return emptyGitSnapshot();
  }

  const repo = await detectBranchAndRepo(workspaceRoot, gitBin);
  if (!repo.isRepo) {
    return emptyGitSnapshot();
  }

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall'], workspaceRoot, gitBin);
  const parsedStatus = statusRes.ok
    ? parseGitStatusPorcelain(statusRes.stdout)
    : { dirty: null, untracked: [], changedFiles: [] };

  return {
    branch: repo.branch,
    head_before: repo.head,
    head_after: null,
    dirty_baseline: parsedStatus.dirty,
    untracked_before: parsedStatus.untracked,
    untracked_after: [],
    files_touched: [],
    lines_added: null,
    lines_removed: null,
  };
}

/**
 * Captures git end snapshot (`head_after`, `untracked_after`, `files_touched`,
 * `lines_added`, `lines_removed`), handling unborn HEAD and binary numstat rows safely.
 */
async function captureGitEnd(workspaceRoot, startSnapshot = null, options = {}) {
  const gitBin = options.gitBin || 'git';
  const base = startSnapshot ? { ...emptyGitSnapshot(), ...startSnapshot } : emptyGitSnapshot();
  if (!workspaceRoot || options.isTrusted === false) {
    return base;
  }

  const repo = await detectBranchAndRepo(workspaceRoot, gitBin);
  if (!repo.isRepo) {
    return base;
  }

  const statusRes = await runGit(['status', '--porcelain=v1', '-uall'], workspaceRoot, gitBin);
  const parsedStatus = statusRes.ok
    ? parseGitStatusPorcelain(statusRes.stdout)
    : { dirty: false, untracked: [], changedFiles: [] };

  let numstat = { filesTouched: [], linesAdded: 0, linesRemoved: 0 };
  if (base.head_before) {
    const diffRes = await runGit(['diff', '--numstat', base.head_before], workspaceRoot, gitBin);
    if (diffRes.ok) {
      numstat = parseGitNumstat(diffRes.stdout);
    }
  } else {
    // Unborn HEAD (zero commits): inspect staged (--cached) + unstaged working tree numstat
    const [cachedRes, workRes] = await Promise.all([
      runGit(['diff', '--cached', '--numstat'], workspaceRoot, gitBin),
      runGit(['diff', '--numstat'], workspaceRoot, gitBin),
    ]);
    const cStat = cachedRes.ok ? parseGitNumstat(cachedRes.stdout) : { filesTouched: [], linesAdded: 0, linesRemoved: 0 };
    const wStat = workRes.ok ? parseGitNumstat(workRes.stdout) : { filesTouched: [], linesAdded: 0, linesRemoved: 0 };
    numstat = {
      filesTouched: Array.from(new Set([...cStat.filesTouched, ...wStat.filesTouched])).sort(),
      linesAdded: cStat.linesAdded + wStat.linesAdded,
      linesRemoved: cStat.linesRemoved + wStat.linesRemoved,
    };
  }

  const beforeUntracked = new Set(base.untracked_before || []);
  const newlyUntracked = parsedStatus.untracked.filter((p) => !beforeUntracked.has(p));

  const touchedSet = new Set([
    ...numstat.filesTouched,
    ...parsedStatus.changedFiles,
    ...newlyUntracked,
  ]);

  return {
    branch: repo.branch || base.branch,
    head_before: base.head_before,
    head_after: repo.head,
    dirty_baseline: base.dirty_baseline,
    untracked_before: base.untracked_before || [],
    untracked_after: parsedStatus.untracked,
    files_touched: Array.from(touchedSet).sort(),
    lines_added: numstat.linesAdded,
    lines_removed: numstat.linesRemoved,
  };
}

/**
 * Collects bounded git commit + numstat history safely (`git log -n 200 --numstat`).
 * Returns `''` cleanly on non-git folders, untrusted workspaces, or timeouts.
 */
async function collectGitHistoryLog(workspaceRoot, options = {}) {
  const gitBin = options.gitBin || 'git';
  const maxCommits =
    typeof options.maxCommits === 'number' && options.maxCommits > 0
      ? Math.min(options.maxCommits, 200)
      : 200;
  if (!workspaceRoot || options.isTrusted === false) {
    return '';
  }

  const repo = await detectBranchAndRepo(workspaceRoot, gitBin);
  if (!repo.isRepo) {
    return '';
  }

  const logRes = await runGit(
    [
      'log',
      '-n',
      String(maxCommits),
      '--numstat',
      '--date=iso-strict',
      '--format=COMMIT%x09%H%x09%aI%x09%s',
    ],
    workspaceRoot,
    gitBin
  );
  return logRes.ok ? logRes.stdout : '';
}

/**
 * Safely collects full branch list, ahead/behind sync tracking, genesis commit,
 * total commit count, and recent commit summaries for Project Journey analysis.
 * Bounded at 3s timeout; degrades cleanly on non-git folders or unborn HEAD.
 */
async function collectGitJourneySnapshot(workspaceRoot, options = {}) {
  const gitBin = options.gitBin || 'git';
  if (!workspaceRoot || options.isTrusted === false) {
    return {
      available: false,
      currentBranch: null,
      totalCommits: 0,
      genesisCommit: null,
      branches: [],
      recentCommits: [],
    };
  }

  const repo = await detectBranchAndRepo(workspaceRoot, gitBin);
  if (!repo.isRepo) {
    return {
      available: false,
      currentBranch: null,
      totalCommits: 0,
      genesisCommit: null,
      branches: [],
      recentCommits: [],
    };
  }

  const [refsRes, countRes, genesisRes, recentRes] = await Promise.all([
    runGit(
      [
        'for-each-ref',
        '--format=%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(HEAD)%09%(committerdate:iso-strict)%09%(subject)',
        'refs/heads',
      ],
      workspaceRoot,
      gitBin
    ),
    runGit(['rev-list', '--count', 'HEAD'], workspaceRoot, gitBin),
    runGit(
      ['log', '--reverse', '-n', '1', '--date=iso-strict', '--format=%H%x09%aI%x09%s', 'HEAD'],
      workspaceRoot,
      gitBin
    ),
    runGit(['log', '-n', '20', '--date=iso-strict', '--format=%h%x09%aI%x09%s', 'HEAD'], workspaceRoot, gitBin),
  ]);

  let branches = refsRes.ok ? parseBranchForEachRef(refsRes.stdout) : [];
  if (branches.length === 0 && repo.branch) {
    branches = [
      {
        name: repo.branch,
        isCurrent: true,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitDate: null,
        lastCommitSubject: null,
      },
    ];
  }

  const totalCommits = countRes.ok ? Number.parseInt(countRes.stdout.trim(), 10) || 0 : 0;

  let genesisCommit = null;
  if (genesisRes.ok && genesisRes.stdout.trim()) {
    const firstLine = genesisRes.stdout.trim().split(/\r?\n/)[0];
    const parts = firstLine.split('\t');
    genesisCommit = {
      hash: (parts[0] || '').trim() || null,
      date: (parts[1] || '').trim() || null,
      message: (parts.slice(2).join('\t') || '').trim() || null,
    };
  }

  const recentCommits = [];
  if (recentRes.ok && recentRes.stdout.trim()) {
    for (const line of recentRes.stdout.trim().split(/\r?\n/)) {
      const parts = line.split('\t');
      if (!parts[0]) continue;
      recentCommits.push({
        hash: parts[0].trim(),
        date: (parts[1] || '').trim() || null,
        message: (parts.slice(2).join('\t') || '').trim(),
      });
    }
  }

  return {
    available: true,
    currentBranch: repo.branch,
    totalCommits,
    genesisCommit,
    branches,
    recentCommits,
  };
}

module.exports = {
  captureGitEnd,
  captureGitStart,
  collectGitHistoryLog,
  collectGitJourneySnapshot,
  detectBranchAndRepo,
  runGit,
};
