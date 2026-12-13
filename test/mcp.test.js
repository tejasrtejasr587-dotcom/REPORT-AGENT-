'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { getTelemetryPaths, readEntries } = require('../src/core/telemetry');
const {
  applyMcpConfigEdit,
  createMcpServer,
  previewMcpConfigEdit,
} = require('../src/mcp/server');
const { createFixedClock, createTempWorkspace, removeTempDir } = require('./helpers');

function collectLines(stream) {
  const lines = [];
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) lines.push(line);
    }
  });
  return lines;
}

test('MCP server enforces user-only mcpEnabled, Workspace Trust, and fail-closed redaction', async () => {
  const ws = await createTempWorkspace();
  const clock = createFixedClock('2026-11-29T08:50:00+05:30', 1000);

  try {
    // Attempt to sneak capture.mcpEnabled=true via .vibelog/config.json while userSettings=false
    await fs.mkdir(path.join(ws, '.vibelog'), { recursive: true });
    await fs.writeFile(
      path.join(ws, '.vibelog', 'config.json'),
      JSON.stringify({ capture: { mcpEnabled: true } }),
      'utf8'
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outLines = collectLines(stdout);
    const errChunks = [];
    stderr.on('data', (d) => errChunks.push(d.toString('utf8')));

    const server = createMcpServer({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: { capture: { mcpEnabled: false } },
      clock,
      stdin,
      stdout,
      stderr,
    });
    server.start();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'vibelog_log_interaction',
          arguments: { prompt: 'hi', output: 'done' },
        },
      })}\n`
    );
    await new Promise((r) => setTimeout(r, 40));
    await server.whenIdle();
    await server.shutdown();

    const resp = JSON.parse(outLines[0]);
    assert.equal(resp.result.isError, true);
    assert.ok(resp.result.content[0].text.includes('mcpEnabled'));
    assert.ok(errChunks.join('').includes('capture opt-ins cannot be set'));

    // Also test fail-closed ReDoS abort when custom pattern times out
    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    const outLines2 = collectLines(stdout2);

    const server2 = createMcpServer({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: {
        capture: { mcpEnabled: true },
        redaction: { customPatterns: ['^(a+)+$'], workerTimeoutMs: 50 },
      },
      clock,
      stdin: stdin2,
      stdout: stdout2,
      stderr: stderr2,
    });
    server2.start();

    stdin2.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'vibelog_log_interaction',
          arguments: { prompt: `${'a'.repeat(32)}!`, output: 'safe' },
        },
      })}\n`
    );
    await new Promise((r) => setTimeout(r, 150));
    await server2.whenIdle();
    await server2.shutdown();

    const resp2 = JSON.parse(outLines2[0]);
    assert.equal(resp2.result.isError, true);
    assert.ok(resp2.result.content[0].text.includes('Aborted fail-closed'));
    await assert.rejects(() => fs.access(getTelemetryPaths(ws).telemetryPath), { code: 'ENOENT' });
  } finally {
    await removeTempDir(ws);
  }
});

test('MCP external config preview preserves other servers and requires explicit approval', async () => {
  const ws = await createTempWorkspace();
  try {
    const mcpJsonPath = path.join(ws, '.vscode', 'mcp.json');
    await fs.mkdir(path.dirname(mcpJsonPath), { recursive: true });
    await fs.writeFile(
      mcpJsonPath,
      JSON.stringify({ mcpServers: { existingTool: { command: 'echo', args: ['hi'] } } }, null, 2),
      'utf8'
    );

    const preview = await previewMcpConfigEdit({
      targetConfigPath: mcpJsonPath,
      workspaceRoot: ws,
    });
    assert.equal(preview.changed, true);
    assert.ok(preview.nextText.includes('existingTool'));
    assert.ok(preview.nextText.includes('vibelog'));

    await assert.rejects(
      () => applyMcpConfigEdit(preview, { approved: false, isTrusted: true }),
      /Explicit user approval/
    );
    await assert.rejects(
      () => applyMcpConfigEdit(preview, { approved: true, isTrusted: false }),
      /untrusted/
    );

    await applyMcpConfigEdit(preview, { approved: true, isTrusted: true });
    const parsed = JSON.parse(await fs.readFile(mcpJsonPath, 'utf8'));
    assert.ok(parsed.mcpServers.existingTool);
    assert.ok(parsed.mcpServers.vibelog);
  } finally {
    await removeTempDir(ws);
  }
});

