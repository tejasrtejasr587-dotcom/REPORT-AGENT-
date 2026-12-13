'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateNotepadPath } = require('./notepadMirror');
const { isValidHttpsEndpoint } = require('./onlineService');
const {
  ALLOWED_DENSITIES,
  ALLOWED_THEMES,
  isValidHexColor,
  normalizeCustomAccentHex,
} = require('./themes');

const ALLOWED_AUTOPILOT_STAGES = new Set([
  'capture',
  'redact',
  'analyze',
  'coach',
  'compound',
  'export',
]);
const ALLOWED_STYLE_TONES = new Set(['concise', 'detailed', 'coaching']);
const ALLOWED_STYLE_DETAILS = new Set(['compact', 'standard', 'comprehensive']);
const ALLOWED_STYLE_FOCUSES = new Set(['balanced', 'errors', 'velocity', 'learning']);

const PROJECT_FOLDER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const RESERVED_FOLDER_NAMES = new Set(['.', '..', '.git', '.vibelog', 'node_modules']);

/**
 * Resolves the user's personal global VibeLog store directory (`~/.vibelog`).
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
function getGlobalStoreDir(homeDir = os.homedir()) {
  const base = typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : os.homedir();
  return path.join(path.resolve(base), '.vibelog');
}

/**
 * Resolves the user's default visible VibeLog reports directory (`~/Desktop/VibeLog-Reports`).
 *
 * @param {string} [homeDir]
 * @returns {string}
 */
function getDefaultVisibleReportsDir(homeDir = os.homedir()) {
  const base = typeof homeDir === 'string' && homeDir.trim() ? homeDir.trim() : os.homedir();
  return path.join(path.resolve(base), 'Desktop', 'VibeLog-Reports');
}

const DEFAULT_CONFIG = Object.freeze({
  capture: Object.freeze({
    mcpEnabled: false,
    autoCaptureEnabled: false,
  }),
  notepad: Object.freeze({
    filePath: '',
  }),
  storage: Object.freeze({
    globalStoreEnabled: true,
  }),
  online: Object.freeze({
    enabled: false,
    allowPluginLookup: false,
    allowAiCoach: false,
    aiEndpoint: '',
  }),
  scoring: Object.freeze({
    worked: 80,
    partly: 50,
    failed: 20,
    retryPenalty: 5,
    errorFixedBonusPerError: 2,
    errorFixedCap: 20,
    errorAddedPenaltyPerError: 3,
    errorAddedCap: 30,
  }),
  detectors: Object.freeze({
    retryJaccardThreshold: 0.7,
    retryWindowMinutes: 30,
    retryPrefixChars: 2000,
    vaguePromptChars: 30,
  }),
  analytics: Object.freeze({
    rollingWindowDays: 7,
    minWindowEntries: 5,
    alertDropThreshold: 10,
    minLessonsEntriesPerSide: 5,
  }),
  redaction: Object.freeze({
    customPatterns: Object.freeze([]),
    workerTimeoutMs: 250,
  }),
  ui: Object.freeze({
    theme: 'light-editorial',
    customAccentHex: '',
    density: 'comfortable',
  }),
  autopilot: Object.freeze({
    enabled: false,
    stages: Object.freeze(['capture', 'redact', 'analyze', 'coach', 'compound']),
  }),
  style: Object.freeze({
    tone: 'concise',
    detail: 'standard',
    focus: 'balanced',
  }),
  rules: Object.freeze({
    autoStartOnEdit: false,
    autoCompoundPrompt: true,
  }),
  ux: Object.freeze({
    autoDetectCommit: false,
    idlePromptMinutes: 20,
    hudEnabled: true,
  }),
  projectFolder: Object.freeze({
    enabled: true,
    folderName: 'vibelog-data',
    generateHtmlDashboard: true,
  }),
  reports: Object.freeze({
    visibleDir: '',
    autoOpenToast: true,
  }),
});

