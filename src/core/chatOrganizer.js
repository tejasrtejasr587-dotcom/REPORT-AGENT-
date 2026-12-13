'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DEFAULT_CONFIG } = require('./config');
const { applyBuiltInRedaction, createRedactor } = require('./redactor');
const { appendEntry, readEntries } = require('./telemetry');
const { createClock } = require('./time');

const MAX_IMPORT_BYTES = 1024 * 1024; // 1 MB strict cap
const DEFAULT_THREAD_GAP_MINUTES = 90;
const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'your',
  'make',
  'please',
  'fix',
  'add',
  'update',
  'check',
  'help',
  'code',
  'file',
]);

function normalizePosix(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function tokenizeTopic(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return new Set();
  }
  const tokens = text.toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
  const out = new Set();
  for (const t of tokens) {
    if (!STOP_WORDS.has(t)) {
      out.add(t);
    }
  }
  return out;
}

function jaccardSet(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) {
    return 0;
  }
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) {
    if (large.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function getEntryFiles(entry) {
  const files = new Set();
  if (entry && typeof entry.active_file === 'string' && entry.active_file.trim()) {
    files.add(normalizePosix(entry.active_file.trim()));
  }
  if (Array.isArray(entry?.git?.files_touched)) {
    for (const f of entry.git.files_touched) {
      if (typeof f === 'string' && f.trim()) {
        files.add(normalizePosix(f.trim()));
      }
    }
  }
  return files;
}

function getEntryTimestampMs(entry, fallbackIdx) {
  const raw = entry?.timestamp || entry?.started_at || entry?.event_timestamp || entry?.ended_at;
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackIdx * 60_000;
}

function buildThreadTitle(threadEntries) {
  for (const e of threadEntries) {
    if (typeof e.chat_title === 'string' && e.chat_title.trim()) {
      return applyBuiltInRedaction(e.chat_title.trim()).text.slice(0, 72);
    }
  }
  const first = threadEntries[0];
  const candidate = first?.summary || first?.prompt || '';
  if (typeof candidate === 'string' && candidate.trim()) {
    const clean = applyBuiltInRedaction(candidate)
      .text.replace(/\s+/g, ' ')
      .trim();
    return clean.length > 72 ? `${clean.slice(0, 69).trimEnd()}...` : clean;
  }
  const firstFile = first?.active_file;
  if (firstFile) {
    return `Work in ${path.posix.basename(normalizePosix(firstFile))}`;
  }
  return `Session Thread (${threadEntries.length})`;
}

/**
 * Computes summary status (`resolved` | `partial` | `stuck`), score delta,
 * touched files, and error counts for a single grouped thread.
 */
function scoreThreadOutcome(threadEntries = [], config = DEFAULT_CONFIG) {
  const ordered = Array.isArray(threadEntries) ? threadEntries : [];
  let totalErrorsAdded = 0;
  let totalErrorsFixed = 0;
  let retryCount = 0;
  const scores = [];
  const filesSet = new Set();
  const errorCodes = new Set();

  for (const e of ordered) {
    totalErrorsAdded += Math.max(0, Number(e?.diagnostics?.errors_added) || 0);
    totalErrorsFixed += Math.max(0, Number(e?.diagnostics?.errors_fixed) || 0);
    if (e?.flags?.retry) retryCount += 1;
    if (typeof e?.score === 'number' && Number.isFinite(e.score)) {
      scores.push(e.score);
    }
    for (const f of getEntryFiles(e)) filesSet.add(f);
    for (const code of e?.diagnostics?.error_codes_added || []) {
      if (typeof code === 'string' && code.trim()) errorCodes.add(code.trim());
    }
  }

  const meanScore =
    scores.length > 0
      ? Number((scores.reduce((acc, s) => acc + s, 0) / scores.length).toFixed(1))
      : null;
  const netScoreDelta =
    scores.length >= 2
      ? Number((scores[scores.length - 1] - scores[0]).toFixed(1))
      : scores.length === 1
        ? Number((scores[0] - (config?.scoring?.partly ?? 50)).toFixed(1))
        : 0;

  const last = ordered[ordered.length - 1] || null;
  let status = 'partial';
  if (last?.rating === 'worked' || (totalErrorsAdded === 0 && meanScore !== null && meanScore >= 70)) {
    status = 'resolved';
  } else if (
    last?.rating === 'failed' ||
    retryCount >= 2 ||
    (totalErrorsAdded > totalErrorsFixed && last?.rating !== 'worked')
  ) {
    status = 'stuck';
  }

  return {
    status,
    totalErrorsAdded,
    totalErrorsFixed,
    retryCount,
    meanScore,
    netScoreDelta,
    filesTouched: Array.from(filesSet).sort(),
    errorCodesSeen: Array.from(errorCodes).sort(),
  };
}

/**
 * Groups flat telemetry entries into logical task threads using explicit `chat_thread_id`,
 * `retry_chain_id`, shared file overlap, topic similarity, and time proximity.
 */
function groupEntriesIntoThreads(entries = [], options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  const maxGapMs =
    (typeof options.maxGapMinutes === 'number' && options.maxGapMinutes > 0
      ? options.maxGapMinutes
      : DEFAULT_THREAD_GAP_MINUTES) * 60_000;

  const sorted = entries
    .map((e, idx) => ({ entry: e, tsMs: getEntryTimestampMs(e, idx), idx }))
    .sort((a, b) => (a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));

  const clusters = [];
  const explicitThreadMap = new Map();
  const retryChainMap = new Map();

  for (const item of sorted) {
    const e = item.entry;
    if (!e) continue;

    // 1. Explicit chat_thread_id grouping
    if (typeof e.chat_thread_id === 'string' && e.chat_thread_id.trim()) {
      const tid = e.chat_thread_id.trim();
      if (!explicitThreadMap.has(tid)) {
        const cluster = {
          explicitId: tid,
          entries: [],
          files: new Set(),
          tokens: new Set(),
          lastTsMs: item.tsMs,
        };
        explicitThreadMap.set(tid, cluster);
        clusters.push(cluster);
      }
      const target = explicitThreadMap.get(tid);
      target.entries.push(e);
      for (const f of getEntryFiles(e)) target.files.add(f);
      for (const t of tokenizeTopic(`${e.prompt || ''} ${e.summary || ''}`)) target.tokens.add(t);
      target.lastTsMs = Math.max(target.lastTsMs, item.tsMs);
      if (e.retry_chain_id) retryChainMap.set(e.retry_chain_id, target);
      continue;
    }

    // 2. Retry chain continuity
    if (typeof e.retry_chain_id === 'string' && retryChainMap.has(e.retry_chain_id)) {
      const target = retryChainMap.get(e.retry_chain_id);
      target.entries.push(e);
      for (const f of getEntryFiles(e)) target.files.add(f);
      for (const t of tokenizeTopic(`${e.prompt || ''} ${e.summary || ''}`)) target.tokens.add(t);
      target.lastTsMs = Math.max(target.lastTsMs, item.tsMs);
      continue;
    }

    // 3. Proximity + file/topic affinity against recent un-pinned cluster
    const entryFiles = getEntryFiles(e);
    const entryTokens = tokenizeTopic(`${e.prompt || ''} ${e.summary || ''}`);
    let matchedCluster = null;

    for (let i = clusters.length - 1; i >= 0; i -= 1) {
      const cand = clusters[i];
      if (cand.explicitId) continue;
      const gap = item.tsMs - cand.lastTsMs;
      if (gap > maxGapMs) break;

      let sharesFile = false;
      for (const f of entryFiles) {
        if (cand.files.has(f)) {
          sharesFile = true;
          break;
        }
      }
      const topicSim = jaccardSet(entryTokens, cand.tokens);
      const neitherHasConflictingFiles =
        entryFiles.size === 0 || cand.files.size === 0;

      if (sharesFile || topicSim >= 0.25 || (gap <= 25 * 60_000 && neitherHasConflictingFiles)) {
        matchedCluster = cand;
        break;
      }
    }

    if (!matchedCluster) {
      matchedCluster = {
        explicitId: null,
        entries: [],
        files: new Set(),
        tokens: new Set(),
        lastTsMs: item.tsMs,
      };
      clusters.push(matchedCluster);
    }

    matchedCluster.entries.push(e);
    for (const f of entryFiles) matchedCluster.files.add(f);
    for (const t of entryTokens) matchedCluster.tokens.add(t);
    matchedCluster.lastTsMs = Math.max(matchedCluster.lastTsMs, item.tsMs);
    if (e.retry_chain_id) retryChainMap.set(e.retry_chain_id, matchedCluster);
  }

  return clusters;
}

/**
 * Organizes flat telemetry entries into structured multi-chat task threads.
 */
function organizeChatSessions(entries = [], options = {}) {
  const config = options.config || DEFAULT_CONFIG;
  const clusters = groupEntriesIntoThreads(entries, options);

  const threads = clusters.map((cluster, idx) => {
    const threadEntries = cluster.entries;
    const outcome = scoreThreadOutcome(threadEntries, config);
    const threadId = cluster.explicitId || `thread-${idx + 1}`;
    const firstTs = threadEntries[0]?.timestamp || threadEntries[0]?.started_at || null;
    const lastTs =
      threadEntries[threadEntries.length - 1]?.ended_at ||
      threadEntries[threadEntries.length - 1]?.timestamp ||
      firstTs;

    const summaryBullets = threadEntries.slice(0, 8).map((e) => {
      const label = e.summary || e.prompt || e.event_type || e.entry_id;
      const safe = applyBuiltInRedaction(String(label)).text.replace(/\s+/g, ' ').trim();
      const snippet = safe.length > 120 ? `${safe.slice(0, 117)}...` : safe;
      const statusTag = e.rating ? `[${e.rating}]` : `[${e.score ?? 'n/a'}]`;
      return `${statusTag} ${snippet}`;
    });

    return {
      threadId,
      title: buildThreadTitle(threadEntries),
      status: outcome.status,
      startedAt: firstTs,
      endedAt: lastTs,
      entryCount: threadEntries.length,
      entryIds: threadEntries.map((e) => e.entry_id).filter(Boolean),
      filesTouched: outcome.filesTouched,
      errorCodesSeen: outcome.errorCodesSeen,
      totalErrorsAdded: outcome.totalErrorsAdded,
      totalErrorsFixed: outcome.totalErrorsFixed,
      retryCount: outcome.retryCount,
      meanScore: outcome.meanScore,
      netScoreDelta: outcome.netScoreDelta,
      summaryBullets,
    };
  });

  // Sort newest thread first for presentation while preserving stable order on equal timestamps
  threads.sort((a, b) => {
    const ta = a.endedAt ? Date.parse(a.endedAt) || 0 : 0;
    const tb = b.endedAt ? Date.parse(b.endedAt) || 0 : 0;
    if (tb !== ta) return tb - ta;
    return b.threadId.localeCompare(a.threadId);
  });

  let resolvedCount = 0;
  let partialCount = 0;
  let stuckCount = 0;
  for (const t of threads) {
    if (t.status === 'resolved') resolvedCount += 1;
    else if (t.status === 'stuck') stuckCount += 1;
    else partialCount += 1;
  }

  return {
    totalSessions: Array.isArray(entries) ? entries.length : 0,
    totalThreads: threads.length,
    resolvedCount,
    partialCount,
    stuckCount,
    threads,
  };
}

function detectTranscriptFormat(rawText, hint = 'auto') {
  if (hint && hint !== 'auto') {
    return hint.toLowerCase();
  }
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
      if (lines.length >= 1) return 'jsonl';
    }
  }
  if (/^##?\s+(?:User|Human|Assistant|SpecStory)/im.test(trimmed)) {
    return 'specstory';
  }
  return 'turns';
}

