'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { scoreEntry } = require('../core/analyzer');
const { resolveConfig } = require('../core/config');
const { createRedactor } = require('../core/redactor');
const { appendEntry, normalizeIde, normalizeModel } = require('../core/telemetry');
const { createClock } = require('../core/time');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = Object.freeze({
  name: 'vibelog-mcp',
  version: '0.1.0',
});

const VIBELOG_TOOL_SCHEMA = Object.freeze({
  name: 'vibelog_log_interaction',
  description:
    'Log a redacted AI coding interaction into local .vibelog/telemetry.jsonl and .vibelog/log.txt (requires trusted workspace and user-scoped vibelog.capture.mcpEnabled=true).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['prompt', 'output'],
    properties: {
      prompt: { type: 'string', description: 'Prompt text sent to the model (redacted fail-closed).' },
      output: { type: 'string', description: 'Model response or outcome summary (redacted fail-closed).' },
      rating: {
        type: 'string',
        enum: ['worked', 'partly', 'failed'],
        description: 'Optional outcome rating.',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional topic tags.',
      },
      active_file: { type: 'string', description: 'Optional workspace-relative file path.' },
      language: { type: 'string', description: 'Optional language identifier.' },
      ide: {
        type: ['string', 'null'],
        description: 'IDE identifier ("vscode", "antigravity", or null when unknown).',
      },
      model: {
        type: ['string', 'null'],
        description: 'Model identifier or null when unknown (never guessed).',
      },
      duration_sec: { type: 'number', minimum: 0 },
    },
  },
});

function buildMcpClientConfigSnippet(workspaceRoot, serverScriptPath = path.join(__dirname, 'server.js')) {
  return {
    mcpServers: {
      vibelog: {
        command: 'node',
        args: [serverScriptPath, '--workspace', workspaceRoot],
      },
    },
  };
}

/**
 * Generates a preview of proposed MCP configuration edits without touching disk.
 * Caller MUST obtain explicit user approval before calling `applyMcpConfigFile`.
 */
async function previewMcpConfigEdit({ targetConfigPath, workspaceRoot, serverScriptPath }) {
  let currentText = null;
  let currentJson = {};
  try {
    currentText = await fs.readFile(targetConfigPath, 'utf8');
    currentJson = JSON.parse(currentText);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      throw new Error(`Cannot safely update ${targetConfigPath}: ${err.message}`);
    }
  }

  const nextJson =
    currentJson && typeof currentJson === 'object' && !Array.isArray(currentJson)
      ? { ...currentJson }
      : {};
  const existingServers =
    nextJson.mcpServers && typeof nextJson.mcpServers === 'object' && !Array.isArray(nextJson.mcpServers)
      ? { ...nextJson.mcpServers }
      : {};

  existingServers.vibelog = buildMcpClientConfigSnippet(workspaceRoot, serverScriptPath).mcpServers.vibelog;
  nextJson.mcpServers = existingServers;

  const nextText = `${JSON.stringify(nextJson, null, 2)}\n`;
  return {
    targetConfigPath,
    currentText,
    nextText,
    changed: currentText !== nextText,
  };
}

async function applyMcpConfigEdit(preview, { approved, isTrusted }) {
  if (isTrusted !== true) {
    throw new Error('Cannot write MCP configuration in an untrusted workspace');
  }
  if (approved !== true) {
    throw new Error('Explicit user approval is required before modifying any MCP configuration file');
  }
  await fs.mkdir(path.dirname(preview.targetConfigPath), { recursive: true });
  await fs.writeFile(preview.targetConfigPath, preview.nextText, 'utf8');
  return { written: true, targetConfigPath: preview.targetConfigPath };
}

/**
 * Creates a newline-delimited JSON-RPC 2.0 MCP stdio server.
 * All diagnostics go strictly to `stderr`; `stdout` emits ONLY JSON-RPC frames.
 */