const SECTION_SCHEMAS = {
  scoring: {
    worked: { type: 'number', min: 0, max: 100 },
    partly: { type: 'number', min: 0, max: 100 },
    failed: { type: 'number', min: 0, max: 100 },
    retryPenalty: { type: 'number', min: 0, max: 100 },
    errorFixedBonusPerError: { type: 'number', min: 0, max: 100 },
    errorFixedCap: { type: 'number', min: 0, max: 100 },
    errorAddedPenaltyPerError: { type: 'number', min: 0, max: 100 },
    errorAddedCap: { type: 'number', min: 0, max: 100 },
  },
  detectors: {
    retryJaccardThreshold: { type: 'number', minExclusive: 0, max: 1 },
    retryWindowMinutes: { type: 'number', min: 1, max: 1440 },
    retryPrefixChars: { type: 'integer', min: 50, max: 100000 },
    vaguePromptChars: { type: 'integer', min: 1, max: 1000 },
  },
  analytics: {
    rollingWindowDays: { type: 'integer', min: 1, max: 90 },
    minWindowEntries: { type: 'integer', min: 1, max: 100 },
    alertDropThreshold: { type: 'number', min: 1, max: 100 },
    minLessonsEntriesPerSide: { type: 'integer', min: 1, max: 100 },
  },
  redaction: {
    customPatterns: { type: 'regexArray', maxItems: 50, maxLength: 500 },
    workerTimeoutMs: { type: 'integer', min: 10, max: 5000 },
  },
  ui: {
    theme: { type: 'enum', values: ALLOWED_THEMES },
    customAccentHex: { type: 'hexColorOrEmpty' },
    density: { type: 'enum', values: ALLOWED_DENSITIES },
  },
  autopilot: {
    stages: { type: 'autopilotStages' },
  },
  style: {
    tone: { type: 'enum', values: ALLOWED_STYLE_TONES },
    detail: { type: 'enum', values: ALLOWED_STYLE_DETAILS },
    focus: { type: 'enum', values: ALLOWED_STYLE_FOCUSES },
  },
  rules: {
    autoStartOnEdit: { type: 'boolean' },
    autoCompoundPrompt: { type: 'boolean' },
  },
  ux: {
    autoDetectCommit: { type: 'boolean' },
    idlePromptMinutes: { type: 'number', min: 5, max: 120 },
    hudEnabled: { type: 'boolean' },
  },
  projectFolder: {
    enabled: { type: 'boolean' },
    folderName: { type: 'projectFolderName' },
    generateHtmlDashboard: { type: 'boolean' },
  },
};

const CAPTURE_SCHEMA = {
  mcpEnabled: { type: 'boolean' },
  autoCaptureEnabled: { type: 'boolean' },
};

const NOTEPAD_SCHEMA = {
  filePath: { type: 'notepadTxtPath' },
};

const STORAGE_SCHEMA = {
  globalStoreEnabled: { type: 'boolean' },
};

const ONLINE_SCHEMA = {
  enabled: { type: 'boolean' },
  allowPluginLookup: { type: 'boolean' },
  allowAiCoach: { type: 'boolean' },
  aiEndpoint: { type: 'httpsUrlOrEmpty' },
};

const AUTOPILOT_APP_SCHEMA = {
  enabled: { type: 'boolean' },
};

const REPORTS_SCHEMA = {
  visibleDir: { type: 'absoluteDirOrEmpty' },
  autoOpenToast: { type: 'boolean' },
};