test('live spawned stdio MCP server round-trip redacts secrets, keeps stdout strictly JSON-RPC, and exits cleanly', async () => {
  const ws = await createTempWorkspace();
  try {
    const serverPath = path.join(__dirname, '..', 'src', 'mcp', 'server.js');
    const child = spawn(
      process.execPath,
      [serverPath, '--workspace', ws, '--trusted', '--mcp-enabled'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    const stdoutLines = [];
    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) stdoutLines.push(line);
      }
    });

    const stderrChunks = [];
    child.stderr.on('data', (d) => stderrChunks.push(d.toString('utf8')));

    const exitPromise = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'vibelog_log_interaction',
          arguments: {
            prompt: 'Configure token sk-proj-1234567890abcdef123456 safely',
            output: 'Done cleanly',
            rating: 'worked',
            ide: 'antigravity',
            model: null,
            active_file: 'src/mcp/server.js',
          },
        },
      })}\n`
    );

    // Wait briefly until all 3 JSON-RPC responses arrive on stdout, then close stdin to verify clean exit
    const deadline = Date.now() + 4000;
    while (stdoutLines.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    child.stdin.end();

    const exitRes = await exitPromise;
    assert.equal(exitRes.code, 0, `Expected clean exit 0, stderr=${stderrChunks.join('')}`);
    assert.equal(stdoutLines.length, 3);

    // Every stdout line must be valid JSON-RPC
    const parsedResponses = stdoutLines.map((l) => JSON.parse(l));
    assert.equal(parsedResponses[0].id, 1);
    assert.equal(parsedResponses[0].result.serverInfo.name, 'vibelog-mcp');
    assert.equal(parsedResponses[1].id, 2);
    assert.equal(parsedResponses[1].result.tools[0].name, 'vibelog_log_interaction');
    assert.equal(parsedResponses[2].id, 3);
    assert.equal(parsedResponses[2].result.isError, false);

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].ide, 'antigravity');
    assert.equal(entries[0].model, null);
    assert.equal(entries[0].prompt.includes('sk-proj-'), false);
    assert.ok(entries[0].prompt.includes('[REDACTED:API_KEY]'));
  } finally {
    await removeTempDir(ws);
  }
});

test('MCP server supports optional chat_thread_id, chat_title, and expected_outcome with fail-closed redaction', async () => {
  const ws = await createTempWorkspace();
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outLines = collectLines(stdout);

    const server = createMcpServer({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: { capture: { mcpEnabled: true } },
      stdin,
      stdout,
      stderr,
    });
    server.start();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'vibelog_log_interaction',
          arguments: {
            prompt: 'Refactor src/auth.js strictly',
            output: 'Done cleanly',
            rating: 'worked',
            chat_thread_id: 'mcp-thread-42',
            chat_title: 'Auth refactor with sk-proj-1234567890abcdef123456',
            expected_outcome: 'Keep token sk-proj-1234567890abcdef123456 scrubbed and tests green',
          },
        },
      })}\n`
    );
    await new Promise((r) => setTimeout(r, 40));
    await server.whenIdle();
    await server.shutdown();

    const resp = JSON.parse(outLines[0]);
    assert.equal(resp.result.isError, false);
    const payload = JSON.parse(resp.result.content[0].text);
    assert.equal(payload.chat_thread_id, 'mcp-thread-42');

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].chat_thread_id, 'mcp-thread-42');
    assert.equal(entries[0].chat_title.includes('sk-proj-'), false);
    assert.ok(entries[0].chat_title.includes('[REDACTED:API_KEY]'));
    assert.equal(entries[0].expected_outcome.includes('sk-proj-'), false);
    assert.ok(entries[0].expected_outcome.includes('[REDACTED:API_KEY]'));
  } finally {
    await removeTempDir(ws);
  }
});

test('MCP server auto-captures git branch, files_touched, and lines diff in trusted Git repos', async () => {
  const { execFileSync } = require('node:child_process');
  const ws = await createTempWorkspace();
  try {
    execFileSync('git', ['init'], { cwd: ws, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@vibelog.local'], { cwd: ws, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'VibeLog Test'], { cwd: ws, windowsHide: true });
    await fs.writeFile(path.join(ws, 'init.js'), 'const a = 1;\n', 'utf8');
    execFileSync('git', ['add', 'init.js'], { cwd: ws, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: ws, windowsHide: true });

    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.writeFile(path.join(ws, 'src', 'feature.js'), 'module.exports = { ok: true };\n', 'utf8');

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const outLines = collectLines(stdout);

    const server = createMcpServer({
      workspaceRoot: ws,
      isTrusted: true,
      userSettings: { capture: { mcpEnabled: true } },
      stdin,
      stdout,
      stderr,
    });
    server.start();

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'vibelog_log_interaction',
          arguments: {
            prompt: 'Implement src/feature.js cleanly',
            output: 'Added src/feature.js cleanly',
            rating: 'worked',
          },
        },
      })}\n`
    );
    await new Promise((r) => setTimeout(r, 80));
    await server.whenIdle();
    await server.shutdown();

    const resp = JSON.parse(outLines[0]);
    assert.equal(resp.result.isError, false);
    const payload = JSON.parse(resp.result.content[0].text);
    assert.ok(payload.branch);
    assert.ok(Array.isArray(payload.files_touched) && payload.files_touched.includes('src/feature.js'));

    const entries = await readEntries(ws);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].git.branch, payload.branch);
    assert.ok(entries[0].git.files_touched.includes('src/feature.js'));
    assert.equal(entries[0].active_file, 'src/feature.js');
  } finally {
    await removeTempDir(ws);
  }
});
