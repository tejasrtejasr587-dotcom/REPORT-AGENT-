'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  diffDiagnosticSnapshots,
  normalizeDiagnosticCode,
  normalizeRelativePath,
} = require('../src/core/diagnostics');

test('normalizeDiagnosticCode handles string, number, { value, target }, and missing safely', () => {
  assert.equal(normalizeDiagnosticCode('TS2322'), 'TS2322');
  assert.equal(normalizeDiagnosticCode(1005), '1005');
  assert.equal(
    normalizeDiagnosticCode({ value: 'no-unused-vars', target: { scheme: 'https' } }),
    'no-unused-vars'
  );
  assert.equal(normalizeDiagnosticCode({ value: 2304, target: {} }), '2304');
  assert.equal(normalizeDiagnosticCode({}), 'UNKNOWN');
  assert.equal(normalizeDiagnosticCode(undefined), 'UNKNOWN');
  assert.equal(normalizeDiagnosticCode(null), 'UNKNOWN');
  assert.equal(normalizeDiagnosticCode({}).includes('[object Object]'), false);
});

test('normalizeRelativePath normalizes Windows separators and drive casing', () => {
  const root = 'C:\\Users\\Dev\\MyRepo';
  assert.equal(
    normalizeRelativePath('c:\\users\\dev\\myrepo\\src\\core\\app.js', root),
    'src/core/app.js'
  );
  assert.equal(normalizeRelativePath('src\\auth\\login.ts', root), 'src/auth/login.ts');
  assert.equal(normalizeRelativePath('./test/a.test.js', root), 'test/a.test.js');
});

test('diffDiagnosticSnapshots computes true multiset diff on error severity only', () => {
  const root = 'C:\\Repo';
  const before = [
    { relativePath: 'src\\a.ts', code: 'TS2322', severity: 0, message: 'Type string not assignable' },
    { relativePath: 'src\\a.ts', code: 'TS2322', severity: 'error', message: 'Type string not assignable' },
    { relativePath: 'src\\b.ts', code: { value: 2304 }, severity: 0, message: 'Cannot find name foo' },
    // Warnings & info must be ignored
    { relativePath: 'src\\a.ts', code: 'W001', severity: 1, message: 'Unused import' },
    { relativePath: 'src\\a.ts', code: 'I001', severity: 'warning', message: 'Hint' },
  ];

  const after = [
    // One of the two duplicate TS2322 errors remains; one was fixed!
    { relativePath: 'C:\\Repo\\src\\a.ts', code: 'TS2322', severity: 0, message: 'Type string not assignable' },
    // Two new errors added (one with distinct code 7006, one with TS2322 different message)
    { relativePath: 'src/a.ts', code: 'TS2322', severity: 'error', message: 'Null not assignable' },
    { relativePath: 'src/c.ts', code: 7006, severity: 0, message: 'Implicit any parameter' },
    // Ignored warning
    { relativePath: 'src/c.ts', code: 'W999', severity: 'warning', message: 'Ignored warning' },
  ];

  const diff = diffDiagnosticSnapshots(before, after, root);
  assert.equal(diff.before.length, 3);
  assert.equal(diff.after.length, 3);
  // Fixed: 1 duplicate TS2322 in src/a.ts + 1 code 2304 in src/b.ts = 2
  assert.equal(diff.errors_fixed, 2);
  // Added: 1 new TS2322 message in src/a.ts + 1 code 7006 in src/c.ts = 2
  assert.equal(diff.errors_added, 2);
  assert.deepEqual(diff.error_codes_added, ['7006', 'TS2322']);
});
