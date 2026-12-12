'use strict';

function toCleanStringArray(val, limit = 32) {
  if (!Array.isArray(val)) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of val) {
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

function summarizeContributes(contributes) {
  const c = contributes && typeof contributes === 'object' ? contributes : {};
  const commands = Array.isArray(c.commands) ? c.commands : [];
  const languages = Array.isArray(c.languages) ? c.languages : [];
  const grammars = Array.isArray(c.grammars) ? c.grammars : [];
  const debuggers = Array.isArray(c.debuggers) ? c.debuggers : [];
  const snippets = Array.isArray(c.snippets) ? c.snippets : [];
  const themes = Array.isArray(c.themes) ? c.themes : [];
  const iconThemes = Array.isArray(c.iconThemes) ? c.iconThemes : [];
  const problemMatchers = Array.isArray(c.problemMatchers) ? c.problemMatchers : [];
  const chatParticipants = Array.isArray(c.chatParticipants) ? c.chatParticipants : [];
  const mcpProviders = Array.isArray(c.mcpServerDefinitionProviders)
    ? c.mcpServerDefinitionProviders
    : [];

  let viewsCount = 0;
  if (c.views && typeof c.views === 'object') {
    for (const viewArr of Object.values(c.views)) {
      if (Array.isArray(viewArr)) {
        viewsCount += viewArr.length;
      }
    }
  }

  let viewsContainersCount = 0;
  if (c.viewsContainers && typeof c.viewsContainers === 'object') {
    for (const containerArr of Object.values(c.viewsContainers)) {
      if (Array.isArray(containerArr)) {
        viewsContainersCount += containerArr.length;
      }
    }
  }

  let configurationPropsCount = 0;
  const cfgList = Array.isArray(c.configuration)
    ? c.configuration
    : c.configuration && typeof c.configuration === 'object'
      ? [c.configuration]
      : [];
  for (const cfgBlock of cfgList) {
    if (cfgBlock && cfgBlock.properties && typeof cfgBlock.properties === 'object') {
      configurationPropsCount += Object.keys(cfgBlock.properties).length;
    }
  }

  return {
    commandsCount: commands.length,
    commandTitles: commands
      .map((cmd) => (cmd && typeof cmd.title === 'string' ? cmd.title.trim() : ''))
      .filter(Boolean)
      .slice(0, 8),
    languagesCount: languages.length,
    languageIds: languages
      .map((lang) => (lang && typeof lang.id === 'string' ? lang.id.trim() : ''))
      .filter(Boolean)
      .slice(0, 16),
    grammarsCount: grammars.length,
    debuggersCount: debuggers.length,
    viewsCount,
    viewsContainersCount,
    snippetsCount: snippets.length,
    themesCount: themes.length + iconThemes.length,
    problemMatchersCount: problemMatchers.length,
    chatParticipantsCount: chatParticipants.length,
    mcpServerDefinitionProvidersCount: mcpProviders.length,
    configurationPropsCount,
  };
}

/**
 * Extracts strictly non-sensitive `packageJSON` metadata from a VS Code extension object.
 * Never touches extension exports, source code, memory, or secrets.
 *
 * @param {Record<string, any>} ext
 */
function extractSafePluginMetadata(ext) {
  if (!ext || typeof ext !== 'object' || typeof ext.id !== 'string') {
    return null;
  }
  const pkg = ext.packageJSON && typeof ext.packageJSON === 'object' ? ext.packageJSON : {};
  const id = ext.id.trim();
  const displayName =
    typeof pkg.displayName === 'string' && pkg.displayName.trim()
      ? pkg.displayName.trim()
      : typeof pkg.name === 'string' && pkg.name.trim()
        ? pkg.name.trim()
        : id;

  return {
    id,
    displayName,
    version: typeof pkg.version === 'string' ? pkg.version.trim() : '0.0.0',
    publisher:
      typeof pkg.publisher === 'string' && pkg.publisher.trim()
        ? pkg.publisher.trim()
        : id.includes('.')
          ? id.split('.')[0]
          : 'unknown',
    description: typeof pkg.description === 'string' ? pkg.description.trim().slice(0, 300) : '',
    categories: toCleanStringArray(pkg.categories, 12),
    isActive: Boolean(ext.isActive),
    activationEvents: toCleanStringArray(pkg.activationEvents, 32),
    extensionDependencies: toCleanStringArray(pkg.extensionDependencies, 24),
    contributesSummary: summarizeContributes(pkg.contributes),
  };
}

function isThirdPartyExtension(ext) {
  if (!ext || typeof ext.id !== 'string') {
    return false;
  }
  if (ext.id.toLowerCase().startsWith('vscode.')) {
    return false;
  }
  if (ext.packageJSON && ext.packageJSON.isBuiltin === true) {
    return false;
  }
  return true;
}

/**
 * Inspects installed third-party extensions from `vscode.extensions.all`.
 * Enforces Workspace Trust (`isTrusted === true`) before scanning.
 *
 * @param {{ vscodeApi?: any, isTrusted?: boolean }} [options]
 */
function inspectInstalledPlugins(options = {}) {
  const vsc = options.vscodeApi || require('vscode');
  const isTrusted =
    options.isTrusted !== undefined ? options.isTrusted === true : vsc.workspace?.isTrusted === true;
  if (!isTrusted) {
    return [];
  }

  const all = Array.isArray(vsc.extensions?.all) ? vsc.extensions.all : [];
  const out = [];
  for (const ext of all) {
    if (!isThirdPartyExtension(ext)) {
      continue;
    }
    const safeMeta = extractSafePluginMetadata(ext);
    if (safeMeta) {
      out.push(safeMeta);
    }
  }
  return out;
}

/**
 * Returns sorted active third-party plugin IDs for lightweight session diffing.
 *
 * @param {{ vscodeApi?: any, isTrusted?: boolean }} [options]
 * @returns {string[]}
 */
function getActiveThirdPartyPluginIds(options = {}) {
  const vsc = options.vscodeApi || require('vscode');
  const isTrusted =
    options.isTrusted !== undefined ? options.isTrusted === true : vsc.workspace?.isTrusted === true;
  if (!isTrusted) {
    return [];
  }

  const all = Array.isArray(vsc.extensions?.all) ? vsc.extensions.all : [];
  const ids = [];
  for (const ext of all) {
    if (ext && ext.isActive === true && isThirdPartyExtension(ext)) {
      ids.push(ext.id.trim());
    }
  }
  return Array.from(new Set(ids)).sort();
}

module.exports = {
  extractSafePluginMetadata,
  getActiveThirdPartyPluginIds,
  inspectInstalledPlugins,
  isThirdPartyExtension,
  summarizeContributes,
};