function cloneDefaults() {
  return {
    capture: { ...DEFAULT_CONFIG.capture },
    notepad: { ...DEFAULT_CONFIG.notepad },
    storage: { ...DEFAULT_CONFIG.storage },
    online: { ...DEFAULT_CONFIG.online },
    reports: { ...DEFAULT_CONFIG.reports },
    scoring: { ...DEFAULT_CONFIG.scoring },
    detectors: { ...DEFAULT_CONFIG.detectors },
    analytics: { ...DEFAULT_CONFIG.analytics },
    redaction: {
      customPatterns: [...DEFAULT_CONFIG.redaction.customPatterns],
      workerTimeoutMs: DEFAULT_CONFIG.redaction.workerTimeoutMs,
    },
    ui: { ...DEFAULT_CONFIG.ui },
    autopilot: {
      enabled: DEFAULT_CONFIG.autopilot.enabled,
      stages: [...DEFAULT_CONFIG.autopilot.stages],
    },
    style: { ...DEFAULT_CONFIG.style },
    rules: { ...DEFAULT_CONFIG.rules },
    ux: { ...DEFAULT_CONFIG.ux },
    projectFolder: {
      enabled: DEFAULT_CONFIG.projectFolder.enabled,
      folderName: DEFAULT_CONFIG.projectFolder.folderName,
      generateHtmlDashboard: DEFAULT_CONFIG.projectFolder.generateHtmlDashboard,
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateValue(keyPath, value, rule) {
  if (rule.type === 'boolean') {
    if (typeof value !== 'boolean') {
      return { valid: false, reason: `${keyPath} must be a boolean` };
    }
    return { valid: true, value };
  }

  if (rule.type === 'number' || rule.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { valid: false, reason: `${keyPath} must be a finite number` };
    }
    if (rule.type === 'integer' && !Number.isInteger(value)) {
      return { valid: false, reason: `${keyPath} must be an integer` };
    }
    if (rule.min !== undefined && value < rule.min) {
      return { valid: false, reason: `${keyPath} (${value}) must be >= ${rule.min}` };
    }
    if (rule.minExclusive !== undefined && value <= rule.minExclusive) {
      return { valid: false, reason: `${keyPath} (${value}) must be > ${rule.minExclusive}` };
    }
    if (rule.max !== undefined && value > rule.max) {
      return { valid: false, reason: `${keyPath} (${value}) must be <= ${rule.max}` };
    }
    return { valid: true, value };
  }

  if (rule.type === 'enum') {
    if (typeof value !== 'string' || !rule.values.has(value)) {
      return {
        valid: false,
        reason: `${keyPath} must be one of: ${Array.from(rule.values).join(', ')}`,
      };
    }
    return { valid: true, value };
  }

  if (rule.type === 'regexArray') {
    if (!Array.isArray(value)) {
      return { valid: false, reason: `${keyPath} must be an array of regex strings` };
    }
    if (value.length > rule.maxItems) {
      return { valid: false, reason: `${keyPath} exceeds maximum of ${rule.maxItems} patterns` };
    }
    const validated = [];
    for (let i = 0; i < value.length; i += 1) {
      const pattern = value[i];
      if (typeof pattern !== 'string' || pattern.length === 0) {
        return { valid: false, reason: `${keyPath}[${i}] must be a non-empty string` };
      }
      if (pattern.length > rule.maxLength) {
        return {
          valid: false,
          reason: `${keyPath}[${i}] exceeds max pattern length (${rule.maxLength})`,
        };
      }
      try {
        // Validate syntax upfront; actual execution remains isolated in worker_threads.
        // eslint-disable-next-line no-new
        new RegExp(pattern, 'g');
      } catch (err) {
        return {
          valid: false,
          reason: `${keyPath}[${i}] is not a valid RegExp: ${err.message}`,
        };
      }
      validated.push(pattern);
    }
    return { valid: true, value: validated };
  }

  if (rule.type === 'notepadTxtPath') {
    const check = validateNotepadPath(value);
    if (!check.valid) {
      return {
        valid: false,
        reason: check.reason || `${keyPath} must be an absolute .txt file path`,
      };
    }
    return { valid: true, value: check.value };
  }

  if (rule.type === 'hexColorOrEmpty') {
    if (value === null || value === undefined || value === '') {
      return { valid: true, value: '' };
    }
    const normalized = normalizeCustomAccentHex(value);
    if (normalized === null || (normalized !== '' && !isValidHexColor(normalized))) {
      return {
        valid: false,
        reason: `${keyPath} must be empty or a valid 6-digit hex color (#RRGGBB)`,
      };
    }
    return { valid: true, value: normalized };
  }

  if (rule.type === 'httpsUrlOrEmpty') {
    if (value === null || value === undefined || value === '') {
      return { valid: true, value: '' };
    }
    if (typeof value !== 'string') {
      return { valid: false, reason: `${keyPath} must be an HTTPS URL string` };
    }
    const trimmed = value.trim();
    if (trimmed === '') {
      return { valid: true, value: '' };
    }
    if (!isValidHttpsEndpoint(trimmed)) {
      return { valid: false, reason: `${keyPath} must be a valid https:// URL` };
    }
    return { valid: true, value: trimmed };
  }

  if (rule.type === 'absoluteDirOrEmpty') {
    if (value === null || value === undefined || value === '') {
      return { valid: true, value: '' };
    }
    if (typeof value !== 'string') {
      return { valid: false, reason: `${keyPath} must be an absolute directory path string` };
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return { valid: true, value: '' };
    }
    if (/[\0\r\n]/.test(trimmed)) {
      return { valid: false, reason: `${keyPath} contains invalid control characters` };
    }
    const isAbsWin = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isAbsPosix = process.platform !== 'win32' && path.posix.isAbsolute(trimmed);
    if (!isAbsWin && !isAbsPosix) {
      return {
        valid: false,
        reason: `${keyPath} must be a local absolute directory path (UNC/relative paths rejected)`,
      };
    }
    return { valid: true, value: path.normalize(trimmed) };
  }

  if (rule.type === 'autopilotStages') {
    if (!Array.isArray(value) || value.length === 0) {
      return { valid: false, reason: `${keyPath} must be a non-empty array of stage names` };
    }
    const seen = new Set();
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string' || !ALLOWED_AUTOPILOT_STAGES.has(item)) {
        return {
          valid: false,
          reason: `${keyPath} contains invalid stage '${String(item)}'`,
        };
      }
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return { valid: true, value: out };
  }

  if (rule.type === 'projectFolderName') {
    if (typeof value !== 'string') {
      return { valid: false, reason: `${keyPath} must be a string` };
    }
    if (!PROJECT_FOLDER_NAME_RE.test(value)) {
      return {
        valid: false,
        reason: `${keyPath} must match ^[A-Za-z0-9._-]{1,64}$ and contain no / or \\`,
      };
    }
    if (RESERVED_FOLDER_NAMES.has(value)) {
      return {
        valid: false,
        reason: `${keyPath} '${value}' is a reserved name and cannot be used`,
      };
    }
    return { valid: true, value };
  }

  return { valid: false, reason: `Unknown schema rule for ${keyPath}` };
}

function applyLayer(target, rawLayer, sourceName, options, warnings) {
  if (rawLayer === undefined || rawLayer === null) {
    return;
  }
  if (!isPlainObject(rawLayer)) {
    warnings.push(`[${sourceName}] Expected a JSON object; ignoring layer.`);
    return;
  }

  for (const [sectionKey, sectionValue] of Object.entries(rawLayer)) {
    if (sectionValue === undefined) {
      continue;
    }
    if (sectionKey === 'capture') {
      if (!options.allowCaptureOptIn) {
        warnings.push(
          `[${sourceName}] Security policy: capture opt-ins cannot be set in ${sourceName}; ignoring 'capture'.`
        );
        continue;
      }
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] capture must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(CAPTURE_SCHEMA, k)) {
          warnings.push(`[${sourceName}] Unknown key 'capture.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`capture.${k}`, v, CAPTURE_SCHEMA[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.capture[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'notepad') {
      if (!options.allowCaptureOptIn) {
        warnings.push(
          `[${sourceName}] Security policy: notepad filePath cannot be set in ${sourceName}; ignoring 'notepad'.`
        );
        continue;
      }
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] notepad must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(NOTEPAD_SCHEMA, k)) {
          warnings.push(`[${sourceName}] Unknown key 'notepad.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`notepad.${k}`, v, NOTEPAD_SCHEMA[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.notepad[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'storage') {
      if (!options.allowCaptureOptIn) {
        warnings.push(
          `[${sourceName}] Security policy: storage settings cannot be set in ${sourceName}; ignoring 'storage'.`
        );
        continue;
      }
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] storage must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(STORAGE_SCHEMA, k)) {
          warnings.push(`[${sourceName}] Unknown key 'storage.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`storage.${k}`, v, STORAGE_SCHEMA[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.storage[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'online') {
      if (!options.allowCaptureOptIn) {
        warnings.push(
          `[${sourceName}] Security policy: online settings cannot be set in ${sourceName}; ignoring 'online'.`
        );
        continue;
      }
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] online must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(ONLINE_SCHEMA, k)) {
          warnings.push(`[${sourceName}] Unknown key 'online.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`online.${k}`, v, ONLINE_SCHEMA[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.online[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'autopilot') {
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] autopilot must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (k === 'enabled') {
          if (!options.allowCaptureOptIn) {
            warnings.push(
              `[${sourceName}] Security policy: autopilot.enabled cannot be set in ${sourceName}; ignoring 'autopilot.enabled'.`
            );
            continue;
          }
          const res = validateValue('autopilot.enabled', v, AUTOPILOT_APP_SCHEMA.enabled);
          if (!res.valid) {
            warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
          } else {
            target.autopilot.enabled = res.value;
          }
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(SECTION_SCHEMAS.autopilot, k)) {
          warnings.push(`[${sourceName}] Unknown key 'autopilot.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`autopilot.${k}`, v, SECTION_SCHEMAS.autopilot[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.autopilot[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'reports') {
      if (!options.allowCaptureOptIn) {
        warnings.push(
          `[${sourceName}] Security policy: reports settings cannot be set in ${sourceName}; ignoring 'reports'.`
        );
        continue;
      }
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] reports must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(REPORTS_SCHEMA, k)) {
          warnings.push(`[${sourceName}] Unknown key 'reports.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`reports.${k}`, v, REPORTS_SCHEMA[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.reports[k] = res.value;
        }
      }
      continue;
    }

    if (sectionKey === 'projectFolder') {
      if (!isPlainObject(sectionValue)) {
        warnings.push(`[${sourceName}] projectFolder must be an object; falling back to defaults.`);
        continue;
      }
      for (const [k, v] of Object.entries(sectionValue)) {
        if (!Object.prototype.hasOwnProperty.call(SECTION_SCHEMAS.projectFolder, k)) {
          warnings.push(`[${sourceName}] Unknown key 'projectFolder.${k}' ignored.`);
          continue;
        }
        const res = validateValue(`projectFolder.${k}`, v, SECTION_SCHEMAS.projectFolder[k]);
        if (!res.valid) {
          warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
        } else {
          target.projectFolder[k] = res.value;
        }
      }
      continue;
    }

    if (!Object.prototype.hasOwnProperty.call(SECTION_SCHEMAS, sectionKey)) {
      warnings.push(`[${sourceName}] Unknown config section '${sectionKey}' ignored.`);
      continue;
    }

    if (!isPlainObject(sectionValue)) {
      warnings.push(`[${sourceName}] Section '${sectionKey}' must be an object; keeping fallback values.`);
      continue;
    }

    const schema = SECTION_SCHEMAS[sectionKey];
    for (const [k, v] of Object.entries(sectionValue)) {
      if (!Object.prototype.hasOwnProperty.call(schema, k)) {
        warnings.push(`[${sourceName}] Unknown key '${sectionKey}.${k}' ignored.`);
        continue;
      }
      const res = validateValue(`${sectionKey}.${k}`, v, schema[k]);
      if (!res.valid) {
        warnings.push(`[${sourceName}] Invalid ${res.reason}; keeping fallback value.`);
      } else {
        target[sectionKey][k] = res.value;
      }
    }
  }
}

