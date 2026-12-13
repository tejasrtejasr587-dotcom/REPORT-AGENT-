'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  buildCopyPasteReport,
  computeCrc32,
  exportPresentationPptx,
  sanitizeXmlText,
} = require('../src/core/presentationExport');

function parseZipEntriesAndInflate(zipBuf) {
  // Locate EOCD
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'Missing EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const files = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50);
    const crc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50);
    const lhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = zlib.inflateRawSync(compData);
    assert.equal(raw.length, uncompSize);
    assert.equal(computeCrc32(raw), crc);
    files.set(name, raw.toString('utf8'));

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

test('buildCopyPasteReport returns redacted markdown, plainText, 8-slide pptOutline, and htmlFragment', async () => {
  const report = await buildCopyPasteReport({
    entries: [
      {
        entry_id: 'r-1',
        timestamp: '2026-12-01T10:00:00Z',
        rating: 'failed',
        score: 20,
        summary: 'Failed auth with secret Bearer sk-live-secret1234567890abcdef',
      },
    ],
    projectXray: { projectName: 'report-app', projectType: 'node-package', totalFiles: 8, techStack: ['Node.js'] },
    organizedChats: { totalThreads: 1, resolvedCount: 0, stuckCount: 1, threads: [{ title: 'Auth Thread', status: 'stuck', entryCount: 1 }] },
    gapReport: { totalGaps: 1, criticalCount: 1, gaps: [{ rootCauseCategory: 'AI_ERROR_REGRESSION', file: 'auth.js', expected: 'Pass tests', got: 'Failed', rootCause: 'Bad secret sk-live-secret1234567890abcdef' }] },
  });

  for (const key of ['markdown', 'plainText', 'pptOutline', 'htmlFragment']) {
    assert.ok(typeof report[key] === 'string' && report[key].length > 50, `Missing ${key}`);
    assert.equal(report[key].includes('sk-live-secret'), false, `Secret leaked in ${key}`);
  }
  assert.ok(report.pptOutline.includes('Slide 1:'));
  assert.ok(report.pptOutline.includes('Slide 8:'));
  assert.ok(report.pptOutline.includes('Speaker Notes:'));
  assert.equal(/https?:\/\//i.test(report.htmlFragment), false);
});

test('exportPresentationPptx builds valid OOXML ZIP archive verified by zlib.inflateRawSync, applies theme colors, and enforces trust & redaction', async () => {
  assert.equal(sanitizeXmlText('Hello\x00\x07 <world> & "team"'), 'Hello &lt;world&gt; &amp; &quot;team&quot;');

  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-pptx-'));
  try {
    await assert.rejects(
      () => exportPresentationPptx({ workspaceRoot: ws, isTrusted: false }),
      /untrusted/i
    );

    await assert.rejects(
      () => exportPresentationPptx({ workspaceRoot: ws, isTrusted: true, outputPath: '../escape.pptx' }),
      /escapes target directory/i
    );

    await assert.rejects(
      () =>
        exportPresentationPptx({
          workspaceRoot: ws,
          isTrusted: true,
          redactor: { redactText: async () => { throw new Error('redactor failed'); } },
        }),
      /redactor failed/
    );

    const out = await exportPresentationPptx({
      workspaceRoot: ws,
      isTrusted: true,
      config: { ui: { theme: 'obsidian-teal' } },
      projectXray: {
        projectName: 'control\x00-char & Demo\x08',
        projectType: 'vscode-extension',
        totalFiles: 10,
        techStack: ['Node.js', 'CommonJS'],
      },
      entries: [
        {
          entry_id: 'p-1',
          timestamp: '2026-12-01T10:00:00Z',
          rating: 'worked',
          score: 85,
          summary: 'Clean token ghp_1234567890abcdefghijklmnop refactor',
        },
      ],
    });

    assert.equal(out.written, true);
    assert.equal(out.slideCount, 8);
    assert.equal(out.themeId, 'obsidian-teal');

    const pptxBytes = await fs.readFile(out.outputPath);
    assert.equal(pptxBytes.readUInt32LE(0), 0x04034b50); // ZIP PK magic

    const zipMap = parseZipEntriesAndInflate(pptxBytes);
    for (const part of [
      '[Content_Types].xml',
      '_rels/.rels',
      'ppt/presentation.xml',
      'ppt/_rels/presentation.xml.rels',
      'ppt/slideMasters/slideMaster1.xml',
      'ppt/slideLayouts/slideLayout1.xml',
      'ppt/theme/theme1.xml',
      'ppt/slides/slide1.xml',
      'ppt/slides/slide8.xml',
      'ppt/slides/_rels/slide1.xml.rels',
    ]) {
      assert.ok(zipMap.has(part), `Missing OOXML part: ${part}`);
    }

    assert.ok(zipMap.get('ppt/theme/theme1.xml').includes('14F1D9'));
    const slide1 = zipMap.get('ppt/slides/slide1.xml');
    assert.ok(slide1.includes('control-char &amp; Demo'));
    assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(slide1), false);
    for (const content of zipMap.values()) {
      assert.equal(content.includes('ghp_1234567890'), false);
    }
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});
