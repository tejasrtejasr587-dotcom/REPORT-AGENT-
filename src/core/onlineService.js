'use strict';

const fs = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');
const { withWriteLock } = require('./lock');
const { createClock } = require('./time');

const DEFAULT_TIMEOUT_MS = 4000;
const EXT_ID_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;

function isValidHttpsEndpoint(endpoint) {
  if (typeof endpoint !== 'string') {
    return false;
  }
  const trimmed = endpoint.trim();
  if (!trimmed || /[\s\0\r\n]/.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function stripUrls(text) {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .trim();
}

function performHttpsRequest(urlString, options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  if (typeof options.fetchFn === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return Promise.resolve(
      options.fetchFn(urlString, {
        method: options.method || 'GET',
        headers: options.headers || {},
        body: options.body,
        signal: controller.signal,
      })
    )
      .then(async (res) => {
        const text = typeof res.text === 'function' ? await res.text() : '';
        return {
          ok: Boolean(res.ok),
          status: typeof res.status === 'number' ? res.status : 0,
          text,
        };
      })
      .finally(() => clearTimeout(timer));
  }

  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || 'GET',
        headers: options.headers || {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function assertFailClosedRedactor(redactor) {
  if (!redactor || typeof redactor.redactText !== 'function') {
    const err = new Error('Fail-closed policy: a valid redactor instance is required before online requests');
    err.code = 'VIBELOG_REDACTION_FAILED';
    throw err;
  }
}

async function redactAnyValue(redactor, value) {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    const res = await redactor.redactText(value);
    return res.text;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      out.push(await redactAnyValue(redactor, item));
    }
    return out;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = await redactAnyValue(redactor, v);
    }
    return out;
  }
  return value;
}

/**
 * Checks connectivity ONLY when `onlineEnabled === true`.
 * Always returns `{ ok: false, reason: "offline_mode" }` when offline.
 *
 * @param {{ onlineEnabled?: boolean, timeoutMs?: number, fetchFn?: Function }} [options]
 */
async function checkConnectivity(options = {}) {
  if (options.onlineEnabled !== true) {
    return { ok: false, reason: 'offline_mode' };
  }
  try {
    const res = await performHttpsRequest('https://open-vsx.org/api/-/query?size=1', {
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
      fetchFn: options.fetchFn,
      headers: { Accept: 'application/json' },
    });
    return { ok: res.ok, status: res.status, reason: res.ok ? 'connected' : 'http_error' };
  } catch (err) {
    return { ok: false, reason: 'network_error', message: err.message };
  }
}

/**
 * Loads cached Open VSX plugin metadata from `.vibelog/plugin-cache.json`.
 * Works 100% offline; returns empty cache if absent or malformed.
 *
 * @param {string} cachePath
 */
async function loadPluginCache(cachePath) {
  if (!cachePath || typeof cachePath !== 'string') {
    return { schema_version: 1, updated_at: null, plugins: {} };
  }
  try {
    const raw = await fs.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.plugins && typeof parsed.plugins === 'object') {
      return {
        schema_version: 1,
        updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
        plugins: parsed.plugins,
      };
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // Ignore corrupt cache safely and start clean
    }
  }
  return { schema_version: 1, updated_at: null, plugins: {} };
}

/**
 * Atomically saves sanitized Open VSX plugin metadata to `.vibelog/plugin-cache.json`
 * via `lock.js`.
 *
 * @param {string} cachePath
 * @param {Record<string, any>} cacheData
 * @param {Record<string, any>} [options]
 */
