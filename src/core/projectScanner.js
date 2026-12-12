'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizeRelativePath, normalizeDiagnosticCode } = require('./diagnostics');
const { applyBuiltInRedaction } = require('./redactor');
const { createClock } = require('./time');

const DEFAULT_MAX_FILES = 1000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_COMMITS = 200;

const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.vibelog',
  'vibelog-data',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  'out',
  'coverage',
  '.cache',
  '.idea',
  '.vs',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.webp',
  '.bmp',
  '.svgz',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.vsix',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
  '.wav',
  '.bin',
  '.node',
  '.wasm',
  '.pyc',
]);

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.pfx|.*\.p12|id_rsa.*|id_ed25519.*|.*credentials.*\.json|.*secrets?.*\.json)$/i;

const EXT_TO_LANGUAGE = Object.freeze({
  '.js': 'JavaScript',
  '.cjs': 'JavaScript',
  '.mjs': 'JavaScript',
  '.jsx': 'React JSX',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript React',
  '.py': 'Python',
  '.json': 'JSON',
  '.md': 'Markdown',
  '.mdx': 'Markdown',
  '.html': 'HTML',
  '.htm': 'HTML',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.less': 'CSS',
  '.yml': 'YAML',
  '.yaml': 'YAML',
  '.toml': 'TOML',
  '.ps1': 'PowerShell',
  '.sh': 'Shell',
  '.bat': 'Batch',
  '.cmd': 'Batch',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.c': 'C',
  '.cpp': 'C++',
  '.h': 'C/C++ Header',
  '.hpp': 'C/C++ Header',
  '.sql': 'SQL',
});

const CODE_READABLE_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.py',
  '.json',
  '.md',
  '.mdx',
  '.html',
  '.htm',
  '.css',
  '.yml',
  '.yaml',
  '.toml',
  '.txt',
]);

function normalizeRelPosix(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function isInsideRealRoot(realRoot, candidateReal) {
  const normRoot = path.resolve(realRoot);
  const normCand = path.resolve(candidateReal);
  const rootCmp = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const candCmp = process.platform === 'win32' ? normCand.toLowerCase() : normCand;
  if (candCmp === rootCmp) {
    return true;
  }
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return candCmp.startsWith(prefix);
}

function detectLanguageForFile(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base === 'dockerfile') {
    return { ext: 'dockerfile', language: 'Docker' };
  }
  const ext = path.extname(base);
  if (!ext) {
    return { ext: '(none)', language: 'Other' };
  }
  return {
    ext,
    language: EXT_TO_LANGUAGE[ext] || ext.slice(1).toUpperCase(),
  };
}

/**
 * Parses bounded `git log -n 200 --numstat --date=iso-strict --format="COMMIT%x09%H%x09%aI%x09%s"` output.
 * Degrades cleanly on non-git or empty logs.
 *
 * @param {string | null | undefined} gitLogText
 * @param {{ maxCommits?: number }} [options]
 */
