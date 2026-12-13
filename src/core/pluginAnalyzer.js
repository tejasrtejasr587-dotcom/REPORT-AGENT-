'use strict';

const path = require('node:path');

const TRANSPARENCY_NOTE =
  'VibeLog inspects official extension packageJSON manifests, session activation diffs, and editor diagnostic.source labels only — never private extension memory, source internals, or user credentials.';

const DIAGNOSTIC_SOURCE_ALIASES = Object.freeze({
  ts: ['typescript', 'typescript-language-features', 'vscode-typescript-next'],
  typescript: ['typescript', 'typescript-language-features', 'vscode-typescript-next'],
  eslint: ['eslint', 'vscode-eslint'],
  prettier: ['prettier', 'prettier-vscode'],
  biome: ['biome', 'biomejs'],
  pylint: ['pylint', 'ms-python.pylint', 'python'],
  pylance: ['pylance', 'vscode-pylance'],
  pyright: ['pyright', 'vscode-pyright', 'pylance'],
  ruff: ['ruff', 'charliermarsh.ruff'],
  flake8: ['flake8', 'ms-python.flake8'],
  mypy: ['mypy', 'mypy-type-checker'],
  'rust-analyzer': ['rust-analyzer'],
  rustc: ['rust-analyzer'],
  go: ['golang.go', 'gopls'],
  gopls: ['golang.go', 'gopls'],
  dart: ['dart-code', 'dart'],
  flutter: ['flutter', 'dart-code'],
  cspell: ['code-spell-checker', 'cspell'],
  stylelint: ['stylelint', 'vscode-stylelint'],
  sonarlint: ['sonarlint'],
  json: ['json-language-features', 'json'],
  yaml: ['redhat.vscode-yaml', 'yaml'],
  markdownlint: ['markdownlint', 'vscode-markdownlint'],
});

function toStringArray(arr, limit = 64) {
  if (!Array.isArray(arr)) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

function toNonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function normalizeContributesSummary(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    commandsCount: toNonNegInt(c.commandsCount),
    commandTitles: toStringArray(c.commandTitles, 8),
    languagesCount: toNonNegInt(c.languagesCount),
    languageIds: toStringArray(c.languageIds, 16),
    grammarsCount: toNonNegInt(c.grammarsCount),
    debuggersCount: toNonNegInt(c.debuggersCount),
    viewsCount: toNonNegInt(c.viewsCount),
    viewsContainersCount: toNonNegInt(c.viewsContainersCount),
    snippetsCount: toNonNegInt(c.snippetsCount),
    themesCount: toNonNegInt(c.themesCount),
    problemMatchersCount: toNonNegInt(c.problemMatchersCount),
    chatParticipantsCount: toNonNegInt(c.chatParticipantsCount),
    mcpServerDefinitionProvidersCount: toNonNegInt(c.mcpServerDefinitionProvidersCount),
    configurationPropsCount: toNonNegInt(c.configurationPropsCount),
  };
}

/**
 * Infers a clear plain-English plugin role from safe manifest metadata.
 *
 * @param {Record<string, any>} meta
 * @returns {'AI Assistant' | 'Linter / Quality' | 'Formatter' | 'Git & VCS' | 'Debugger / Test' | 'Theme / UI' | 'Language & IntelliSense' | 'Utility'}
 */
