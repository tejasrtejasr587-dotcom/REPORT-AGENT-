'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { scoreEntry } = require('../core/analyzer');
const { getGlobalStoreDir, resolveConfig } = require('../core/config');
const { parseGitNumstat, parseGitStatusPorcelain } = require('../core/git');
const { appendToNotepadMirror } = require('../core/notepadMirror');
const { createRedactor } = require('../core/redactor');
const {
  appendEntry,
  isSameStoreDir,
  mirrorTelemetryToStore,
  normalizeIde,
  normalizeModel,
} = require('../core/telemetry');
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
      category: {
        type: ['string', 'null'],
        enum: ['issue', 'upgrade', 'feature', 'setup', 'other', null],
        description: 'Optional category ("issue", "upgrade", "feature", "setup", or "other").',
      },
      summary: {
        type: ['string', 'null'],
        description: 'Optional 1-2 sentence plain-English summary of what was solved or upgraded (redacted fail-closed).',
      },
      steps: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional ordered list of concrete steps taken (each redacted fail-closed).',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional topic tags.',
      },
      active_file: { type: 'string', description: 'Optional workspace-relative file path.' },
      files_touched: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional workspace-relative files modified during this task.',
      },
      branch: {
        type: ['string', 'null'],
        description: 'Optional Git branch name (auto-detected from git if omitted).',
      },
      workspace_path: {
        type: ['string', 'null'],
        description:
          'Optional absolute directory path of the currently open project folder. Omit (or pass null) for standalone files to write directly to ~/.vibelog.',
      },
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
      chat_thread_id: {
        type: ['string', 'null'],
        description: 'Optional chat thread ID for grouping multi-chat sessions.',
      },
      chat_title: {
        type: ['string', 'null'],
        description: 'Optional human-readable title for the chat thread (redacted fail-closed).',
      },
      expected_outcome: {
        type: ['string', 'null'],
        description: 'Optional explicit expected outcome for Given/Expected/Got comparison (redacted fail-closed).',
      },
    },
  },
});

const execFileAsync = promisify(execFile);

async function collectQuickGitForMcp(cwd) {
  if (!cwd) return null;
  const runGitQuick = async (args) => {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        timeout: 2000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      });
      return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) };
    } catch {
      return { ok: false, stdout: '' };
    }
  };

  const inside = await runGitQuick(['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return null;
  }

  let branch = null;
  const brRes = await runGitQuick(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (brRes.ok && brRes.stdout.trim()) {
    branch = brRes.stdout.trim();
  } else {
    const sym = await runGitQuick(['symbolic-ref', '--short', 'HEAD']);
    if (sym.ok && sym.stdout.trim()) branch = sym.stdout.trim();
  }

  const [statusRes, diffRes] = await Promise.all([
    runGitQuick(['status', '--porcelain=v1', '-uall']),
    runGitQuick(['diff', '--numstat', 'HEAD']),
  ]);

  const parsedStatus = statusRes.ok
    ? parseGitStatusPorcelain(statusRes.stdout)
    : { changedFiles: [], untracked: [] };
  let numstat = diffRes.ok
    ? parseGitNumstat(diffRes.stdout)
    : { filesTouched: [], linesAdded: 0, linesRemoved: 0 };

  let files = Array.from(
    new Set([...(numstat.filesTouched || []), ...(parsedStatus.changedFiles || []), ...(parsedStatus.untracked || [])])
  );

  // If working tree is clean after commit, fall back cleanly to latest commit diff
  if (files.length === 0) {
    const showRes = await runGitQuick(['show', '--numstat', '--format=', 'HEAD']);
    if (showRes.ok) {
      const lastStat = parseGitNumstat(showRes.stdout);
      if ((lastStat.filesTouched || []).length > 0) {
        files = lastStat.filesTouched;
        numstat = lastStat;
      }
    }
  }

  return {
    branch,
    files_touched: files.slice(0, 60),
    lines_added: numstat.linesAdded || 0,
    lines_removed: numstat.linesRemoved || 0,
  };
}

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
 * Validates an optional MCP `workspace_path` argument: must be a non-empty
 * absolute directory path existing on disk without control/null characters.
 *
 * @param {unknown} rawPath
 * @returns {Promise<{ valid: boolean, value?: string, reason?: string }>}
 */
async function validateWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string') {
    return { valid: false, reason: 'workspace_path must be a string' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { valid: false, reason: 'workspace_path cannot be empty whitespace' };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { valid: false, reason: 'workspace_path contains invalid control characters' };
  }
  const isAbsWin = /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  const isAbsPosix = process.platform !== 'win32' && path.posix.isAbsolute(trimmed);
  if (!isAbsWin && !isAbsPosix) {
    return { valid: false, reason: 'workspace_path must be an absolute directory path' };
  }
  const resolvedPath = path.resolve(trimmed);
  let stat;
  try {
    stat = await fs.stat(resolvedPath);
  } catch {
    return { valid: false, reason: `workspace_path directory does not exist: ${resolvedPath}` };
  }
  if (!stat.isDirectory()) {
    return { valid: false, reason: `workspace_path is not a directory: ${resolvedPath}` };
  }
  return { valid: true, value: resolvedPath };
}