function parseGitHistoryStats(gitLogText, options = {}) {
  const maxCommits =
    typeof options.maxCommits === 'number' && options.maxCommits > 0
      ? options.maxCommits
      : DEFAULT_MAX_COMMITS;

  if (typeof gitLogText !== 'string' || gitLogText.trim().length === 0) {
    return {
      available: false,
      totalCommitsScanned: 0,
      firstCommitAt: null,
      lastCommitAt: null,
      activeDays: 0,
      hotspots: [],
      recentCommits: [],
      commitFiles: [],
    };
  }

  const lines = gitLogText.split(/\r?\n/);
  const commits = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) {
      continue;
    }
    if (line.startsWith('COMMIT\t')) {
      if (current) {
        commits.push(current);
        if (commits.length >= maxCommits) {
          current = null;
          break;
        }
      }
      const parts = line.split('\t');
      const hash = (parts[1] || '').trim();
      const date = (parts[2] || '').trim() || null;
      const rawMsg = parts.slice(3).join('\t').trim();
      const safeMsg = applyBuiltInRedaction(rawMsg).text;
      current = {
        hash: hash.slice(0, 12),
        fullHash: hash,
        date,
        message: safeMsg.slice(0, 200),
        files: [],
      };
      continue;
    }

    if (!current) {
      continue;
    }

    const numMatch = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (numMatch) {
      const additions = numMatch[1] === '-' ? 0 : Number.parseInt(numMatch[1], 10) || 0;
      const deletions = numMatch[2] === '-' ? 0 : Number.parseInt(numMatch[2], 10) || 0;
      const filePath = normalizeRelPosix(numMatch[3].trim());
      if (filePath) {
        current.files.push({ path: filePath, additions, deletions });
      }
    }
  }

  if (current && commits.length < maxCommits) {
    commits.push(current);
  }

  if (commits.length === 0) {
    return {
      available: false,
      totalCommitsScanned: 0,
      firstCommitAt: null,
      lastCommitAt: null,
      activeDays: 0,
      hotspots: [],
      recentCommits: [],
      commitFiles: [],
    };
  }

  const hotspotMap = new Map();
  const daySet = new Set();
  const timestamps = [];

  for (const commit of commits) {
    if (commit.date) {
      daySet.add(commit.date.slice(0, 10));
      timestamps.push(commit.date);
    }
    const uniqueFiles = new Set();
    for (const f of commit.files) {
      uniqueFiles.add(f.path);
      if (!hotspotMap.has(f.path)) {
        hotspotMap.set(f.path, { path: f.path, touches: 0, additions: 0, deletions: 0 });
      }
      const entry = hotspotMap.get(f.path);
      entry.touches += 1;
      entry.additions += f.additions;
      entry.deletions += f.deletions;
    }
    commit.uniqueFiles = Array.from(uniqueFiles);
  }

  timestamps.sort();
  const hotspots = Array.from(hotspotMap.values())
    .sort((a, b) => {
      if (b.touches !== a.touches) return b.touches - a.touches;
      const churnA = a.additions + a.deletions;
      const churnB = b.additions + b.deletions;
      if (churnB !== churnA) return churnB - churnA;
      return a.path.localeCompare(b.path);
    })
    .slice(0, 20);

  const recentCommits = commits.slice(0, 25).map((c) => ({
    hash: c.hash,
    date: c.date,
    message: c.message,
    filesChanged: c.uniqueFiles.length,
  }));

  const commitFiles = commits.slice(0, 60).map((c) => ({
    hash: c.hash,
    date: c.date,
    message: c.message,
    files: c.uniqueFiles.slice(0, 25),
  }));

  return {
    available: true,
    totalCommitsScanned: commits.length,
    firstCommitAt: timestamps.length > 0 ? timestamps[0] : null,
    lastCommitAt: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
    activeDays: daySet.size,
    hotspots,
    recentCommits,
    commitFiles,
  };
}

