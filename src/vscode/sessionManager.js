'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { analyzeEntries, jaccardSimilarity, scoreEntry, tokenizeForRetry } = require('../core/analyzer');
const { diffDiagnosticSnapshots, normalizeRelativePath } = require('../core/diagnostics');
const { appendEntry, readEntries } = require('../core/telemetry');
const { createClock, parseIsoWithOffset } = require('../core/time');

const ACTIVE_SESSION_KEY = 'vibelog.activeSession';

async function detectActiveLessonVersion(workspaceRoot) {
  if (!workspaceRoot) return null;
  const lessonsPath = path.join(workspaceRoot, '.vibelog', 'LESSONS.md');
  try {
    const stat = await fs.stat(lessonsPath);
    return `lessons_${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

/**
 * Manages explicit Start Session / End Session lifecycle with git + diagnostics
 * snapshots at both boundaries and pure core scoring on completion.
 */
function createSessionManager({
  workspaceState,
  redactor,
  clock = createClock(),
  captureGitStart,
  captureGitEnd,
  collectDiagnosticsSnapshot,
  detectIde,
}) {
  async function startSession({
    workspaceRoot,
    workspaceName,
    isTrusted,
    prompt,
    tags = [],
    model = null,
    activeFile = null,
    language = null,
  }) {
    if (!isTrusted) {
      throw new Error('Cannot start VibeLog session in an untrusted workspace');
    }

    const entryId = `vl_${crypto.randomUUID()}`;
    const sessionId = `sess_${crypto.randomUUID()}`;
    const startedAt = clock.nowIso();

    const [gitStart, diagBefore, lessonVersion] = await Promise.all([
      captureGitStart(workspaceRoot, { isTrusted }),
      Promise.resolve(collectDiagnosticsSnapshot(workspaceRoot)),
      detectActiveLessonVersion(workspaceRoot),
    ]);

    const normalizedActiveFile = activeFile
      ? normalizeRelativePath(activeFile, workspaceRoot)
      : null;

    const record = await appendEntry(
      workspaceRoot,
      {
        entry_id: entryId,
        event_type: 'session_start',
        timestamp: startedAt,
        event_timestamp: startedAt,
        session_id: sessionId,
        ide: detectIde(),
        model: model && model.trim() ? model.trim() : null,
        workspace_name: workspaceName || path.basename(workspaceRoot),
        active_file: normalizedActiveFile,
        language,
        capture_source: 'session',
        git: gitStart,
        diagnostics: {
          before: diagBefore,
          after: [],
          errors_fixed: 0,
          errors_added: 0,
          error_codes_added: [],
        },
        prompt: prompt || '',
        output: null,
        tags,
        lesson_version: lessonVersion,
      },
      { redactor, clock }
    );

    const activeState = {
      entry_id: entryId,
      session_id: sessionId,
      started_at: startedAt,
      gitStart,
      diagBefore,
      prompt: record.prompt,
      tags: record.tags,
      ide: record.ide,
      model: record.model,
      workspace_name: record.workspace_name,
      active_file: record.active_file,
      language: record.language,
      lesson_version: lessonVersion,
    };

    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, activeState);
    }
    return activeState;
  }

  async function endSession({
    workspaceRoot,
    isTrusted,
    config,
    output = '',
    rating = null,
    tags = null,
  }) {
    if (!isTrusted) {
      throw new Error('Cannot end VibeLog session in an untrusted workspace');
    }

    const active = workspaceState ? workspaceState.get(ACTIVE_SESSION_KEY, null) : null;
    if (!active) {
      throw new Error('No active VibeLog session found. Run "VibeLog: Start Session" first.');
    }

    const endedAt = clock.nowIso();
    const startParsed = parseIsoWithOffset(active.started_at);
    const endParsed = parseIsoWithOffset(endedAt);
    const durationSec =
      startParsed && endParsed
        ? Math.max(0, Math.round((endParsed.epochMs - startParsed.epochMs) / 1000))
        : null;

    const [gitEnd, diagAfter, existingEntries] = await Promise.all([
      captureGitEnd(workspaceRoot, active.gitStart, { isTrusted }),
      Promise.resolve(collectDiagnosticsSnapshot(workspaceRoot)),
      readEntries(workspaceRoot),
    ]);

    const diagDiff = diffDiagnosticSnapshots(active.diagBefore, diagAfter, workspaceRoot);

    // Determine retry chain against the most recent prior entry (excluding current session)
    const priorEntries = existingEntries
      .filter((e) => e.entry_id !== active.entry_id)
      .sort((a, b) => {
        const pa = parseIsoWithOffset(a.timestamp || '')?.epochMs ?? 0;
        const pb = parseIsoWithOffset(b.timestamp || '')?.epochMs ?? 0;
        return pa - pb;
      });

    let retriesCount = 0;
    let isRetry = false;
    let retryChainId = null;

    if (priorEntries.length > 0 && endParsed) {
      const priorAnalysis = analyzeEntries(priorEntries, config);
      const last = priorAnalysis.entries[priorAnalysis.entries.length - 1];
      const lastParsed = parseIsoWithOffset(last.timestamp || '');
      const windowMs = (config?.detectors?.retryWindowMinutes ?? 30) * 60_000;
      if (lastParsed && endParsed.epochMs - lastParsed.epochMs <= windowMs && endParsed.epochMs >= lastParsed.epochMs) {
        const prefixChars = config?.detectors?.retryPrefixChars ?? 2000;
        const sim = jaccardSimilarity(
          tokenizeForRetry(active.prompt || '', prefixChars),
          tokenizeForRetry(last.prompt || '', prefixChars)
        );
        if (sim >= (config?.detectors?.retryJaccardThreshold ?? 0.7)) {
          isRetry = true;
          let prevRetries = 0;
          for (let k = priorAnalysis.entries.length - 1; k >= 0; k -= 1) {
            if (priorAnalysis.entries[k].flags?.retry) {
              prevRetries += 1;
            } else {
              break;
            }
          }
          retriesCount = prevRetries + 1;
          retryChainId = last.retry_chain_id || `chain_${last.entry_id}`;
        }
      }
    }

    const isVague = (active.prompt || '').length < (config?.detectors?.vaguePromptChars ?? 30);
    const scored = scoreEntry(
      { rating, diagnostics: diagDiff },
      config.scoring,
      retriesCount
    );

    const completed = await appendEntry(
      workspaceRoot,
      {
        entry_id: active.entry_id,
        event_type: 'session_end',
        timestamp: endedAt,
        event_timestamp: endedAt,
        duration_sec: durationSec,
        session_id: active.session_id,
        retry_chain_id: retryChainId,
        ide: active.ide,
        model: active.model,
        workspace_name: active.workspace_name,
        active_file: active.active_file,
        language: active.language,
        capture_source: 'session',
        git: gitEnd,
        diagnostics: diagDiff,
        output,
        rating,
        score: scored.score,
        score_breakdown: scored.score_breakdown,
        flags: { vague: isVague, retry: isRetry },
        tags: tags !== null ? tags : active.tags,
        lesson_version: active.lesson_version,
      },
      { redactor, clock }
    );

    if (workspaceState) {
      await workspaceState.update(ACTIVE_SESSION_KEY, undefined);
    }

    return completed;
  }

  return {
    endSession,
    startSession,
  };
}

module.exports = {
  ACTIVE_SESSION_KEY,
  createSessionManager,
  detectActiveLessonVersion,
};