function inferPluginRole(meta = {}) {
  const categories = toStringArray(meta.categories).map((c) => c.toLowerCase());
  const c = normalizeContributesSummary(meta.contributesSummary);
  const text = [
    meta.id || '',
    meta.displayName || '',
    meta.description || '',
    ...(meta.activationEvents || []),
    ...c.commandTitles,
  ]
    .join(' ')
    .toLowerCase();

  if (
    c.chatParticipantsCount > 0 ||
    c.mcpServerDefinitionProvidersCount > 0 ||
    categories.some((cat) => cat.includes('ai') || cat.includes('machine learning')) ||
    /\b(copilot|ai assistant|llm|chatgpt|claude|gemini|tabnine|codeium|cody|antigravity|agentic)\b/.test(
      text
    )
  ) {
    return 'AI Assistant';
  }

  if (
    categories.some((cat) => cat.includes('formatter')) ||
    /\b(prettier|beautify|formatter|autopep8|black|clang-format|editorconfig)\b/.test(text)
  ) {
    return 'Formatter';
  }

  if (
    categories.some((cat) => cat.includes('linter')) ||
    c.problemMatchersCount > 0 ||
    /\b(eslint|tslint|pylint|flake8|ruff|mypy|stylelint|biome|sonar|linter|spell\s*check|cspell|error\s*lens|diagnostics)\b/.test(
      text
    )
  ) {
    return 'Linter / Quality';
  }

  if (
    categories.some((cat) => cat.includes('scm')) ||
    /\b(gitlens|git\s*graph|git\s*history|github|gitlab|pull\s*request|version\s*control|\bgit\b)\b/.test(
      text
    )
  ) {
    return 'Git & VCS';
  }

  if (
    c.debuggersCount > 0 ||
    categories.some((cat) => cat.includes('debugger') || cat.includes('testing')) ||
    /\b(jest|vitest|mocha|pytest|playwright|cypress|debugger|test\s*explorer|coverage)\b/.test(text)
  ) {
    return 'Debugger / Test';
  }

  if (
    c.themesCount > 0 ||
    categories.some((cat) => cat.includes('theme')) ||
    /\b(color\s*theme|icon\s*theme|material\s*icon|dracula|catppuccin|one\s*dark)\b/.test(text)
  ) {
    return 'Theme / UI';
  }

  if (
    c.languagesCount > 0 ||
    c.grammarsCount > 0 ||
    c.snippetsCount > 0 ||
    categories.some(
      (cat) => cat.includes('programming languages') || cat.includes('snippets') || cat.includes('language packs')
    ) ||
    /\b(intellisense|language\s*server|lsp|typescript|python|rust-analyzer|gopls|dart|snippets)\b/.test(
      text
    )
  ) {
    return 'Language & IntelliSense';
  }

  return 'Utility';
}

function describeActivationTriggers(activationEvents, languageIds) {
  const events = toStringArray(activationEvents, 32);
  if (events.length === 0) {
    return 'Activates automatically on demand based on contributed IDE hooks.';
  }

  const triggers = [];
  const onLanguages = [];
  let startup = false;
  let onCommands = 0;
  let onViews = 0;
  let onWorkspace = 0;

  for (const ev of events) {
    if (ev === '*' || ev === 'onStartupFinished') {
      startup = true;
    } else if (ev.startsWith('onLanguage:')) {
      const lang = ev.slice('onLanguage:'.length).trim();
      if (lang) onLanguages.push(lang);
    } else if (ev.startsWith('onCommand:')) {
      onCommands += 1;
    } else if (ev.startsWith('onView:')) {
      onViews += 1;
    } else if (ev.startsWith('workspaceContains:')) {
      onWorkspace += 1;
    }
  }

  if (startup) {
    triggers.push('starts automatically after editor startup');
  }
  const langs = onLanguages.length > 0 ? onLanguages : languageIds;
  if (langs.length > 0) {
    const sample = langs.slice(0, 4).join(', ');
    triggers.push(`wakes up when editing ${sample}${langs.length > 4 ? ' (and more)' : ''} files`);
  }
  if (onWorkspace > 0) {
    triggers.push('activates when matching project config files exist in your workspace');
  }
  if (onCommands > 0) {
    triggers.push(`runs on demand across ${onCommands} registered command(s)`);
  }
  if (onViews > 0) {
    triggers.push(`opens when expanding ${onViews} sidebar/panel view(s)`);
  }

  if (triggers.length === 0) {
    triggers.push(`loads via ${events.slice(0, 3).join(', ')}`);
  }

  const joined = triggers.join('; ');
  return `Activates when it ${joined}.`;
}

function describeContributions(c) {
  const parts = [];
  if (c.commandsCount > 0) parts.push(`${c.commandsCount} command(s)`);
  if (c.languagesCount > 0) parts.push(`${c.languagesCount} language definition(s)`);
  if (c.viewsCount > 0 || c.viewsContainersCount > 0) {
    parts.push(`${Math.max(c.viewsCount, c.viewsContainersCount)} UI view(s)`);
  }
  if (c.problemMatchersCount > 0) parts.push(`${c.problemMatchersCount} problem matcher(s)`);
  if (c.debuggersCount > 0) parts.push(`${c.debuggersCount} debugger adapter(s)`);
  if (c.snippetsCount > 0) parts.push(`${c.snippetsCount} snippet pack(s)`);
  if (c.themesCount > 0) parts.push(`${c.themesCount} visual theme(s)`);
  if (c.chatParticipantsCount > 0) parts.push(`${c.chatParticipantsCount} AI chat participant(s)`);
  if (c.mcpServerDefinitionProvidersCount > 0) {
    parts.push(`${c.mcpServerDefinitionProvidersCount} MCP provider(s)`);
  }
  if (c.configurationPropsCount > 0) parts.push(`${c.configurationPropsCount} setting(s)`);

  if (parts.length === 0) {
    return 'Contributes background editor enhancements with minimal UI surface.';
  }
  return `Contributes ${parts.join(', ')}.`;
}