function summarizeWorkspaceDiagnostics(currentDiagnostics, workspaceRoot) {
  if (!Array.isArray(currentDiagnostics) || currentDiagnostics.length === 0) {
    return {
      totalErrors: 0,
      totalWarnings: 0,
      bySource: [],
      topProblemFiles: [],
      items: [],
    };
  }

  let totalErrors = 0;
  let totalWarnings = 0;
  const sourceMap = new Map();
  const fileMap = new Map();
  const normalizedItems = [];

  for (const raw of currentDiagnostics) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const relPath = normalizeRelativePath(raw.file || raw.path || 'unknown', workspaceRoot);
    const sevRaw = typeof raw.severity === 'string' ? raw.severity.toLowerCase() : raw.severity;
    const isErr = sevRaw === 0 || sevRaw === 'error';
    const isWarn = sevRaw === 1 || sevRaw === 'warning';
    if (!isErr && !isWarn) {
      continue;
    }
    if (isErr) totalErrors += 1;
    if (isWarn) totalWarnings += 1;

    const source =
      typeof raw.source === 'string' && raw.source.trim()
        ? raw.source.trim().toLowerCase()
        : 'unknown';
    const code = normalizeDiagnosticCode(raw.code);
    const message =
      typeof raw.message === 'string' ? applyBuiltInRedaction(raw.message).text.slice(0, 220) : '';

    if (!sourceMap.has(source)) {
      sourceMap.set(source, { source, errors: 0, warnings: 0 });
    }
    const srcStat = sourceMap.get(source);
    if (isErr) srcStat.errors += 1;
    if (isWarn) srcStat.warnings += 1;

    if (!fileMap.has(relPath)) {
      fileMap.set(relPath, { path: relPath, errors: 0, warnings: 0 });
    }
    const fileStat = fileMap.get(relPath);
    if (isErr) fileStat.errors += 1;
    if (isWarn) fileStat.warnings += 1;

    normalizedItems.push({
      file: relPath,
      severity: isErr ? 'error' : 'warning',
      source,
      code,
      message,
    });
  }

  const bySource = Array.from(sourceMap.values()).sort((a, b) => {
    if (b.errors !== a.errors) return b.errors - a.errors;
    if (b.warnings !== a.warnings) return b.warnings - a.warnings;
    return a.source.localeCompare(b.source);
  });

  const topProblemFiles = Array.from(fileMap.values())
    .sort((a, b) => {
      if (b.errors !== a.errors) return b.errors - a.errors;
      if (b.warnings !== a.warnings) return b.warnings - a.warnings;
      return a.path.localeCompare(b.path);
    })
    .slice(0, 12);

  return {
    totalErrors,
    totalWarnings,
    bySource,
    topProblemFiles,
    items: normalizedItems.slice(0, 200),
  };
}