function createMcpServer({
  workspaceRoot,
  isTrusted = false,
  userSettings = {},
  clock = createClock(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  redactor: injectedRedactor = null,
}) {
  const resolved = resolveConfig({
    workspaceRoot,
    isTrusted,
    userSettings,
  });

  for (const w of resolved.warnings) {
    stderr.write(`[vibelog-mcp] config warning: ${w}\n`);
  }

  const redactor =
    injectedRedactor ||
    createRedactor({
      customPatterns: resolved.config.redaction.customPatterns,
      workerTimeoutMs: resolved.config.redaction.workerTimeoutMs,
    });

  let closed = false;
  let buffer = '';
  let processing = Promise.resolve();

  function writeJsonRpc(obj) {
    if (!closed) {
      stdout.write(`${JSON.stringify(obj)}\n`);
    }
  }

  function writeResult(id, result) {
    writeJsonRpc({ jsonrpc: '2.0', id, result });
  }

  function writeError(id, code, message) {
    writeJsonRpc({ jsonrpc: '2.0', id, error: { code, message } });
  }

  async function handleToolCall(id, params) {
    const toolName = params && params.name;
    const args = (params && params.arguments) || {};

    if (toolName !== VIBELOG_TOOL_SCHEMA.name) {
      writeError(id, -32601, `Unknown tool: ${toolName}`);
      return;
    }

    if (!resolved.capabilities.trusted) {
      writeResult(id, {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Refused: Workspace is untrusted. VibeLog MCP writes require a trusted workspace.',
          },
        ],
      });
      return;
    }

    if (!resolved.capabilities.canRunMcpHooks) {
      writeResult(id, {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Refused: vibelog.capture.mcpEnabled must be enabled in user settings (never workspace config).',
          },
        ],
      });
      return;
    }

    if (typeof args.prompt !== 'string' || typeof args.output !== 'string') {
      writeError(id, -32602, 'Invalid arguments: prompt and output must be strings');
      return;
    }

    try {
      const rating =
        args.rating === 'worked' || args.rating === 'partly' || args.rating === 'failed'
          ? args.rating
          : null;
      const scored = scoreEntry(
        { rating, diagnostics: { errors_fixed: 0, errors_added: 0 } },
        resolved.config.scoring,
        0
      );

      const saved = await appendEntry(
        workspaceRoot,
        {
          event_type: 'session_end',
          capture_source: 'mcp',
          ide: normalizeIde(args.ide ?? null),
          model: normalizeModel(args.model ?? null),
          workspace_name: path.basename(workspaceRoot),
          active_file: typeof args.active_file === 'string' ? args.active_file : null,
          language: typeof args.language === 'string' ? args.language : null,
          duration_sec:
            typeof args.duration_sec === 'number' && Number.isFinite(args.duration_sec)
              ? args.duration_sec
              : null,
          prompt: args.prompt,
          output: args.output,
          rating,
          score: scored.score,
          score_breakdown: scored.score_breakdown,
          flags: {
            vague: args.prompt.length < resolved.config.detectors.vaguePromptChars,
            retry: false,
          },
          tags: Array.isArray(args.tags) ? args.tags : [],
        },
        { redactor, clock }
      );

      writeResult(id, {
        isError: false,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              entry_id: saved.entry_id,
              timestamp: saved.timestamp,
              ide: saved.ide,
              model: saved.model,
              lesson_version: saved.lesson_version,
              score: saved.score,
            }),
          },
        ],
      });
    } catch (err) {
      stderr.write(`[vibelog-mcp] write aborted: ${err.message}\n`);
      writeResult(id, {
        isError: true,
        content: [{ type: 'text', text: `Aborted fail-closed: ${err.message}` }],
      });
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = msg.method;

    if (method === 'notifications/initialized') {
      return;
    }

    if (!hasId) {
      return;
    }

    if (method === 'initialize') {
      writeResult(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    } else if (method === 'ping') {
      writeResult(msg.id, {});
    } else if (method === 'tools/list') {
      writeResult(msg.id, { tools: [VIBELOG_TOOL_SCHEMA] });
    } else if (method === 'tools/call') {
      await handleToolCall(msg.id, msg.params);
    } else {
      writeError(msg.id, -32601, `Method not found: ${method}`);
    }
  }

  function onData(chunk) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        stderr.write(`[vibelog-mcp] JSON parse error: ${err.message}\n`);
        writeError(null, -32700, `Parse error: ${err.message}`);
        continue;
      }

      processing = processing
        .then(() => handleMessage(parsed))
        .catch((err) => {
          stderr.write(`[vibelog-mcp] internal error: ${err.message}\n`);
          if (parsed && parsed.id !== undefined) {
            writeError(parsed.id, -32603, err.message);
          }
        });
    }
  }

  async function shutdown() {
    if (closed) return;
    closed = true;
    stdin.off('data', onData);
    await processing.catch(() => {});
    if (!injectedRedactor) {
      await redactor.dispose().catch(() => {});
    }
  }

  function start() {
    if (typeof stdin.setEncoding === 'function') {
      stdin.setEncoding('utf8');
    }
    stdin.on('data', onData);
  }

  return {
    resolved,
    start,
    shutdown,
    whenIdle: () => processing,
  };
}

function parseCliArgs(argv) {
  let workspaceRoot = process.cwd();
  let mcpEnabled = process.env.VIBELOG_MCP_ENABLED === '1';
  let isTrusted = process.env.VIBELOG_WORKSPACE_TRUSTED === '1';
  let customPatterns = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspaceRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--mcp-enabled') {
      mcpEnabled = true;
    } else if (arg === '--trusted') {
      isTrusted = true;
    } else if (arg === '--custom-pattern' && argv[i + 1]) {
      customPatterns.push(argv[i + 1]);
      i += 1;
    }
  }

  return {
    workspaceRoot,
    isTrusted,
    userSettings: {
      capture: { mcpEnabled },
      ...(customPatterns.length > 0 ? { redaction: { customPatterns } } : {}),
    },
  };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const server = createMcpServer({
    workspaceRoot: cli.workspaceRoot,
    isTrusted: cli.isTrusted,
    userSettings: cli.userSettings,
  });

  let exiting = false;
  const handleExit = async () => {
    if (exiting) return;
    exiting = true;
    await server.shutdown();
    process.exit(0);
  };

  process.stdin.on('end', () => {
    handleExit().catch(() => process.exit(1));
  });
  process.stdin.on('close', () => {
    handleExit().catch(() => process.exit(1));
  });
  process.on('SIGINT', () => {
    handleExit().catch(() => process.exit(1));
  });
  process.on('SIGTERM', () => {
    handleExit().catch(() => process.exit(1));
  });

  server.start();
}

module.exports = {
  PROTOCOL_VERSION,
  SERVER_INFO,
  VIBELOG_TOOL_SCHEMA,
  applyMcpConfigEdit,
  buildMcpClientConfigSnippet,
  createMcpServer,
  parseCliArgs,
  previewMcpConfigEdit,
};
