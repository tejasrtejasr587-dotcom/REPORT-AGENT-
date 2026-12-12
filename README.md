
# VibeLog

Local-first AI coding telemetry, secret redaction, deterministic analytics, report export, and retrospective coaching extension for **VS Code** and **Antigravity IDE (Open VSX)** on Windows 11.

- **Zero external runtime dependencies** and **zero LLM calls**
- **Strict local-first storage**: `.vibelog/telemetry.jsonl` (authoritative append-only JSONL), `.vibelog/log.txt` (human-readable append-only mirror), `.vibelog/media/` (user-confirmed pasted PNGs), `.vibelog/exports/` (folder report bundles)
- **Windows 11 safe**: atomic `.write.lock` (`wx` + per-token stale-lock recovery), worker-isolated fail-closed regex redactor, strict Workspace Trust & CSP enforcement

## Commands

| Command ID | Title | Description |
| --- | --- | --- |
| `vibelog.startSession` | VibeLog: Start Session | Capture start git & diagnostic error snapshot and prompt |
| `vibelog.endSession` | VibeLog: End Session | Capture end snapshot, compute diagnostic multiset diff & score |
| `vibelog.analyzeWorkspace` | VibeLog: Analyze Telemetry | Run rolling 7-day, regression alert, Pareto, and heatmap analytics |
| `vibelog.openDashboard` | VibeLog: Open Analytics Dashboard | Open strict-CSP Webview with 6 SVG charts, `2x` PNG export, and Ctrl+V screenshot paste modal |
| `vibelog.exportBundle` | VibeLog: Export Report Bundle | Export `.vibelog/exports/<timestamp>/` (`report.md`, `telemetry.json`, formula-safe `telemetry.csv`, SVGs) |
| `vibelog.askCoach` | VibeLog: Ask Your Logs (Deterministic Coach) | Query 5 deterministic evidence-cited analytics questions |
| `vibelog.compoundLessons` | VibeLog: Compound Lessons (`LESSONS.md` & `AGENTS.md`) | Preview diff and (after explicit approval) update `.vibelog/LESSONS.md` & `AGENTS.md` managed block |
| `vibelog.configureMcp` | VibeLog: Configure Local MCP Server | Preview and (with explicit permission) configure local stdio MCP integration |
| `vibelog.migrateLegacy` | VibeLog: Migrate Legacy Log | Back up & idempotently import `.vibelog/log.txt` with deterministic `sha256` IDs |
| `vibelog.scanLegacySecrets` | VibeLog: Scan Legacy Log for Secrets | Read-only legacy secret scan and `.gitignore` proposal |
| `vibelog.validateConfig` | VibeLog: Validate Configuration | Validate precedence & schema bounds |
| `vibelog.proposeGitignore` | VibeLog: Add `.vibelog/` to `.gitignore` | Propose adding `.vibelog/` to `.gitignore` |

## Configuration & Workspace Trust

Precedence: **built-in defaults < user settings < `.vibelog/config.json`**.

- **Security Exception**: `vibelog.capture.mcpEnabled` and `vibelog.capture.autoCaptureEnabled` have `"scope": "application"` in `package.json` and are read strictly from **user settings** (`inspect(...).globalValue`). `.vibelog/config.json` and `.vscode/settings.json` cannot enable capture hooks.
- **Untrusted Workspaces**: `capabilities.untrustedWorkspaces.supported` is `"limited"`. In untrusted workspaces, VibeLog never loads `.vibelog/config.json`, never runs `git` or MCP hooks, and disables all workspace file writes.

## Local Stdio MCP Opt-In

1. Open User Settings and set `"vibelog.capture.mcpEnabled": true`.
2. Ensure the workspace is trusted.
3. Run `VibeLog: Configure Local MCP Server` to inspect the proposed JSON snippet/config change and approve explicitly, or invoke directly:
   ```powershell
   node src/mcp/server.js --workspace "C:\path\to\trusted-repo" --trusted --mcp-enabled
   ```
4. Every `vibelog_log_interaction` call runs fail-closed redaction and `.write.lock` serialization; unknown `ide` or `model` values remain `null`.

## Running & Testing on Windows 11

- **Run automated unit + E2E tests (`node:test`)**:
  ```powershell
  npm test
  ```
- **Launch Extension Host (VS Code `1.146.0+` / Antigravity IDE)**:
  1. Open this folder in VS Code or Antigravity IDE and press `F5` (Extension Development Host), or package/sideload via Open VSX/VSIX (`vsce package` / `ovsx`).
  2. Follow [docs/MANUAL_PNG_CHECKLIST.md](docs/MANUAL_PNG_CHECKLIST.md) inside the Extension Development Host to verify `2x` HiDPI PNG rendering, theme contrast, strict CSP (`connect-src 'none'`), and clipboard image paste preview confirmation.