/**
 * Parses pasted chat logs, SpecStory `.md`, `.json`, or `.jsonl` exports into chronological turns.
 */
function parseChatTurns(rawText, options = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { format: 'turns', turns: [] };
  }
  const format = detectTranscriptFormat(rawText, options.format || 'auto');

  if (format === 'json') {
    const parsed = JSON.parse(rawText);
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.messages)
        ? parsed.messages
        : Array.isArray(parsed?.turns)
          ? parsed.turns
          : Array.isArray(parsed?.entries)
            ? parsed.entries
            : [parsed];

    const turns = [];
    let pendingUser = null;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (item.prompt !== undefined || item.input !== undefined) {
        turns.push({
          prompt: String(item.prompt ?? item.input ?? '').trim(),
          output: String(item.output ?? item.response ?? item.assistant ?? '').trim(),
          timestamp: item.timestamp || item.ts || null,
          active_file: item.active_file || item.file || null,
          expected_outcome: item.expected_outcome || null,
          rating: item.rating || null,
          summary: item.summary || null,
        });
        continue;
      }
      const role = String(item.role || item.speaker || '').toLowerCase();
      const content = String(item.content || item.text || item.message || '').trim();
      if (!content) continue;
      if (role === 'user' || role === 'human') {
        if (pendingUser) {
          turns.push({ prompt: pendingUser.content, output: '', timestamp: pendingUser.ts });
        }
        pendingUser = { content, ts: item.timestamp || null };
      } else if (role === 'assistant' || role === 'model' || role === 'ai') {
        turns.push({
          prompt: pendingUser ? pendingUser.content : '(continued turn)',
          output: content,
          timestamp: item.timestamp || pendingUser?.ts || null,
        });
        pendingUser = null;
      }
    }
    if (pendingUser) {
      turns.push({ prompt: pendingUser.content, output: '', timestamp: pendingUser.ts });
    }
    return { format: 'json', turns: turns.filter((t) => t.prompt || t.output) };
  }

  if (format === 'jsonl') {
    const turns = [];
    for (const line of rawText.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      try {
        const obj = JSON.parse(clean);
        if (obj && typeof obj === 'object') {
          turns.push({
            prompt: String(obj.prompt ?? obj.user ?? obj.input ?? '').trim(),
            output: String(obj.output ?? obj.assistant ?? obj.response ?? '').trim(),
            timestamp: obj.timestamp || null,
            active_file: obj.active_file || null,
            expected_outcome: obj.expected_outcome || null,
            rating: obj.rating || null,
          });
        }
      } catch {
        // skip malformed line safely
      }
    }
    return { format: 'jsonl', turns: turns.filter((t) => t.prompt || t.output) };
  }

  // Markdown / SpecStory / `User:` + `Assistant:` turn parsing
  const turnMarkerRe =
    /^(?:#{1,4}\s*)?(?:\*{0,2})(User|Human|Prompt|You|Assistant|AI|Model|Response|Output)(?:\*{0,2})\s*(?::|\r?\n|$)/i;
  const lines = rawText.split(/\r?\n/);
  const blocks = [];
  let currentRole = null;
  let currentLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const match = turnMarkerRe.exec(trimmed);
    if (match) {
      if (currentRole && currentLines.length > 0) {
        blocks.push({ role: currentRole, text: currentLines.join('\n').trim() });
      }
      const speaker = match[1].toLowerCase();
      currentRole =
        speaker === 'assistant' || speaker === 'ai' || speaker === 'model' || speaker === 'response' || speaker === 'output'
          ? 'assistant'
          : 'user';
      const inlineRest = trimmed.slice(match[0].length).trim();
      currentLines = inlineRest ? [inlineRest] : [];
      continue;
    }
    if (currentRole) {
      currentLines.push(line);
    } else if (trimmed) {
      // Unlabeled initial prompt paragraph
      currentRole = 'user';
      currentLines.push(line);
    }
  }
  if (currentRole && currentLines.length > 0) {
    blocks.push({ role: currentRole, text: currentLines.join('\n').trim() });
  }

  const turns = [];
  let pendingPrompt = null;
  for (const b of blocks) {
    if (!b.text) continue;
    if (b.role === 'user') {
      if (pendingPrompt !== null) {
        turns.push({ prompt: pendingPrompt, output: '' });
      }
      pendingPrompt = b.text;
    } else {
      turns.push({
        prompt: pendingPrompt !== null ? pendingPrompt : '(continued turn)',
        output: b.text,
      });
      pendingPrompt = null;
    }
  }
  if (pendingPrompt !== null) {
    turns.push({ prompt: pendingPrompt, output: '' });
  }

  return { format, turns: turns.filter((t) => t.prompt || t.output) };
}

