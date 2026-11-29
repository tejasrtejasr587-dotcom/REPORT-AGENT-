'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries } = require('../src/core/analyzer');
const { renderAllCharts } = require('../src/core/charts');
const { DEFAULT_CONFIG } = require('../src/core/config');
const { buildDashboardCsp, buildDashboardHtml, escapeHtml } = require('../src/core/dashboardHtml');
const {
  MAX_MEDIA_BYTES,
  PNG_MAGIC,
  assertPathInsideDir,
  assertSafeEntryId,
  decodeAndValidatePng,
  savePastedPngAttachment,
} = require('../src/core/media');
const { createRedactor } = require('../src/core/redactor');
const { appendEntry, getTelemetryPaths, readEntries } = require('../src/core/telemetry');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

function makePngDataUrl(bytes = 24) {
  const buf = Buffer.concat([PNG_MAGIC, Buffer.alloc(bytes, 0x7f)]);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

test('decodeAndValidatePng enforces PNG magic bytes and 5 MB cap', () => {
  const valid = Buffer.concat([PNG_MAGIC, Buffer.from('IHDRtest')]);
  assert.equal(decodeAndValidatePng(valid).equals(valid), true);

  const validUrl = makePngDataUrl(16);
  assert.equal(decodeAndValidatePng(validUrl).subarray(0, 8).equals(PNG_MAGIC), true);

  // Reject JPEG magic bytes
  assert.throws(
    () => decodeAndValidatePng(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])),
    /Invalid PNG signature/
  );

  // Reject wrong data URL mime
  assert.throws(
    () => decodeAndValidatePng('data:image/svg+xml;base64,PHN2Zz4='),
    /only data:image\/png;base64/
  );

  // Reject > 5 MB payload
  const oversized = Buffer.concat([PNG_MAGIC, Buffer.alloc(MAX_MEDIA_BYTES)]);
  assert.throws(() => decodeAndValidatePng(oversized), /exceeds 5 MB limit/);
});

test('entry_id sanitization and path containment block traversal payloads', () => {
  assert.equal(assertSafeEntryId('vl_abc-123_XYZ'), 'vl_abc-123_XYZ');

  for (const badId of ['../secret', 'a/b', 'a\\b', 'id with spaces', 'id.png', '']) {
    assert.throws(() => assertSafeEntryId(badId), /Invalid entry_id/);
  }

  const base = path.resolve('C:\\workspace\\.vibelog\\media');
  assert.throws(
    () => assertPathInsideDir(base, path.join(base, '..', 'secrets.png')),
    /escapes target directory/
  );
});