function detectTechAndManifests(scannedFiles, workspaceRoot) {
  const techSet = new Set();
  const manifests = [];
  const entrypointSet = new Set();
  let projectType = 'general';
  let projectName = path.basename(path.resolve(workspaceRoot)) || 'workspace';

  const fileSet = new Set(scannedFiles.map((f) => f.path));

  for (const file of scannedFiles) {
    const base = path.basename(file.path).toLowerCase();
    if (file.language === 'JavaScript' || file.language === 'React JSX') {
      techSet.add('JavaScript');
    }
    if (file.language === 'TypeScript' || file.language === 'TypeScript React') {
      techSet.add('TypeScript');
    }
    if (file.language === 'Python') {
      techSet.add('Python');
    }
    if (file.language === 'Go') techSet.add('Go');
    if (file.language === 'Rust') techSet.add('Rust');

    if (base === 'package.json' && typeof file.text === 'string') {
      try {
        const pkg = JSON.parse(file.text);
        const dirPrefix = path.posix.dirname(file.path);
        const isRoot = file.path === 'package.json';
        if (isRoot && typeof pkg.name === 'string' && pkg.name.trim()) {
          projectName = pkg.name.trim();
        }
        const deps = Object.keys(pkg.dependencies || {});
        const devDeps = Object.keys(pkg.devDependencies || {});
        const scripts = Object.keys(pkg.scripts || {});
        const allDeps = new Set([...deps, ...devDeps].map((d) => d.toLowerCase()));

        techSet.add('Node.js');
        if (pkg.type === 'module') {
          techSet.add('ESM');
        } else {
          techSet.add('CommonJS');
        }
        if ((pkg.engines && pkg.engines.vscode) || (pkg.contributes && pkg.activationEvents)) {
          techSet.add('VS Code API');
          if (isRoot) projectType = 'vscode-extension';
        } else if (isRoot && projectType === 'general') {
          projectType = 'node-package';
        }

        if (allDeps.has('react') || allDeps.has('next') || allDeps.has('vue')) {
          techSet.add(allDeps.has('next') ? 'Next.js' : allDeps.has('react') ? 'React' : 'Vue');
          if (isRoot && projectType === 'node-package') projectType = 'web-app';
        }
        if (allDeps.has('typescript')) techSet.add('TypeScript');
        if (allDeps.has('express') || allDeps.has('fastify')) techSet.add('HTTP Server');
        if (allDeps.has('tailwindcss')) techSet.add('Tailwind CSS');
        if (allDeps.has('vite') || allDeps.has('webpack')) techSet.add('Bundler');
        if (typeof pkg.scripts?.test === 'string' && pkg.scripts.test.includes('node --test')) {
          techSet.add('node:test');
        }

        if (typeof pkg.main === 'string' && pkg.main.trim()) {
          const cleanMain = normalizeRelPosix(
            dirPrefix === '.' ? pkg.main.trim() : `${dirPrefix}/${pkg.main.trim()}`
          );
          if (fileSet.has(cleanMain)) {
            entrypointSet.add(cleanMain);
          } else {
            entrypointSet.add(cleanMain);
          }
        }

        manifests.push({
          path: file.path,
          kind: 'npm',
          name: typeof pkg.name === 'string' ? pkg.name : path.basename(dirPrefix),
          version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
          scriptsCount: scripts.length,
          depsCount: deps.length + devDeps.length,
          scripts: scripts.slice(0, 12),
        });
      } catch {
        // Ignore malformed package.json safely
      }
    } else if (base === 'pyproject.toml' || base === 'requirements.txt') {
      techSet.add('Python');
      if (file.path === base && projectType === 'general') {
        projectType = 'python-app';
      }
      const lowerText = (file.text || '').toLowerCase();
      if (lowerText.includes('fastapi')) techSet.add('FastAPI');
      if (lowerText.includes('django')) techSet.add('Django');
      if (lowerText.includes('flask')) techSet.add('Flask');
      if (lowerText.includes('pytest')) techSet.add('pytest');
      manifests.push({
        path: file.path,
        kind: 'python',
        name: projectName,
        version: null,
        scriptsCount: 0,
        depsCount: 0,
        scripts: [],
      });
    } else if (base === 'tsconfig.json') {
      techSet.add('TypeScript');
    } else if (base === 'dockerfile') {
      techSet.add('Docker');
    }

    if (
      /^(?:index|main|app|server|extension|cli)\.(?:js|cjs|mjs|ts|tsx|jsx|py)$/i.test(base) &&
      file.path.split('/').length <= 2
    ) {
      entrypointSet.add(file.path);
    }
  }

  return {
    projectName,
    projectType,
    techStack: Array.from(techSet).sort((a, b) => a.localeCompare(b)),
    manifests: manifests.slice(0, 10),
    entrypoints: Array.from(entrypointSet).sort((a, b) => a.localeCompare(b)).slice(0, 10),
  };
}

/**
 * Scans an existing or completed project read-only to produce a complete Project X-Ray
 * (works seamlessly with 0 telemetry entries and on non-git workspaces).
 */
