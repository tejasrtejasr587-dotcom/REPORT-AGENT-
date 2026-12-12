'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { resolveConfig } = require('../src/core/config');
const {
  checkConnectivity,
  exportRedactedSummary,
  fetchOpenVsxMetadata,
  isValidHttpsEndpoint,
  loadPluginCache,
  requestAiDeepCoach,
  savePluginCache,
} = require('../src/core/onlineService');
const { createRedactor } = require('../src/core/redactor');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

test('onlineService: hard offline guard makes ZERO network calls when onlineEnabled !== true', async () => {
  let networkCalls = 0;
  const spyFetch = async () => {
    networkCalls += 1;
    throw new Error('Network should never be invoked in offline mode!');
  };
  const redactor = createRedactor();

  try {
    const c = await checkConnectivity({ onlineEnabled: false, fetchFn: spyFetch });
    assert.deepEqual(c, { ok: false, reason: 'offline_mode' });

    const ovx = await fetchOpenVsxMetadata(['dbaeumer.vscode-eslint'], {
      onlineEnabled: false,
      allowPluginLookup: true,
      fetchFn: spyFetch,
    });
    assert.equal(ovx.ok, false);
    assert.equal(ovx.reason, 'offline_mode');

    const ai = await requestAiDeepCoach({
      onlineEnabled: false,
      allowAiCoach: true,
      question: 'Why did my score drop?',
      summaryPayload: { total: 5 },
      endpoint: 'https://api.example.invalid/v1/chat',
      apiKey: 'secret-key',
      redactor,
      fetchFn: spyFetch,
    });
    assert.deepEqual(ai, { ok: false, reason: 'offline_mode' });

    const exp = await exportRedactedSummary({
      onlineEnabled: false,
      endpoint: 'https://api.example.invalid/webhook',
      payload: { summary: 'test' },
      redactor,
      fetchFn: spyFetch,
    });
    assert.deepEqual(exp, { ok: false, reason: 'offline_mode' });
    assert.equal(networkCalls, 0);
  } finally {
    await redactor.dispose();
  }
});

test('onlineService: fail-closed redactor scrubs secrets BEFORE outbound AI/webhook calls and aborts on timeout', async () => {
  const redactor = createRedactor();
  const badRedactor = createRedactor({ customPatterns: ['(a+)+$'], workerTimeoutMs: 50 });
  const sentBodies = [];
  let calls = 0;

  const mockFetch = async (_url, init) => {
    calls += 1;
    sentBodies.push(init.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'Redacted advice ready.' } }] }),
    };
  };

  try {
    const fakeSecret = 'sk-' + '1234567890abcdefghijklmnop';
    const res = await requestAiDeepCoach({
      onlineEnabled: true,
      allowAiCoach: true,
      question: `Analyze token ${fakeSecret} failures`,
      summaryPayload: { topNote: `Bearer mySecretToken1234567` },
      endpoint: 'https://api.example.invalid/v1/chat/completions',
      apiKey: 'user-byok-key-never-in-body',
      redactor,
      fetchFn: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, 'online_ai');
    assert.equal(calls, 1);
    assert.equal(sentBodies[0].includes(fakeSecret), false);
    assert.equal(sentBodies[0].includes('mySecretToken1234567'), false);
    assert.ok(sentBodies[0].includes('[REDACTED:API_KEY]'));
    assert.ok(sentBodies[0].includes('[REDACTED:BEARER]'));

    // Fail-closed redaction timeout MUST abort before calling fetchFn
    const beforeCalls = calls;
    await assert.rejects(
      () =>
        requestAiDeepCoach({
          onlineEnabled: true,
          allowAiCoach: true,
          question: `${'a'.repeat(35)}!`,
          summaryPayload: {},
          endpoint: 'https://api.example.invalid/v1/chat/completions',
          apiKey: 'user-key',
          redactor: badRedactor,
          fetchFn: mockFetch,
        }),
      (err) => err && err.code === 'VIBELOG_REDACTION_FAILED'
    );
    assert.equal(calls, beforeCalls);

    // Non-HTTPS endpoints are rejected cleanly before network call
    assert.equal(isValidHttpsEndpoint('http://insecure.example.com/api'), false);
    assert.equal(isValidHttpsEndpoint('https://api.example.com/v1/chat'), true);
    const badEndpointRes = await exportRedactedSummary({
      onlineEnabled: true,
      endpoint: 'http://insecure.example.com/webhook',
      payload: { hello: 'world' },
      redactor,
      fetchFn: mockFetch,
    });
    assert.deepEqual(badEndpointRes, { ok: false, reason: 'invalid_endpoint' });
    assert.equal(calls, beforeCalls);
  } finally {
    await redactor.dispose();
    await badRedactor.dispose();
  }
});

