'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRedactor, scanTextForSecrets } = require('../src/core/redactor');
const { createTempWorkspace, removeTempDir } = require('./helpers');

test('built-in redactor scrubs API keys, JWTs, bearer tokens, URL creds, and private keys', async () => {
  const redactor = createRedactor();
  try {
    const sample = [
      'OPENAI_KEY=sk-proj-1234567890abcdef123456',
      'GH=ghp_1234567890abcdefghij1234567890ab',
      'AWS=AKIAIOSFODNN7EXAMPLE',
      'JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'Authorization: Bearer my-super-secret-bearer-token-999',
      'DB=postgres://admin:SuperSecretPass1@db.internal:5432/app',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const res = await redactor.redactText(sample);
    assert.equal(res.text.includes('sk-proj-1234567890abcdef123456'), false);
    assert.equal(res.text.includes('ghp_1234567890abcdefghij1234567890ab'), false);
    assert.equal(res.text.includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.equal(res.text.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(res.text.includes('my-super-secret-bearer-token-999'), false);
    assert.equal(res.text.includes('SuperSecretPass1'), false);
    assert.equal(res.text.includes('MIIEowIBAAKCAQEA'), false);
    assert.ok(res.text.includes('[REDACTED:PRIVATE_KEY]'));
    assert.ok(res.text.includes('[REDACTED:JWT]'));
    assert.ok(res.text.includes('[REDACTED:API_KEY]'));
  } finally {
    await redactor.dispose();
  }
});

test('custom patterns reuse a single worker thread across multiple calls', async () => {
  const redactor = createRedactor({
    customPatterns: ['CORP_SECRET_[0-9]{4}', 'INTERNAL_ID_[A-Z]{3}'],
    workerTimeoutMs: 500,
  });
  try {
    const r1 = await redactor.redactText('token CORP_SECRET_9876 here');
    const r2 = await redactor.redactText('user INTERNAL_ID_XYZ logged in');

    assert.equal(r1.text, 'token [REDACTED:CUSTOM] here');
    assert.equal(r2.text, 'user [REDACTED:CUSTOM] logged in');
    const stats = redactor.getStats();
    assert.equal(stats.hasActiveWorker, true);
    assert.equal(stats.respawnCount, 0);
  } finally {
    await redactor.dispose();
  }
});

test('ReDoS custom regex times out, terminates and respawns worker, and fails closed', async () => {
  const redactor = createRedactor({
    customPatterns: ['^(a+)+$'],
    workerTimeoutMs: 60,
  });
  try {
    const evilInput = `${'a'.repeat(32)}!`;
    await assert.rejects(
      () => redactor.redactText(evilInput),
      (err) => err.code === 'VIBELOG_REDACTION_FAILED' && err.message.includes('timed out')
    );

    const stats = redactor.getStats();
    assert.equal(stats.respawnCount, 1);

    // Subsequent safe pattern works cleanly on the respawned worker
    redactor.updateConfig({ customPatterns: ['SAFE_[0-9]+'], workerTimeoutMs: 250 });
    const recovered = await redactor.redactText('SAFE_42 ok');
    assert.equal(recovered.text, '[REDACTED:CUSTOM] ok');
  } finally {
    await redactor.dispose();
  }
});

test('worker crash during redaction fails closed and respawns worker', async () => {
  const ws = await createTempWorkspace();
  try {
    const crashingWorker = path.join(ws, 'crashWorker.js');
    await fs.writeFile(
      crashingWorker,
      "const { parentPort } = require('node:worker_threads'); parentPort.on('message', () => process.exit(1));",
      'utf8'
    );

    const redactor = createRedactor({
      customPatterns: ['ANYTHING'],
      workerTimeoutMs: 500,
      workerScriptPath: crashingWorker,
    });
    try {
      await assert.rejects(
        () => redactor.redactText('hello world'),
        (err) => err.code === 'VIBELOG_REDACTION_FAILED'
      );
      assert.equal(redactor.getStats().respawnCount, 1);
    } finally {
      await redactor.dispose();
    }
  } finally {
    await removeTempDir(ws);
  }
});

test('scanTextForSecrets detects secrets read-only with masked previews', () => {
  const scan = scanTextForSecrets(
    'line1 ok\nline2 token=ghp_1234567890abcdefghij1234567890ab\n'
  );
  assert.equal(scan.hasFindings, true);
  assert.equal(scan.findings.length >= 1, true);
  assert.equal(scan.findings[0].line, 2);
  assert.equal(scan.findings[0].preview.includes('1234567890abcdefghij'), false);
});