async function scanCompletedProject({
  workspaceRoot,
  gitLogText = '',
  currentDiagnostics = [],
  entries = [],
  pluginReport = null,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  ignoreDirs = DEFAULT_IGNORE_DIRS,
  clock = createClock(),
} = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new Error('scanCompletedProject requires a workspaceRoot path');
  }

  const realRoot = await fs.realpath(path.resolve(workspaceRoot));
  const scannedFiles = [];
  let totalBytes = 0;
  let truncated = false;

  async function walkDir(currentAbs, relPrefix) {
    if (scannedFiles.length >= maxFiles) {
      truncated = true;
      return;
    }

    let dirEntries;
    try {
      dirEntries = await fs.readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirEntries) {
      if (scannedFiles.length >= maxFiles) {
        truncated = true;
        break;
      }

      if (dirent.isSymbolicLink()) {
        continue;
      }

      const name = dirent.name;
      const absPath = path.join(currentAbs, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;

      if (dirent.isDirectory()) {
        if (ignoreDirs.has(name)) {
          continue;
        }
        let realSub;
        try {
          realSub = await fs.realpath(absPath);
        } catch {
          continue;
        }
        if (!isInsideRealRoot(realRoot, realSub)) {
          continue;
        }
        await walkDir(realSub, relPath);
        continue;
      }

      if (!dirent.isFile()) {
        continue;
      }

      let realFile;
      let stat;
      try {
        realFile = await fs.realpath(absPath);
        if (!isInsideRealRoot(realRoot, realFile)) {
          continue;
        }
        stat = await fs.stat(realFile);
      } catch {
        continue;
      }

      const { ext, language } = detectLanguageForFile(relPath);
      totalBytes += stat.size;

      let text = null;
      const lowerRel = normalizeRelPosix(relPath);
      const shouldRead =
        !SENSITIVE_FILE_RE.test(lowerRel) &&
        !BINARY_EXTENSIONS.has(ext) &&
        (CODE_READABLE_EXTENSIONS.has(ext) || ext === 'dockerfile') &&
        stat.size <= maxFileBytes;

      if (shouldRead) {
        try {
          text = await fs.readFile(realFile, 'utf8');
        } catch {
          text = null;
        }
      }

      scannedFiles.push({
        path: lowerRel,
        ext,
        language,
        bytes: stat.size,
        text,
      });
    }
  }

  await walkDir(realRoot, '');

  const languageMap = new Map();
  for (const f of scannedFiles) {
    const key = `${f.language}::${f.ext}`;
    if (!languageMap.has(key)) {
      languageMap.set(key, { ext: f.ext, language: f.language, fileCount: 0, bytes: 0 });
    }
    const item = languageMap.get(key);
    item.fileCount += 1;
    item.bytes += f.bytes;
  }

  const languages = Array.from(languageMap.values()).sort((a, b) => {
    if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount;
    if (b.bytes !== a.bytes) return b.bytes - a.bytes;
    return a.language.localeCompare(b.language);
  });

  const largestFiles = [...scannedFiles]
    .sort((a, b) => {
      if (b.bytes !== a.bytes) return b.bytes - a.bytes;
      return a.path.localeCompare(b.path);
    })
    .slice(0, 12)
    .map((f) => ({
      path: f.path,
      bytes: f.bytes,
      language: f.language,
    }));

  const meta = detectTechAndManifests(scannedFiles, workspaceRoot);
  const gitHistory = parseGitHistoryStats(gitLogText);
  const diagnosticsSummary = summarizeWorkspaceDiagnostics(currentDiagnostics, workspaceRoot);

  const pluginSummary = pluginReport && pluginReport.summary
    ? {
        totalPlugins: pluginReport.summary.totalPlugins || 0,
        activeInWorkspaceCount: pluginReport.summary.activeInWorkspaceCount || 0,
        diagnosticHelpersCount: pluginReport.summary.diagnosticHelpersCount || 0,
        topErrorFixingPlugin: pluginReport.summary.topErrorFixingPlugin || null,
      }
    : {
        totalPlugins: 0,
        activeInWorkspaceCount: 0,
        diagnosticHelpersCount: 0,
        topErrorFixingPlugin: null,
      };

  return {
    generatedAt: clock.nowIso(),
    projectName: meta.projectName,
    projectType: meta.projectType,
    techStack: meta.techStack,
    totalFiles: scannedFiles.length,
    totalBytes,
    truncated,
    languages,
    entrypoints: meta.entrypoints,
    manifests: meta.manifests,
    largestFiles,
    gitHistory,
    diagnosticsSummary,
    pluginIntelligenceSummary: pluginSummary,
    sessionCount: Array.isArray(entries) ? entries.length : 0,
    scannedFiles,
  };
}

/**
 * Formats a Project X-Ray object as Markdown (`00-Project-XRay.md`).
 */