test('savePastedPngAttachment requires confirmation, saves sequential PNGs, appends compact attachment delta, and avoids orphans on error', async () => {
  const ws = await createTempWorkspace();
  const redactor = createRedactor();
  const clock = createFixedClock('2026-11-28T22:15:00+05:30', 60_000);

  try {
    await appendEntry(
      ws,
      {
        entry_id: 'entry_42',
        event_type: 'session_end',
        prompt: 'Add screenshot preview modal cleanly',
        output: 'Modal wired',
        rating: 'worked',
        score: 80,
      },
      { redactor, clock }
    );

    // Must reject when confirmed !== true without touching disk
    await assert.rejects(
      () =>
        savePastedPngAttachment(
          ws,
          { entry_id: 'entry_42', pngData: makePngDataUrl(), confirmed: false },
          { clock }
        ),
      /Explicit user preview confirmation is required/
    );

    const mediaDir = getTelemetryPaths(ws).mediaDir;
    await assert.rejects(() => fs.access(mediaDir), { code: 'ENOENT' });

    // Confirmed #1 & #2
    const s1 = await savePastedPngAttachment(
      ws,
      { entry_id: 'entry_42', pngData: makePngDataUrl(12), confirmed: true },
      { clock }
    );
    const s2 = await savePastedPngAttachment(
      ws,
      { entry_id: 'entry_42', pngData: makePngDataUrl(16), confirmed: true },
      { clock }
    );

    assert.equal(s1.fileName, 'entry_42_1.png');
    assert.equal(s1.relativePath, '.vibelog/media/entry_42_1.png');
    assert.equal(s2.fileName, 'entry_42_2.png');
    assert.equal(s2.relativePath, '.vibelog/media/entry_42_2.png');

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].screenshot_paths, [
      '.vibelog/media/entry_42_1.png',
      '.vibelog/media/entry_42_2.png',
    ]);
    assert.equal(entries[0].prompt, 'Add screenshot preview modal cleanly');

    // Unknown entry_id must NOT leave orphan PNG in .vibelog/media/
    await assert.rejects(
      () =>
        savePastedPngAttachment(
          ws,
          { entry_id: 'missing_99', pngData: makePngDataUrl(), confirmed: true },
          { clock }
        ),
      /unknown entry_id/
    );

    // Concurrent pastes for the same entry_id must not overwrite each other
    const concurrentSaves = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        savePastedPngAttachment(
          ws,
          { entry_id: 'entry_42', pngData: makePngDataUrl(20 + idx), confirmed: true },
          { clock }
        )
      )
    );
    const savedNames = concurrentSaves.map((s) => s.fileName).sort();
    assert.deepEqual(savedNames, [
      'entry_42_3.png',
      'entry_42_4.png',
      'entry_42_5.png',
      'entry_42_6.png',
    ]);

    const filesInMedia = await fs.readdir(mediaDir);
    assert.deepEqual(filesInMedia.sort(), [
      'entry_42_1.png',
      'entry_42_2.png',
      'entry_42_3.png',
      'entry_42_4.png',
      'entry_42_5.png',
      'entry_42_6.png',
    ]);

    const entriesAfterConcurrent = await readEntries(ws);
    assert.equal(entriesAfterConcurrent[0].screenshot_paths.length, 6);
  } finally {
    await redactor.dispose();
    await removeTempDir(ws);
  }
});

test('dashboardHtml enforces strict CSP, zero unsafe-inline/network URLs, and escapes XSS in logs', async () => {
  const xss = '<script>alert(1)</script></script><img src=x onerror=alert(2)>';
  const analysis = analyzeEntries(
    [
      {
        entry_id: 'xss_entry',
        timestamp: '2026-11-28T22:15:00+05:30',
        ide: 'vscode',
        prompt: `Test ${xss}`,
        output: `Out ${xss}`,
        rating: 'failed',
        diagnostics: { errors_fixed: 0, errors_added: 1, error_codes_added: [xss] },
        tags: [xss],
        screenshot_paths: ['.vibelog/media/xss_entry_1.png'],
      },
    ],
    DEFAULT_CONFIG
  );
  const charts = renderAllCharts(analysis);
  const nonce = 'testNonce123';
  const cspSource = 'vscode-webview://panel-id';

  const expectedCsp = buildDashboardCsp(cspSource, nonce);
  assert.equal(
    expectedCsp,
    "default-src 'none'; connect-src 'none'; img-src vscode-webview://panel-id blob: data:; style-src 'nonce-testNonce123'; script-src 'nonce-testNonce123'"
  );

  const html = buildDashboardHtml({
    cspSource,
    nonce,
    analysis,
    charts,
    themeName: 'light-editorial',
    isTrusted: true,
    mediaUriMap: {
      '.vibelog/media/xss_entry_1.png': 'vscode-webview://panel-id/media/xss_entry_1.png',
    },
  });

  assert.ok(html.includes(escapeHtml(expectedCsp)));
  assert.equal(html.includes('unsafe-inline'), false);
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x onerror=alert(2)>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const withoutSvgNs = html
    .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
    .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
  assert.equal(/https?:\/\//i.test(withoutSvgNs), false);

  // Verify webviewPanel.js restricts localResourceRoots strictly to mediaDir
  const webviewSrc = await fs.readFile(
    path.join(__dirname, '..', 'src', 'vscode', 'webviewPanel.js'),
    'utf8'
  );
  assert.ok(webviewSrc.includes('localResourceRoots: [vscode.Uri.file(mediaDir)]'));
});