function computeTurnHash(threadId, prompt, output) {
  return crypto
    .createHash('sha256')
    .update(`${threadId}|${String(prompt || '').trim()}|${String(output || '').trim()}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * Imports pasted multi-chat transcripts, `.specstory/history/*.md`, or `.md`/`.json`/`.jsonl`
 * chat exports with 1 MB size cap, fail-closed redaction, and SHA-256 deduplication.
 */
async function importChatTranscript({
  rawText = null,
  filePath = null,
  format = 'auto',
  sourceLabel = 'imported-chat',
  chatTitle = null,
  workspaceRoot = null,
  redactor = null,
  clock = createClock(),
  lockOptions = {},
} = {}) {
  if (redactor !== undefined && redactor !== null && typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to importChatTranscript');
  }

  let inputText = typeof rawText === 'string' ? rawText : '';
  let derivedLabel = sourceLabel;
  if (!inputText && typeof filePath === 'string' && filePath.trim()) {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_IMPORT_BYTES) {
      throw new Error(`Transcript file exceeds maximum ${MAX_IMPORT_BYTES} byte import cap`);
    }
    inputText = await fs.readFile(filePath, 'utf8');
    if (!derivedLabel || derivedLabel === 'imported-chat') {
      derivedLabel = path.basename(filePath);
    }
  }

  if (Buffer.byteLength(inputText, 'utf8') > MAX_IMPORT_BYTES) {
    throw new Error(`Transcript exceeds maximum ${MAX_IMPORT_BYTES} byte import cap`);
  }

  const parsed = parseChatTurns(inputText, { format });
  if (parsed.turns.length === 0) {
    return {
      importedCount: 0,
      skippedDuplicatesCount: 0,
      format: parsed.format,
      threadId: null,
      chatTitle: null,
      entries: [],
    };
  }

  const safeTitleBase =
    typeof chatTitle === 'string' && chatTitle.trim()
      ? chatTitle.trim()
      : `${derivedLabel} (${parsed.turns.length} turns)`;

  const threadSeed = `${derivedLabel}|${parsed.turns[0].prompt.slice(0, 120)}`;
  const threadId = `chat_${crypto.createHash('sha256').update(threadSeed, 'utf8').digest('hex').slice(0, 12)}`;

  let ownedRedactor = null;
  const activeRedactor = redactor || (ownedRedactor = createRedactor());

  let existingHashes = new Set();
  if (workspaceRoot) {
    const existingEntries = await readEntries(workspaceRoot).catch(() => []);
    for (const e of existingEntries) {
      if (e.content_hash) existingHashes.add(e.content_hash);
      if (e.prompt || e.output) {
        existingHashes.add(computeTurnHash(e.chat_thread_id || threadId, e.prompt, e.output));
        existingHashes.add(computeTurnHash(threadId, e.prompt, e.output));
      }
    }
  }

  const created = [];
  let skippedDuplicatesCount = 0;

  try {
    const scrubbedTitle = (await activeRedactor.redactText(safeTitleBase)).text.slice(0, 140);

    for (let i = 0; i < parsed.turns.length; i += 1) {
      const t = parsed.turns[i];
      // Fail-closed redact prompt & output BEFORE hashing/dedup/writing
      const cleanPrompt = (await activeRedactor.redactText(t.prompt || '')).text;
      const cleanOutput = (await activeRedactor.redactText(t.output || '')).text;
      const cleanExpected =
        typeof t.expected_outcome === 'string' && t.expected_outcome.trim()
          ? (await activeRedactor.redactText(t.expected_outcome.trim())).text
          : null;

      const contentHash = computeTurnHash(threadId, cleanPrompt, cleanOutput);
      if (existingHashes.has(contentHash)) {
        skippedDuplicatesCount += 1;
        continue;
      }
      existingHashes.add(contentHash);

      const entryInput = {
        event_type: 'session_end',
        timestamp: t.timestamp || clock.nowIso(),
        capture_source: 'import',
        active_file: t.active_file || null,
        prompt: cleanPrompt,
        output: cleanOutput,
        expected_outcome: cleanExpected,
        rating: t.rating || null,
        summary: t.summary || `${cleanPrompt.replace(/\s+/g, ' ').trim().slice(0, 110)}`,
        tags: ['imported-chat', `format:${parsed.format}`],
        chat_thread_id: threadId,
        chat_title: scrubbedTitle,
        content_hash: contentHash,
      };

      if (workspaceRoot) {
        const record = await appendEntry(workspaceRoot, entryInput, {
          redactor: activeRedactor,
          clock,
          lockOptions,
        });
        created.push(record);
      } else {
        created.push(entryInput);
      }
    }

    return {
      importedCount: created.length,
      skippedDuplicatesCount,
      format: parsed.format,
      threadId,
      chatTitle: scrubbedTitle,
      entries: created,
    };
  } finally {
    if (ownedRedactor) {
      await ownedRedactor.dispose().catch(() => {});
    }
  }
}

/**
 * Formats organized chat threads cleanly as Markdown (`03-Organized-Chats.md`).
 */
function formatOrganizedThreadsMarkdown(organized) {
  if (!organized || !Array.isArray(organized.threads) || organized.threads.length === 0) {
    return '# Organized AI Chat Threads\n\nNo sessions or imported chat threads recorded yet.\n';
  }

  const lines = [
    '# Organized AI Chat Threads',
    '',
    `- **Total Sessions / Turns:** ${organized.totalSessions}`,
    `- **Threads:** ${organized.totalThreads} (${organized.resolvedCount} resolved, ${organized.partialCount} partial, ${organized.stuckCount} stuck)`,
    '',
  ];

  for (const t of organized.threads) {
    lines.push(`## ${t.title} (\`${t.threadId}\`) — ${t.status.toUpperCase()}`);
    lines.push(
      `- **Sessions:** ${t.entryCount} · **Mean Score:** ${t.meanScore ?? 'n/a'} · **Errors (+/-):** +${t.totalErrorsAdded} / -${t.totalErrorsFixed}`
    );
    if (t.filesTouched.length > 0) {
      lines.push(`- **Files:** ${t.filesTouched.map((f) => `\`${f}\``).join(', ')}`);
    }
    if (t.summaryBullets.length > 0) {
      lines.push('- **Progression:**');
      for (const b of t.summaryBullets) {
        lines.push(`  - ${b}`);
      }
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  DEFAULT_THREAD_GAP_MINUTES,
  MAX_IMPORT_BYTES,
  computeTurnHash,
  formatOrganizedThreadsMarkdown,
  groupEntriesIntoThreads,
  importChatTranscript,
  organizeChatSessions,
  parseChatTurns,
  scoreThreadOutcome,
};