function formatProjectXRayMarkdown(xray) {
  if (!xray || typeof xray !== 'object') {
    return '# Project X-Ray\n\nNo project scan data available.\n';
  }

  const lines = [
    `# Project X-Ray: ${xray.projectName || 'Workspace'}`,
    '',
    `- **Generated:** ${xray.generatedAt || 'unknown'}`,
    `- **Project Type:** ${xray.projectType || 'general'}`,
    `- **Files Scanned:** ${xray.totalFiles || 0}${xray.truncated ? ' (capped at scan limit)' : ''}`,
    `- **Tech Stack:** ${Array.isArray(xray.techStack) && xray.techStack.length > 0 ? xray.techStack.join(', ') : 'None detected'}`,
    `- **Logged VibeLog Sessions:** ${xray.sessionCount ?? 0}`,
    '',
    '## Entrypoints & Manifests',
    '',
  ];

  if (Array.isArray(xray.entrypoints) && xray.entrypoints.length > 0) {
    lines.push('**Entrypoints:**');
    for (const ep of xray.entrypoints) {
      lines.push(`- \`${ep}\``);
    }
    lines.push('');
  } else {
    lines.push('- No primary entrypoints auto-detected.', '');
  }

  if (Array.isArray(xray.manifests) && xray.manifests.length > 0) {
    lines.push('**Manifests:**');
    for (const m of xray.manifests) {
      lines.push(
        `- \`${m.path}\` (${m.kind}): ${m.name || 'unnamed'} v${m.version || 'n/a'} — ${m.depsCount} deps, ${m.scriptsCount} scripts`
      );
    }
    lines.push('');
  }

  lines.push('## Language Breakdown', '');
  if (Array.isArray(xray.languages) && xray.languages.length > 0) {
    lines.push('| Language | Extension | Files | Bytes |', '| --- | --- | ---: | ---: |');
    for (const lang of xray.languages.slice(0, 12)) {
      lines.push(`| ${lang.language} | \`${lang.ext}\` | ${lang.fileCount} | ${lang.bytes} |`);
    }
    lines.push('');
  } else {
    lines.push('No source files found.', '');
  }

  lines.push('## Git Commit History & Hotspots', '');
  if (xray.gitHistory && xray.gitHistory.available) {
    lines.push(
      `Scanned **${xray.gitHistory.totalCommitsScanned}** commit(s) across **${xray.gitHistory.activeDays}** active day(s).`,
      ''
    );
    if (Array.isArray(xray.gitHistory.hotspots) && xray.gitHistory.hotspots.length > 0) {
      lines.push('| Hotspot File | Touches | +Lines | -Lines |', '| --- | ---: | ---: | ---: |');
      for (const h of xray.gitHistory.hotspots.slice(0, 10)) {
        lines.push(`| \`${h.path}\` | ${h.touches} | ${h.additions} | ${h.deletions} |`);
      }
      lines.push('');
    }
  } else {
    lines.push('Git history unavailable (non-git workspace or empty repository).', '');
  }

  lines.push('## Current Workspace Diagnostics & Plugin Helpers', '');
  const diag = xray.diagnosticsSummary || { totalErrors: 0, totalWarnings: 0, topProblemFiles: [] };
  lines.push(`- **Current Errors:** ${diag.totalErrors || 0}`);
  lines.push(`- **Current Warnings:** ${diag.totalWarnings || 0}`);
  if (Array.isArray(diag.topProblemFiles) && diag.topProblemFiles.length > 0) {
    lines.push('- **Top Diagnostic Files:**');
    for (const pf of diag.topProblemFiles.slice(0, 6)) {
      lines.push(`  - \`${pf.path}\`: ${pf.errors} error(s), ${pf.warnings} warning(s)`);
    }
  }
  const plug = xray.pluginIntelligenceSummary || {};
  lines.push(
    `- **Third-Party Plugins:** ${plug.totalPlugins || 0} installed (${plug.activeInWorkspaceCount || 0} active, ${plug.diagnosticHelpersCount || 0} diagnostic helpers)`
  );
  if (plug.topErrorFixingPlugin) {
    lines.push(`- **Top Error-Fixing Plugin:** ${plug.topErrorFixingPlugin}`);
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}

module.exports = {
  DEFAULT_IGNORE_DIRS,
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_FILES,
  formatProjectXRayMarkdown,
  parseGitHistoryStats,
  scanCompletedProject,
  summarizeWorkspaceDiagnostics,
};