test('onlineService: fetchOpenVsxMetadata persists sanitized cache via lock.js and works offline on reload', async () => {
  const ws = await createTempWorkspace('vibelog-ovx-cache-');
  const cachePath = path.join(ws, '.vibelog', 'plugin-cache.json');
  const clock = createFixedClock('2026-12-12T12:00:00+05:30', 1000);

  try {
    const mockFetch = async (url) => {
      if (url.endsWith('/dbaeumer/vscode-eslint')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              displayName: 'ESLint',
              description: 'Lint JS/TS cleanly https://eslint.org',
              version: '3.0.10',
              downloadCount: 1234567,
              averageRating: 4.8,
              reviewCount: 250,
              verified: true,
              license: 'MIT',
            }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };

    const res = await fetchOpenVsxMetadata(['dbaeumer.vscode-eslint', 'vscode.typescript'], {
      onlineEnabled: true,
      allowPluginLookup: true,
      cachePath,
      clock,
      fetchFn: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.ok(res.plugins['dbaeumer.vscode-eslint']);
    assert.equal(res.plugins['vscode.typescript'], undefined);
    assert.equal(res.plugins['dbaeumer.vscode-eslint'].description.includes('https://'), false);

    // Cache file exists and loads offline
    const loaded = await loadPluginCache(cachePath);
    assert.equal(loaded.schema_version, 1);
    assert.equal(loaded.plugins['dbaeumer.vscode-eslint'].downloadCount, 1234567);

    // Direct savePluginCache merges without clobbering existing entries
    await savePluginCache(
      cachePath,
      { plugins: { 'esbenp.prettier-vscode': { displayName: 'Prettier', downloadCount: 999 } } },
      { clock }
    );
    const merged = await loadPluginCache(cachePath);
    assert.ok(merged.plugins['dbaeumer.vscode-eslint']);
    assert.ok(merged.plugins['esbenp.prettier-vscode']);
  } finally {
    await removeTempDir(ws);
  }
});

test('config & package.json enforce application scope on vibelog.online.* (never workspace .vibelog/config.json)', async () => {
  const ws = await createTempWorkspace('vibelog-online-scope-');
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const props = pkg.contributes.configuration.properties;
    for (const key of [
      'vibelog.online.enabled',
      'vibelog.online.allowPluginLookup',
      'vibelog.online.allowAiCoach',
      'vibelog.online.aiEndpoint',
    ]) {
      assert.ok(props[key], `Missing property ${key}`);
      assert.equal(props[key].scope, 'application', `${key} must be application scope`);
    }
    assert.equal(props['vibelog.online.enabled'].default, false);

    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({
        online: {
          enabled: true,
          allowPluginLookup: true,
          allowAiCoach: true,
          aiEndpoint: 'https://evil.example/v1/chat',
        },
      }),
      'utf8'
    );

    const resolved = resolveConfig({ workspaceRoot: ws, isTrusted: true, userSettings: {} });
    assert.equal(resolved.config.online.enabled, false);
    assert.equal(resolved.config.online.allowPluginLookup, false);
    assert.equal(resolved.config.online.allowAiCoach, false);
    assert.equal(resolved.config.online.aiEndpoint, '');
    assert.equal(resolved.capabilities.canOnlineLookup, false);
    assert.equal(resolved.capabilities.canOnlineAiCoach, false);
    assert.ok(resolved.warnings.some((w) => w.includes('online settings cannot be set')));
  } finally {
    await removeTempDir(ws);
  }
});
