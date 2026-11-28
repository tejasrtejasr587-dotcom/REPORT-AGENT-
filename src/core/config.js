'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ALLOWED_THEMES = new Set(['light-editorial', 'ide-sync', 'print-ready']);

const DEFAULT_CONFIG = Object.freeze({
  capture: Object.freeze({
    mcpEnabled: false,
    autoCaptureEnabled: false,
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
  },
};

const CAPTURE_SCHEMA = {
  mcpEnabled: { type: 'boolean' },
  autoCaptureEnabled: { type: 'boolean' },
};

function cloneDefaults() {
  return {
    capture: { ...DEFAULT_CONFIG.capture },
    scoring: { ...DEFAULT_CONFIG.scoring },
    detectors: { ...DEFAULT_CONFIG.detectors },
    analytics: { ...DEFAULT_CONFIG.analytics },
    redaction: {
      customPatterns: [...DEFAULT_CONFIG.redaction.customPatterns],
      workerTimeoutMs: DEFAULT_CONFIG.redaction.workerTimeoutMs,
    },
    ui: { ...DEFAULT_CONFIG.ui },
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
    loadedWorkspaceConfig,
  };

  return {
    config,
    capabilities,
    warnings,
  };
}

module.exports = {
  ALLOWED_THEMES,
  DEFAULT_CONFIG,
  resolveConfig,
};