function describeHowItHelps(role, c) {
  switch (role) {
    case 'AI Assistant':
      return 'Speeds up code drafting, explanations, and multi-step refactors directly inside your editor.';
    case 'Linter / Quality':
      return 'Surfaces syntax, type, or style defects in real time via Problems diagnostics before bugs reach commits.';
    case 'Formatter':
      return 'Eliminates manual spacing and formatting churn by normalizing code layout automatically on save.';
    case 'Git & VCS':
      return 'Clarifies commit history, line blame, and branch diffs so you spend less time context-switching.';
    case 'Debugger / Test':
      return 'Shortens edit-test-debug loops with inline test runs, breakpoints, or problem matcher parsing.';
    case 'Theme / UI':
      return 'Improves visual hierarchy and readability across editor tabs, syntax tokens, and icons.';
    case 'Language & IntelliSense':
      return c.languagesCount > 0 || c.languageIds.length > 0
        ? `Provides completions, go-to-definition, and syntax checking for ${c.languageIds.slice(0, 4).join(', ') || 'supported languages'}.`
        : 'Provides smarter symbol completions, navigation, and syntax awareness while typing.';
    default:
      return 'Automates repetitive workspace tasks and adds targeted editor commands.';
  }
}

/**
 * Produces a plain-English profile from non-sensitive `packageJSON` manifest metadata.
 *
 * @param {Record<string, any>} extMeta
 */
function analyzeInstalledPlugin(extMeta = {}) {
  const m = extMeta && typeof extMeta === 'object' ? extMeta : {};
  const id = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : 'unknown.extension';
  const publisher =
    typeof m.publisher === 'string' && m.publisher.trim()
      ? m.publisher.trim()
      : id.includes('.')
        ? id.split('.')[0]
        : 'unknown';
  const displayName =
    typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id;
  const version = typeof m.version === 'string' && m.version.trim() ? m.version.trim() : '0.0.0';
  const description = typeof m.description === 'string' ? m.description.trim() : '';
  const categories = toStringArray(m.categories, 12);
  const activationEvents = toStringArray(m.activationEvents, 32);
  const extensionDependencies = toStringArray(m.extensionDependencies, 24);
  const contributesSummary = normalizeContributesSummary(m.contributesSummary);

  const role = inferPluginRole({
    id,
    displayName,
    description,
    categories,
    activationEvents,
    contributesSummary,
  });

  const howItWorks = `${describeActivationTriggers(activationEvents, contributesSummary.languageIds)} ${describeContributions(contributesSummary)}`;
  const howItHelps = describeHowItHelps(role, contributesSummary);

  return {
    id,
    displayName,
    version,
    publisher,
    description,
    categories,
    isActive: Boolean(m.isActive),
    activationEvents,
    extensionDependencies,
    contributesSummary,
    role,
    howItWorks,
    howItHelps,
  };
}

function normalizeDiagnosticSourceName(source) {
  if (typeof source !== 'string') {
    return null;
  }
  const clean = source.trim().toLowerCase();
  return clean.length > 0 ? clean : null;
}

function parseSourceCounts(rawSources) {
  const counts = new Map();
  if (!rawSources) {
    return counts;
  }
  if (Array.isArray(rawSources)) {
    for (const item of rawSources) {
      if (typeof item === 'string') {
        const src = normalizeDiagnosticSourceName(item);
        if (src) counts.set(src, (counts.get(src) || 0) + 1);
      } else if (item && typeof item === 'object' && typeof item.source === 'string') {
        const src = normalizeDiagnosticSourceName(item.source);
        const cnt = typeof item.count === 'number' && Number.isFinite(item.count) ? Math.max(0, Math.floor(item.count)) : 1;
        if (src && cnt > 0) counts.set(src, (counts.get(src) || 0) + cnt);
      }
    }
    return counts;
  }
  if (typeof rawSources === 'object') {
    for (const [rawKey, rawVal] of Object.entries(rawSources)) {
      const src = normalizeDiagnosticSourceName(rawKey);
      const cnt = typeof rawVal === 'number' && Number.isFinite(rawVal) ? Math.max(0, Math.floor(rawVal)) : 0;
      if (src && cnt > 0) {
        counts.set(src, (counts.get(src) || 0) + cnt);
      }
    }
  }
  return counts;
}