async function savePluginCache(cachePath, cacheData, options = {}) {
  if (!cachePath || typeof cachePath !== 'string') {
    throw new Error('savePluginCache requires a valid cachePath');
  }
  const clock = options.clock || createClock();
  const lockOptions = options.lockOptions || {};
  const lockPath = `${cachePath}.lock`;
  await fs.mkdir(path.dirname(cachePath), { recursive: true });

  const incomingPlugins =
    cacheData && typeof cacheData === 'object' && cacheData.plugins && typeof cacheData.plugins === 'object'
      ? cacheData.plugins
      : cacheData && typeof cacheData === 'object'
        ? cacheData
        : {};

  let savedPayload;
  await withWriteLock(
    lockPath,
    async () => {
      const existing = await loadPluginCache(cachePath);
      const mergedPlugins = { ...existing.plugins };
      for (const [id, meta] of Object.entries(incomingPlugins)) {
        if (!EXT_ID_RE.test(id) || !meta || typeof meta !== 'object') continue;
        mergedPlugins[id] = {
          id,
          displayName: typeof meta.displayName === 'string' ? meta.displayName.trim().slice(0, 120) : id,
          description: stripUrls(meta.description || meta.summary || '').slice(0, 260),
          version: typeof meta.version === 'string' ? meta.version.trim().slice(0, 40) : null,
          downloadCount:
            typeof meta.downloadCount === 'number' && Number.isFinite(meta.downloadCount)
              ? meta.downloadCount
              : null,
          averageRating:
            typeof meta.averageRating === 'number' && Number.isFinite(meta.averageRating)
              ? meta.averageRating
              : null,
          reviewCount:
            typeof meta.reviewCount === 'number' && Number.isFinite(meta.reviewCount)
              ? meta.reviewCount
              : null,
          verified: Boolean(meta.verified),
          license: typeof meta.license === 'string' ? meta.license.trim().slice(0, 40) : null,
          cachedAt: typeof meta.cachedAt === 'string' ? meta.cachedAt : clock.nowIso(),
        };
      }

      savedPayload = {
        schema_version: 1,
        updated_at: clock.nowIso(),
        plugins: mergedPlugins,
      };
      const tmpPath = `${cachePath}.tmp.${process.pid}`;
      await fs.writeFile(tmpPath, `${JSON.stringify(savedPayload, null, 2)}\n`, 'utf8');
      await fs.rename(tmpPath, cachePath);
    },
    lockOptions
  );

  return savedPayload;
}

/**
 * Fetches public extension metadata from Open VSX (`https://open-vsx.org/api/<publisher>/<name>`)
 * ONLY when `onlineEnabled === true` (and `allowPluginLookup !== false`).
 *
 * @param {string[]} extensionIds
 * @param {{
 *   onlineEnabled?: boolean,
 *   allowPluginLookup?: boolean,
 *   cachePath?: string,
 *   timeoutMs?: number,
 *   fetchFn?: Function,
 *   clock?: ReturnType<typeof createClock>,
 *   lockOptions?: Record<string, any>,
 * }} [options]
 */