/**
 * Creates a newline-delimited JSON-RPC 2.0 MCP stdio server.
 * All diagnostics go strictly to `stderr`; `stdout` emits ONLY JSON-RPC frames.
 */
function createMcpServer({
  workspaceRoot = null,
  isTrusted = false,
  userSettings = {},
  globalStoreEnabled = false,
  globalStoreDir = null,
  clock = createClock(),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  redactor: injectedRedactor = null,
}) {
  const effectiveGlobalStoreDir = globalStoreDir ? path.resolve(globalStoreDir) : getGlobalStoreDir();
  const shouldMirrorGlobal = Boolean(
    globalStoreEnabled || (userSettings && userSettings.storage && userSettings.storage.globalStoreEnabled === true)
  );
  const defaultTargetRoot = workspaceRoot ? path.resolve(workspaceRoot) : effectiveGlobalStoreDir;

  const resolved = resolveConfig({
    workspaceRoot: defaultTargetRoot,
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
      let targetRoot = defaultTargetRoot;
      if (args.workspace_path !== undefined && args.workspace_path !== null && args.workspace_path !== '') {
        const pathCheck = await validateWorkspacePath(args.workspace_path);
        if (!pathCheck.valid) {
          writeResult(id, {
            isError: true,
            content: [{ type: 'text', text: `Invalid workspace_path: ${pathCheck.reason}` }],
          });
          return;
        }
        targetRoot = pathCheck.value;
      }

      const targetResolved = isSameStoreDir(targetRoot, defaultTargetRoot)
        ? resolved
        : resolveConfig({
            workspaceRoot: targetRoot,
            isTrusted: resolved.capabilities.trusted,
            userSettings,
          });
      const writingToGlobalDirect = isSameStoreDir(targetRoot, effectiveGlobalStoreDir);
      const workspaceName = writingToGlobalDirect ? 'standalone' : path.basename(targetRoot);

      const rating =
        args.rating === 'worked' || args.rating === 'partly' || args.rating === 'failed'
          ? args.rating
          : null;
      const scored = scoreEntry(
        { rating, diagnostics: { errors_fixed: 0, errors_added: 0 } },
        targetResolved.config.scoring,
        0
      );

      let autoGit = null;
      if (!writingToGlobalDirect && targetResolved.capabilities.trusted) {
        autoGit = await collectQuickGitForMcp(targetRoot).catch(() => null);
      }

      const explicitFiles = Array.isArray(args.files_touched)
        ? args.files_touched.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
        : [];
      const mergedFiles = Array.from(
        new Set([...explicitFiles, ...(autoGit?.files_touched || [])])
      );
      const resolvedBranch =
        typeof args.branch === 'string' && args.branch.trim()
          ? args.branch.trim()
          : autoGit?.branch || null;
      const resolvedActiveFile =
        typeof args.active_file === 'string' && args.active_file.trim()
          ? args.active_file.trim()
          : mergedFiles[0] || null;

      const saved = await appendEntry(
        targetRoot,
        {
          event_type: 'session_end',
          capture_source: 'mcp',
          ide: normalizeIde(args.ide ?? null),
          model: normalizeModel(args.model ?? null),
          workspace_name: workspaceName,
          active_file: resolvedActiveFile,
          language: typeof args.language === 'string' ? args.language : null,
          git:
            resolvedBranch || mergedFiles.length > 0 || autoGit
              ? {
                  branch: resolvedBranch,
                  files_touched: mergedFiles,
                  lines_added: autoGit?.lines_added ?? null,
                  lines_removed: autoGit?.lines_removed ?? null,
                }
              : undefined,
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
            vague: args.prompt.length < targetResolved.config.detectors.vaguePromptChars,
            retry: false,
          },
          tags: Array.isArray(args.tags) ? args.tags : [],
          category: args.category ?? null,
          summary: typeof args.summary === 'string' ? args.summary : null,
          steps: Array.isArray(args.steps) ? args.steps : [],
          chat_thread_id:
            typeof args.chat_thread_id === 'string' && args.chat_thread_id.trim()
              ? args.chat_thread_id.trim()
              : null,
          chat_title:
            typeof args.chat_title === 'string' && args.chat_title.trim()
              ? args.chat_title.trim()
              : null,
          expected_outcome:
            typeof args.expected_outcome === 'string' && args.expected_outcome.trim()
              ? args.expected_outcome.trim()
              : null,
        },
        { redactor, clock }
      );

      let globalMirrored = false;
      if (shouldMirrorGlobal && !writingToGlobalDirect) {
        try {
          const mirrorRes = await mirrorTelemetryToStore(effectiveGlobalStoreDir, saved);
          globalMirrored = Boolean(mirrorRes && mirrorRes.written);
        } catch (globalErr) {
          stderr.write(`[vibelog-mcp] global store mirror warning: ${globalErr.message}\n`);
        }
      }

      if (targetResolved.config.notepad?.filePath && targetResolved.capabilities.trusted) {
        try {
          await appendToNotepadMirror({
            filePath: targetResolved.config.notepad.filePath,
            entry: saved,
            eventType: 'session_end',
            redactor,
            clock,
          });
        } catch (mirrorErr) {
          stderr.write(`[vibelog-mcp] notepad mirror warning: ${mirrorErr.message}\n`);
        }
      }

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
              workspace_name: saved.workspace_name,
              workspace_path: targetRoot,
              global_mirrored: globalMirrored,
              lesson_version: saved.lesson_version,
              score: saved.score,
              category: saved.category,
              branch: resolvedBranch,
              files_touched: mergedFiles,
              chat_thread_id: saved.chat_thread_id || null,
              steps_count: Array.isArray(saved.steps) ? saved.steps.length : 0,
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
  let workspaceRootSpecified = false;
  let workspaceRoot = process.cwd();
  let mcpEnabled = process.env.VIBELOG_MCP_ENABLED === '1';
  let isTrusted = process.env.VIBELOG_WORKSPACE_TRUSTED === '1';
  let globalStoreEnabled = process.env.VIBELOG_GLOBAL_STORE === '1';
  let notepadFilePath = process.env.VIBELOG_NOTEPAD_FILE || '';
  let customPatterns = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspaceRoot = path.resolve(argv[i + 1]);
      workspaceRootSpecified = true;
      i += 1;
    } else if (arg === '--mcp-enabled') {
      mcpEnabled = true;
    } else if (arg === '--trusted') {
      isTrusted = true;
    } else if (arg === '--global-store') {
      globalStoreEnabled = true;
    } else if (arg === '--notepad-file' && argv[i + 1]) {
      notepadFilePath = argv[i + 1];
      i += 1;
    } else if (arg === '--custom-pattern' && argv[i + 1]) {
      customPatterns.push(argv[i + 1]);
      i += 1;
    }
  }

  if (!workspaceRootSpecified && globalStoreEnabled) {
    workspaceRoot = getGlobalStoreDir();
  }

  return {
    workspaceRoot,
    workspaceRootSpecified,
    isTrusted,
    globalStoreEnabled,
    userSettings: {
      capture: { mcpEnabled },
      ...(globalStoreEnabled ? { storage: { globalStoreEnabled: true } } : {}),
      ...(notepadFilePath ? { notepad: { filePath: notepadFilePath } } : {}),
      ...(customPatterns.length > 0 ? { redaction: { customPatterns } } : {}),
    },
  };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const server = createMcpServer({
    workspaceRoot: cli.workspaceRoot,
    isTrusted: cli.isTrusted,
    globalStoreEnabled: cli.globalStoreEnabled,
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
  validateWorkspacePath,
};