function doesSourceMatchPlugin(sourceName, plugin) {
  const src = normalizeDiagnosticSourceName(sourceName);
  if (!src) return false;

  const idLower = plugin.id.toLowerCase();
  const shortName = idLower.includes('.') ? idLower.split('.').slice(1).join('.') : idLower;
  const displayLower = plugin.displayName.toLowerCase();
  const langSet = new Set(plugin.contributesSummary.languageIds.map((l) => l.toLowerCase()));

  if (idLower === src || shortName === src || idLower.includes(src) || displayLower.includes(src)) {
    return true;
  }
  if (langSet.has(src)) {
    return true;
  }

  const aliases = DIAGNOSTIC_SOURCE_ALIASES[src];
  if (aliases) {
    for (const alias of aliases) {
      if (idLower.includes(alias) || shortName.includes(alias) || displayLower.includes(alias)) {
        return true;
      }
    }
  }
  return false;
}

function collectEntryExtensions(entry) {
  const exts = [];
  const files = [];
  if (typeof entry.active_file === 'string' && entry.active_file.trim()) {
    files.push(entry.active_file.trim());
  }
  if (Array.isArray(entry.git?.files_touched)) {
    for (const f of entry.git.files_touched) {
      if (typeof f === 'string' && f.trim()) {
        files.push(f.trim());
      }
    }
  }
  const seen = new Set();
  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext && !seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  return exts;
}

function sanitizeOnlineMeta(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const stripUrls = (text) =>
    String(text ?? '')
      .replace(/https?:\/\/\S+/gi, '')
      .trim();

  return {
    summary: stripUrls(raw.description || raw.summary || '').slice(0, 260),
    downloadCount:
      typeof raw.downloadCount === 'number' && Number.isFinite(raw.downloadCount)
        ? raw.downloadCount
        : null,
    averageRating:
      typeof raw.averageRating === 'number' && Number.isFinite(raw.averageRating)
        ? raw.averageRating
        : null,
    verified: Boolean(raw.verified),
    license: typeof raw.license === 'string' ? raw.license.trim() : null,
    cachedAt: typeof raw.cachedAt === 'string' ? raw.cachedAt : null,
  };
}

function formatImpactVerdict(plugin, stats) {
  if (stats.errorsCaughtOrFixed > 0 && stats.sessionsActiveCount > 0) {
    const scorePart =
      stats.avgScoreWhenActive !== null
        ? ` (avg session score ${stats.avgScoreWhenActive.toFixed(1)})`
        : '';
    return `Helped catch or clear ${stats.errorsCaughtOrFixed} error(s) across ${stats.sessionsActiveCount} active session(s)${scorePart}.`;
  }
  if (stats.errorsFlagged > 0) {
    return `Flagged ${stats.errorsFlagged} diagnostic issue(s) across recorded sessions so defects surfaced early.`;
  }
  if (stats.sessionsActiveCount > 0) {
    const scorePart =
      stats.avgScoreWhenActive !== null
        ? ` with ${stats.avgScoreWhenActive.toFixed(1)} mean session score`
        : '';
    const filesPart =
      stats.topFileTypes.length > 0 ? ` on ${stats.topFileTypes.join(', ')} files` : '';
    return `Active across ${stats.sessionsActiveCount} session(s)${filesPart}${scorePart}.`;
  }
  if (plugin.isActive) {
    return 'Currently active in this workspace; log sessions to measure error and score correlation.';
  }
  return 'Installed locally; currently idle until its trigger conditions fire.';
}

/**
 * Builds the full Plugin Intelligence report correlating installed extension
 * manifests with VibeLog telemetry entries and optional cached Open VSX metadata.
 *
 * @param {{
 *   installedPlugins?: Array<Record<string, any>>,
 *   entries?: Array<Record<string, any>>,
 *   cachedOnlineMeta?: Record<string, any>,
 * }} [input]
 */
