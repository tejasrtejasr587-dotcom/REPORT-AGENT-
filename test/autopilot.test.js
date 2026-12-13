'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_IGNORE_GLOBS,
  evaluateAutoTriggers,
  executeAutopilotOrder,
  inferAutoRating,
  loadAutopilotProfile,
  saveAutopilotProfile,
  shouldSkipEmptyAutopilotSession,
  validateAutopilotProfile,
} = require('../src/core/autopilot');
const { resolveConfig } = require('../src/core/config');

test('validateAutopilotProfile & executeAutopilotOrder run exact configured stage order and isolate stage errors', async () => {
  const { profile, warnings } = validateAutopilotProfile({
    configured: true,
    order: ['coach', 'redact', 'invalid-stage', 'coach', 'capture'],
    style: { tone: 'coaching', detail: 'comprehensive', theme: 'obsidian-teal', focus: 'errors' },
    rules: { autoStartOnSave: true, idleTimeoutMinutes: 10, ignoreGlobs: ['node_modules/**', '.vibelog/**'] },
  });

  assert.deepEqual(profile.order, ['coach', 'redact', 'capture']);
  assert.equal(warnings.length, 1);

  const sequence = [];
  const res = await executeAutopilotOrder({
    profile,
    handlers: {
      capture: async () => {
        sequence.push('capture');
        return 'ok';
      },
      redact: async () => {
        sequence.push('redact');
        throw new Error('simulated stage hiccup');
      },
      coach: async () => {
        sequence.push('coach');
        return { advice: 1 };
      },
      compound: async () => {
        sequence.push('should-not-run');
      },
    },
  });

  assert.deepEqual(sequence, ['coach', 'redact', 'capture']);
  assert.deepEqual(res.executedOrder, ['coach', 'redact', 'capture']);
  assert.equal(res.errorsCount, 1);
  assert.equal(res.aborted, false);
  assert.equal(res.results[1].status, 'failed');
  assert.equal(res.results[2].status, 'completed');
});

test('inferAutoRating and evaluateAutoTriggers behave deterministically and respect ignoreGlobs', () => {
  assert.deepEqual(
    inferAutoRating({ errors_added: 0, errors_fixed: 2, files_touched: ['a.js'] }).rating,
    'worked'
  );
  assert.equal(inferAutoRating({ errors_added: 0, errors_fixed: 2 }).rating_source, 'auto');
  assert.equal(inferAutoRating({ errors_added: 3, errors_fixed: 0 }).rating, 'failed');
  assert.equal(inferAutoRating({ retry: true, files_touched: ['a.js'] }).rating, 'partly');

  const profile = {
    order: ['capture', 'analyze'],
    rules: {
      autoStartOnSave: true,
      idleTimeoutMinutes: 15,
      autoEndOnCommit: true,
      ignoreGlobs: ['node_modules/**', '.vibelog/**', 'vibelog-data/**'],
      autoCompoundIntervalSessions: 5,
      autoCompoundPrompt: true,
    },
  };

  const ignored = evaluateAutoTriggers({ profile, filePath: 'vibelog-data/graph.json', eventKind: 'save' });
  assert.equal(ignored.shouldIgnore, true);
  assert.equal(ignored.shouldAutoStart, false);

  const codeSave = evaluateAutoTriggers({ profile, filePath: 'src/app.js', eventKind: 'save', sessionsSinceCompound: 5 });
  assert.equal(codeSave.shouldIgnore, false);
  assert.equal(codeSave.shouldAutoStart, true);
  assert.equal(codeSave.shouldAutoCompound, true);

  const idleHit = evaluateAutoTriggers({ profile, eventKind: 'idle', idleMinutes: 16 });
  assert.equal(idleHit.shouldAutoEnd, true);
});

test('saveAutopilotProfile enforces fail-closed redaction and atomic lock cleanup', async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-ap-home-'));
  try {
    // Fail-closed redactor simulation
    const brokenRedactor = {
      redactText: async () => {
        throw new Error('worker crashed');
      },
    };
    await assert.rejects(
      () => saveAutopilotProfile({ order: ['capture'], rules: { ignoreGlobs: ['a/**'] } }, { homeDir, redactor: brokenRedactor }),
      /worker crashed/
    );
    const loadedMissing = await loadAutopilotProfile({ homeDir });
    assert.equal(loadedMissing.exists, false);

    // Valid save scrubs secret tokens in rule patterns cleanly
    const saved = await saveAutopilotProfile(
      {
        configured: true,
        order: ['analyze', 'coach'],
        rules: { ignoreGlobs: ['sk-proj-secretvalue1234567890/**'] },
      },
      { homeDir }
    );
    assert.equal(saved.saved, true);
    assert.equal(saved.profile.rules.ignoreGlobs[0].includes('sk-proj-secretvalue'), false);

    const files = await fs.readdir(path.join(homeDir, '.vibelog'));
    assert.equal(files.some((f) => f.endsWith('.lock') || f.startsWith('.tmp-')), false);
  } finally {
    await fs.rm(homeDir, { recursive: true, force: true });
  }
});

test('vibelog.autopilot.enabled enforces application scope in package.json and config.js', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const prop = pkg.contributes.configuration.properties['vibelog.autopilot.enabled'];
  assert.ok(prop);
  assert.equal(prop.scope, 'application');
  assert.equal(prop.default, false);

  const res = resolveConfig({
    isTrusted: true,
    userSettings: { autopilot: { enabled: false, stages: ['capture', 'analyze'] } },
    workspaceConfig: { autopilot: { enabled: true, stages: ['capture', 'coach'] } },
  });
  assert.equal(res.config.autopilot.enabled, false);
  assert.deepEqual(res.config.autopilot.stages, ['capture', 'coach']);
  assert.ok(res.warnings.some((w) => w.includes('autopilot.enabled')));
});

test('DEFAULT_IGNORE_GLOBS ignores binary/vsix artifacts and shouldSkipEmptyAutopilotSession skips noise', () => {
  const profile = {
    order: ['capture'],
    rules: { autoStartOnSave: true, ignoreGlobs: DEFAULT_IGNORE_GLOBS },
  };
  const vsixSave = evaluateAutoTriggers({ profile, filePath: 'vibelog-0.7.0.vsix', eventKind: 'save' });
  assert.equal(vsixSave.shouldIgnore, true);
  assert.equal(vsixSave.shouldAutoStart, false);

  assert.equal(
    shouldSkipEmptyAutopilotSession({
      prompt: 'Autopilot automated session (idle timeout)',
      filesTouched: ['vibelog-0.2.0.vsix', '.vibelog/telemetry.jsonl'],
      linesAdded: 0,
      linesRemoved: 0,
      errorsFixed: 0,
      errorsAdded: 0,
    }),
    true
  );

  assert.equal(
    shouldSkipEmptyAutopilotSession({
      prompt: '',
      filesTouched: ['src/core/telemetry.js'],
      linesAdded: 10,
      linesRemoved: 2,
    }),
    false
  );
});
