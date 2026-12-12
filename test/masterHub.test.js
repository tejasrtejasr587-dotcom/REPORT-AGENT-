'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { computeSha256CspSource } = require('../src/core/dashboardHtml');
const { buildKnowledgeGraph } = require('../src/core/graphBuilder');
const { syncMasterHub } = require('../src/core/masterHub');
const { scanCompletedProject } = require('../src/core/projectScanner');
const { buildSearchIndex } = require('../src/core/searchEngine');

test('syncMasterHub blocks root writes when permission denied and supports Hidden .vibelog/ Only fallback', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-hub-perm-'));
  try {
    await fs.writeFile(path.join(ws, 'app.js'), 'const x = 1;\n', 'utf8');
    const xray = await scanCompletedProject({ workspaceRoot: ws });
    const graph = buildKnowledgeGraph({ projectXray: xray });

    // 1. Permission denied -> zero files created anywhere
    const denied = await syncMasterHub({
      workspaceRoot: ws,
      permissionGranted: false,
      useHiddenFallback: false,
      projectXray: xray,
      graph,
    });
    assert.equal(denied.written, false);
    assert.deepEqual(denied.writtenFiles, []);
    const rootEntriesAfterDeny = await fs.readdir(ws);
    assert.deepEqual(rootEntriesAfterDeny, ['app.js']);

    // 2. Hidden .vibelog/ fallback -> creates inside .vibelog/hub/ ONLY, zero root VIBELOG.html or vibelog-data/
    const hidden = await syncMasterHub({
      workspaceRoot: ws,
      permissionGranted: false,
      useHiddenFallback: true,
      projectXray: xray,
      graph,
    });
    assert.equal(hidden.written, true);
    assert.equal(hidden.location, 'hidden');
    const rootEntriesAfterHidden = await fs.readdir(ws);
    assert.equal(rootEntriesAfterHidden.includes('VIBELOG.html'), false);
    assert.equal(rootEntriesAfterHidden.includes('vibelog-data'), false);
    assert.ok(await fs.stat(path.join(ws, '.vibelog', 'hub', 'VIBELOG.html')));
    assert.ok(await fs.stat(path.join(ws, '.vibelog', 'hub', 'vibelog-data', 'graph.json')));
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('syncMasterHub writes VIBELOG.html with exact SHA-256 CSP, scrubs secrets fail-closed, blocks traversal, and leaves zero stray locks', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'vibelog-hub-root-'));
  try {
    await fs.writeFile(path.join(ws, 'index.js'), 'module.exports = {};\n', 'utf8');
    const xray = await scanCompletedProject({ workspaceRoot: ws });
    const graph = buildKnowledgeGraph({ projectXray: xray });
    const entries = [
      {
        entry_id: 'e-sec-1',
        timestamp: '2026-12-01T10:00:00+05:30',
        rating: 'worked',
        score: 80,
        summary: 'Configured client Bearer ghp_1234567890abcdefghijklmnop',
        prompt: 'Setup token ghp_1234567890abcdefghijklmnop safely',
      },
    ];
    const searchIndex = buildSearchIndex({ projectXray: xray, graph, entries });

    // Fail-closed test: throwing redactor stops write cleanly
    const badRedactor = {
      redactText: async () => {
        throw new Error('fail closed');
      },
    };
    await assert.rejects(
      () =>
        syncMasterHub({
          workspaceRoot: ws,
          permissionGranted: true,
          projectXray: xray,
          graph,
          entries,
          searchIndex,
          redactor: badRedactor,
        }),
      /fail closed/
    );

    const res = await syncMasterHub({
      workspaceRoot: ws,
      permissionGranted: true,
      projectXray: xray,
      graph,
      entries,
      searchIndex,
      config: {
        ui: { theme: 'obsidian-teal', customAccentHex: '', density: 'compact' },
        projectFolder: { enabled: true, folderName: '../../escape-attempt', generateHtmlDashboard: true },
      },
    });

    assert.equal(res.written, true);
    assert.equal(res.location, 'root');
    // Traversal folderName falls back safely to 'vibelog-data' inside ws
    assert.equal(path.dirname(res.dataDir), path.resolve(ws));
    assert.equal(path.basename(res.dataDir), 'vibelog-data');

    const rootFiles = await fs.readdir(ws);
    assert.ok(rootFiles.includes('VIBELOG.html'));
    assert.ok(rootFiles.includes('vibelog-data'));
    assert.equal(rootFiles.some((f) => f.endsWith('.lock') || f.startsWith('.hub-tmp-')), false);

    const dataFiles = await fs.readdir(path.join(ws, 'vibelog-data'));
    for (const expected of ['graph.json', 'GRAPH_REPORT.md', '00-Project-XRay.md', '01-Summary.md', '02-Journal.txt']) {
      assert.ok(dataFiles.includes(expected), `Missing ${expected}`);
    }
    assert.equal(dataFiles.some((f) => f.endsWith('.lock') || f.startsWith('.hub-tmp-')), false);

    const html = await fs.readFile(path.join(ws, 'VIBELOG.html'), 'utf8');
    const journal = await fs.readFile(path.join(ws, 'vibelog-data', '02-Journal.txt'), 'utf8');
    assert.equal(html.includes('ghp_1234567890'), false);
    assert.equal(journal.includes('ghp_1234567890'), false);

    // Verify exact SHA-256 CSP match and obsidian-teal palette tokens
    assert.ok(html.includes('#0B1220'));
    assert.ok(html.includes('#14F1D9'));
    const cspMetaMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i.exec(html);
    assert.ok(cspMetaMatch);
    const decodedCsp = cspMetaMatch[1].replace(/&#39;/g, "'");
    assert.ok(decodedCsp.includes("default-src 'none'"));
    assert.ok(decodedCsp.includes("connect-src 'none'"));
    const htmlOnly = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    assert.equal(/\son[a-z]+\s*=/i.test(htmlOnly), false);

    const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(html);
    const scriptMatches = Array.from(html.matchAll(/<script(?:[^>]*)>([\s\S]*?)<\/script>/gi));
    const execScript = scriptMatches.find((m) => !/type=["']application\/json["']/i.test(m[0]));
    assert.ok(styleMatch && execScript);

    const expectedStyleHash = computeSha256CspSource(styleMatch[1]);
    const expectedScriptHash = computeSha256CspSource(execScript[1]);
    assert.ok(decodedCsp.includes(expectedStyleHash));
    assert.ok(decodedCsp.includes(expectedScriptHash));
    new vm.Script(execScript[1]);

    const withoutSvg = html
      .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
      .replace(/xmlns=\\"http:\/\/www\.w3\.org\/2000\/svg\\"/g, '');
    assert.equal(/https?:\/\//i.test(withoutSvg), false);
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});