function buildPluginIntelligenceReport({
  installedPlugins = [],
  entries = [],
  cachedOnlineMeta = {},
} = {}) {
  const analyzed = Array.isArray(installedPlugins)
    ? installedPlugins.map((p) => analyzeInstalledPlugin(p))
    : [];
  const safeEntries = Array.isArray(entries) ? entries : [];
  const metaCache =
    cachedOnlineMeta && typeof cachedOnlineMeta === 'object' ? cachedOnlineMeta : {};

  const pluginStatsMap = new Map();
  for (const p of analyzed) {
    pluginStatsMap.set(p.id.toLowerCase(), {
      plugin: p,
      activeSessionIds: new Set(),
      scoreSum: 0,
      scoredCount: 0,
      errorsCaughtOrFixed: 0,
      errorsFlagged: 0,
      extCounts: new Map(),
    });
  }

  for (const entry of safeEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const entryKey = entry.entry_id || `${entry.timestamp || ''}-${Math.random()}`;
    const activatedList = toStringArray([
      ...(Array.isArray(entry.plugins?.activated_in_session)
        ? entry.plugins.activated_in_session
        : []),
      ...(Array.isArray(entry.plugins?.active_at_end) ? entry.plugins.active_at_end : []),
      ...(Array.isArray(entry.plugins?.active_plugins) ? entry.plugins.active_plugins : []),
    ]);
    const activeSet = new Set(activatedList.map((id) => id.toLowerCase()));
    const entryExts = collectEntryExtensions(entry);

    for (const activeId of activeSet) {
      const st = pluginStatsMap.get(activeId);
      if (!st) continue;
      st.activeSessionIds.add(entryKey);
      if (typeof entry.score === 'number' && Number.isFinite(entry.score)) {
        st.scoreSum += entry.score;
        st.scoredCount += 1;
      }
      for (const ext of entryExts) {
        st.extCounts.set(ext, (st.extCounts.get(ext) || 0) + 1);
      }
    }

    const fixedSources = parseSourceCounts(entry.diagnostics?.diagnostic_sources_fixed);
    for (const [src, cnt] of fixedSources.entries()) {
      for (const st of pluginStatsMap.values()) {
        if (doesSourceMatchPlugin(src, st.plugin)) {
          st.errorsCaughtOrFixed += cnt;
        }
      }
    }

    const addedSources = parseSourceCounts(entry.diagnostics?.diagnostic_sources_added);
    for (const [src, cnt] of addedSources.entries()) {
      for (const st of pluginStatsMap.values()) {
        if (doesSourceMatchPlugin(src, st.plugin)) {
          st.errorsFlagged += cnt;
        }
      }
    }
  }

  const plugins = analyzed.map((p) => {
    const st = pluginStatsMap.get(p.id.toLowerCase());
    const sessionsActiveCount = st.activeSessionIds.size;
    const avgScoreWhenActive =
      st.scoredCount > 0 ? Number((st.scoreSum / st.scoredCount).toFixed(2)) : null;
    const topFileTypes = Array.from(st.extCounts.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .slice(0, 3)
      .map(([ext]) => ext);

    const rawOnline = metaCache[p.id] || metaCache[p.id.toLowerCase()] || null;
    const onlineMeta = sanitizeOnlineMeta(rawOnline);

    const stats = {
      sessionsActiveCount,
      errorsCaughtOrFixed: st.errorsCaughtOrFixed,
      errorsFlagged: st.errorsFlagged,
      avgScoreWhenActive,
      topFileTypes,
    };

    return {
      ...p,
      ...stats,
      impactVerdict: formatImpactVerdict(p, stats),
      onlineMeta,
    };
  });

  plugins.sort((a, b) => {
    if (b.errorsCaughtOrFixed !== a.errorsCaughtOrFixed) {
      return b.errorsCaughtOrFixed - a.errorsCaughtOrFixed;
    }
    if (b.sessionsActiveCount !== a.sessionsActiveCount) {
      return b.sessionsActiveCount - a.sessionsActiveCount;
    }
    if (a.isActive !== b.isActive) {
      return a.isActive ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });

  const activeInWorkspaceCount = plugins.filter((p) => p.isActive).length;
  const diagnosticHelpersCount = plugins.filter(
    (p) =>
      p.role === 'Linter / Quality' ||
      p.contributesSummary.problemMatchersCount > 0 ||
      p.errorsCaughtOrFixed > 0 ||
      p.errorsFlagged > 0
  ).length;

  const topFixer = plugins.find((p) => p.errorsCaughtOrFixed > 0) || null;

  return {
    summary: {
      totalPlugins: plugins.length,
      activeInWorkspaceCount,
      diagnosticHelpersCount,
      topErrorFixingPlugin: topFixer
        ? {
            id: topFixer.id,
            displayName: topFixer.displayName,
            errorsCaughtOrFixed: topFixer.errorsCaughtOrFixed,
          }
        : null,
    },
    plugins,
    transparencyNote: TRANSPARENCY_NOTE,
  };
}

module.exports = {
  DIAGNOSTIC_SOURCE_ALIASES,
  TRANSPARENCY_NOTE,
  analyzeInstalledPlugin,
  buildPluginIntelligenceReport,
  doesSourceMatchPlugin,
  inferPluginRole,
  normalizeDiagnosticSourceName,
  parseSourceCounts,
};
