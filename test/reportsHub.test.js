'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  getDefaultVisibleReportsDir,
  resolveConfig,
} = require('../src/core/config');
const {
  buildVisibleReportFileName,
  readReportsIndex,
  resolveVisibleReportsDir,
  saveReportToVisibleHub,
} = require('../src/core/reportsHub');
const { createFixedClock } = require('./helpers');

test('reports.visibleDir resolves default Desktop folder and enforces application scope against workspace overrides', () => {
  const fakeHome = path.join(os.tmpdir(), 'vibelog-home-test');
  const defaultDir = getDefaultVisibleReportsDir(fakeHome);
  assert.equal(defaultDir, path.join(path.resolve(fakeHome), 'Desktop', 'VibeLog-Reports'));
  assert.equal(resolveVisibleReportsDir({}, fakeHome), defaultDir);

  const customDir = path.join(fakeHome, 'CustomReports');
  const resolved = resolveConfig({
    isTrusted: true,
    userSettings: {
      reports: { visibleDir: customDir, autoOpenToast: false },
    },
    workspaceConfig: {
      reports: { visibleDir: path.join(fakeHome, 'EvilWorkspaceDir'), autoOpenToast: true },
    },
  });

  assert.equal(resolved.config.reports.visibleDir, path.normalize(customDir));
  assert.equal(resolved.config.reports.autoOpenToast, false);
  assert.ok(resolved.warnings.some((w) => w.includes('reports settings cannot be set')));
});

test('saveReportToVisibleHub writes clean filenames, handles collisions, redacts secrets, and leaves zero stray locks', async () => {
  const visibleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-visible-hub-'));
  const clock = createFixedClock('2026-12-13T10:30:00+05:30', 1000);
  try {
    const fileName = buildVisibleReportFileName({
      projectName: 'My/Secret:App*',
      type: 'markdown',
      dateKey: '2026-12-13',
    });
    assert.equal(fileName, '2026-12-13_My-Secret-App_Report.md');

    await assert.rejects(
      () =>
        saveReportToVisibleHub({
          visibleDir,
          projectName: 'Demo',
          type: 'markdown',
          content: 'Secret ghp_1234567890abcdefghijklmnop',
          redactor: {
            redactText: async () => {
              throw new Error('redactor unavailable');
            },
          },
          clock,
        }),
      /redactor unavailable/
    );

    const first = await saveReportToVisibleHub({
      visibleDir,
      projectName: 'Demo App',
      type: 'markdown',
      content: '# Report\nToken: ghp_1234567890abcdefghijklmnop\n',
      clock,
    });
    assert.equal(first.saved, true);
    assert.equal(first.record.fileName, '2026-12-13_Demo-App_Report.md');

    const mdContent = await fs.readFile(first.record.filePath, 'utf8');
    assert.equal(mdContent.includes('ghp_1234567890'), false);

    // Same-day collision appends -2
    const second = await saveReportToVisibleHub({
      visibleDir,
      projectName: 'Demo App',
      type: 'markdown',
      content: '# Report 2\n',
      clock,
    });
    assert.equal(second.record.fileName, '2026-12-13_Demo-App_Report-2.md');

    // Binary .pptx buffer write
    const deck = await saveReportToVisibleHub({
      visibleDir,
      projectName: 'Demo App',
      type: 'pptx',
      content: Buffer.from('PK\x03\x04fake-pptx-bytes'),
      clock,
    });
    assert.equal(deck.record.fileName, '2026-12-13_Demo-App_Deck.pptx');

    const idx = await readReportsIndex(visibleDir);
    assert.equal(idx.reports.length, 3);
    assert.equal(idx.reports[0].fileName, '2026-12-13_Demo-App_Deck.pptx');

    const dirFiles = await fs.readdir(visibleDir);
    assert.equal(dirFiles.some((f) => f.endsWith('.lock') || f.startsWith('.tmp-report-')), false);

    // UNC and relative path traversal rejected
    await assert.rejects(
      () =>
        saveReportToVisibleHub({
          visibleDir: '\\\\evil-server\\share',
          projectName: 'Demo',
          type: 'markdown',
          content: 'hi',
        }),
      /UNC\/relative paths rejected/i
    );

    // Buffer-wrapped markdown still runs fail-closed redaction
    const bufMd = await saveReportToVisibleHub({
      visibleDir,
      projectName: 'Demo App',
      type: 'html',
      content: Buffer.from('<p>ghp_1234567890abcdefghijklmnop</p>', 'utf8'),
      clock,
    });
    const savedHtml = await fs.readFile(bufMd.record.filePath, 'utf8');
    assert.equal(savedHtml.includes('ghp_1234567890'), false);
  } finally {
    await fs.rm(visibleDir, { recursive: true, force: true });
  }
});