async function fetchOpenVsxMetadata(extensionIds = [], options = {}) {
  if (options.onlineEnabled !== true) {
    return { ok: false, reason: 'offline_mode', plugins: {}, errors: [] };
  }
  if (options.allowPluginLookup === false) {
    return { ok: false, reason: 'plugin_lookup_disabled', plugins: {}, errors: [] };
  }

  const clock = options.clock || createClock();
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  const ids = Array.isArray(extensionIds)
    ? Array.from(
        new Set(
          extensionIds
            .filter((id) => typeof id === 'string')
            .map((id) => id.trim())
            .filter((id) => EXT_ID_RE.test(id) && !id.toLowerCase().startsWith('vscode.'))
        )
      )
    : [];

  const fetched = {};
  const errors = [];

  for (const id of ids) {
    const dotIdx = id.indexOf('.');
    const publisher = encodeURIComponent(id.slice(0, dotIdx));
    const name = encodeURIComponent(id.slice(dotIdx + 1));
    const url = `https://open-vsx.org/api/${publisher}/${name}`;

    try {
      const res = await performHttpsRequest(url, {
        timeoutMs,
        fetchFn: options.fetchFn,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        errors.push({ id, status: res.status, reason: 'http_error' });
        continue;
      }
      const parsed = JSON.parse(res.text || '{}');
      if (parsed.error) {
        errors.push({ id, reason: String(parsed.error) });
        continue;
      }
      fetched[id] = {
        id,
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName.trim() : id,
        description: stripUrls(parsed.description || '').slice(0, 260),
        version: typeof parsed.version === 'string' ? parsed.version.trim() : null,
        downloadCount:
          typeof parsed.downloadCount === 'number' && Number.isFinite(parsed.downloadCount)
            ? parsed.downloadCount
            : null,
        averageRating:
          typeof parsed.averageRating === 'number' && Number.isFinite(parsed.averageRating)
            ? parsed.averageRating
            : null,
        reviewCount:
          typeof parsed.reviewCount === 'number' && Number.isFinite(parsed.reviewCount)
            ? parsed.reviewCount
            : null,
        verified: Boolean(parsed.verified || parsed.namespaceAccess === 'restricted'),
        license: typeof parsed.license === 'string' ? parsed.license.trim() : null,
        cachedAt: clock.nowIso(),
      };
    } catch (err) {
      errors.push({ id, reason: 'request_failed', message: err.message });
    }
  }

  let cache = null;
  if (options.cachePath && Object.keys(fetched).length > 0) {
    cache = await savePluginCache(
      options.cachePath,
      { plugins: fetched },
      { clock, lockOptions: options.lockOptions }
    );
  }

  return {
    ok: Object.keys(fetched).length > 0 || errors.length === 0,
    reason: 'fetched',
    plugins: fetched,
    cache,
    errors,
  };
}

/**
 * Optional BYOK AI Deep Coach request.
 * Hard-guarded on `onlineEnabled === true`, `allowAiCoach === true`, valid HTTPS endpoint,
 * API key, and fail-closed redaction BEFORE any outbound request.
 */
async function requestAiDeepCoach({
  onlineEnabled = false,
  allowAiCoach = false,
  question,
  summaryPayload = {},
  endpoint = '',
  apiKey = '',
  redactor,
  model = 'gpt-4o-mini',
  timeoutMs = 8000,
  fetchFn,
} = {}) {
  if (onlineEnabled !== true) {
    return { ok: false, reason: 'offline_mode' };
  }
  if (allowAiCoach !== true) {
    return { ok: false, reason: 'ai_coach_disabled' };
  }
  if (!isValidHttpsEndpoint(endpoint)) {
    return { ok: false, reason: 'invalid_endpoint' };
  }
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    return { ok: false, reason: 'missing_api_key' };
  }

  assertFailClosedRedactor(redactor);
  const redactedQuestion = (await redactor.redactText(String(question || ''))).text;
  const redactedSummary = await redactAnyValue(redactor, summaryPayload);
  const serializedPayload = JSON.stringify({
    question: redactedQuestion,
    telemetrySummary: redactedSummary,
  });
  // Double-scrub the serialized JSON payload fail-closed before outbound HTTPS
  const scrubbedUserPrompt = (await redactor.redactText(serializedPayload)).text;

  const body = JSON.stringify({
    model,
    messages: [
      {
        role: 'system',
        content:
          'You are VibeLog AI Deep Coach. Base advice strictly on the redacted summary metrics provided without fabricating entry IDs or stats.',
      },
      {
        role: 'user',
        content: scrubbedUserPrompt,
      },
    ],
    temperature: 0.2,
  });

  try {
    const res = await performHttpsRequest(endpoint.trim(), {
      method: 'POST',
      timeoutMs,
      fetchFn,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body,
    });
    if (!res.ok) {
      return { ok: false, reason: 'http_error', status: res.status };
    }
    const parsed = JSON.parse(res.text || '{}');
    const answer =
      parsed.choices?.[0]?.message?.content ||
      parsed.answer ||
      parsed.output_text ||
      '';
    if (!answer) {
      return { ok: false, reason: 'empty_response' };
    }
    return {
      ok: true,
      source: 'online_ai',
      answer: String(answer).trim(),
      redacted: true,
    };
  } catch (err) {
    return { ok: false, reason: 'network_error', message: err.message };
  }
}

/**
 * Optional redacted Gist/webhook export helper.
 * Scrubs entire payload fail-closed before making an HTTPS POST request.
 */
async function exportRedactedSummary({
  onlineEnabled = false,
  endpoint = '',
  payload = {},
  apiKey = '',
  redactor,
  timeoutMs = 8000,
  fetchFn,
} = {}) {
  if (onlineEnabled !== true) {
    return { ok: false, reason: 'offline_mode' };
  }
  if (!isValidHttpsEndpoint(endpoint)) {
    return { ok: false, reason: 'invalid_endpoint' };
  }

  assertFailClosedRedactor(redactor);
  const redactedPayload = await redactAnyValue(redactor, payload);
  const serialized = JSON.stringify(redactedPayload);
  const finalBody = (await redactor.redactText(serialized)).text;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (typeof apiKey === 'string' && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  try {
    const res = await performHttpsRequest(endpoint.trim(), {
      method: 'POST',
      timeoutMs,
      fetchFn,
      headers,
      body: finalBody,
    });
    if (!res.ok) {
      return { ok: false, reason: 'http_error', status: res.status };
    }
    return { ok: true, status: res.status, redacted: true };
  } catch (err) {
    return { ok: false, reason: 'network_error', message: err.message };
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  checkConnectivity,
  exportRedactedSummary,
  fetchOpenVsxMetadata,
  isValidHttpsEndpoint,
  loadPluginCache,
  requestAiDeepCoach,
  savePluginCache,
};