/**
 * Resolves effective VibeLog configuration enforcing:
 *   built-in defaults < user settings < .vibelog/config.json
 * with capture opt-ins restricted strictly to user settings, and workspace
 * config/hooks gated on Workspace Trust.
 *
 * @param {{
 *   userSettings?: Record<string, any>,
 *   workspaceConfig?: Record<string, any> | null,
 *   workspaceRoot?: string | null,
 *   isTrusted?: boolean,
 * }} [options]
 */
function resolveConfig(options = {}) {
  const isTrusted = options.isTrusted === true;
  const warnings = [];
  const config = cloneDefaults();

  // 1. Apply user settings (ONLY source allowed to opt in to capture hooks)
  applyLayer(config, options.userSettings, 'userSettings', { allowCaptureOptIn: true }, warnings);

  // 2. Apply workspace config ONLY when workspace is trusted
  let loadedWorkspaceConfig = false;
  if (!isTrusted) {
    if (options.workspaceConfig) {
      warnings.push('[workspace] Workspace is untrusted; ignoring workspace config.');
    }
  } else {
    let rawWorkspace = options.workspaceConfig;
    if (rawWorkspace === undefined && options.workspaceRoot) {
      const configPath = path.join(options.workspaceRoot, '.vibelog', 'config.json');
      if (fs.existsSync(configPath)) {
        try {
          const text = fs.readFileSync(configPath, 'utf8');
          rawWorkspace = JSON.parse(text);
          loadedWorkspaceConfig = true;
        } catch (err) {
          warnings.push(`[.vibelog/config.json] Failed to parse workspace config (${err.message}); using defaults/user settings.`);
          rawWorkspace = null;
        }
      }
    } else if (rawWorkspace !== undefined && rawWorkspace !== null) {
      loadedWorkspaceConfig = true;
    }

    if (rawWorkspace !== undefined && rawWorkspace !== null) {
      applyLayer(
        config,
        rawWorkspace,
        '.vibelog/config.json',
        { allowCaptureOptIn: false },
        warnings
      );
    }
  }

  // Runtime trust gates for side-effecting capabilities
  const capabilities = {
    trusted: isTrusted,
    canLoadWorkspaceConfig: isTrusted,
    canWriteWorkspace: isTrusted,
    canRunGit: isTrusted,
    canRunMcpHooks: isTrusted && config.capture.mcpEnabled === true,
    canAutoCapture: isTrusted && config.capture.autoCaptureEnabled === true,
    canOnlineLookup: config.online.enabled === true && config.online.allowPluginLookup === true,
    canOnlineAiCoach:
      config.online.enabled === true &&
      config.online.allowAiCoach === true &&
      Boolean(config.online.aiEndpoint),
    loadedWorkspaceConfig,
  };

  return {
    config,
    capabilities,
    warnings,
  };
}

module.exports = {
  ALLOWED_AUTOPILOT_STAGES,
  ALLOWED_DENSITIES,
  ALLOWED_THEMES,
  DEFAULT_CONFIG,
  ONLINE_SCHEMA,
  REPORTS_SCHEMA,
  STORAGE_SCHEMA,
  PROJECT_FOLDER_NAME_RE,
  getDefaultVisibleReportsDir,
  getGlobalStoreDir,
  resolveConfig,
};
