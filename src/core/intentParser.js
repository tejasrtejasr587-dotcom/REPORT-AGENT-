'use strict';

/**
 * Deterministic natural-language command parser for the VibeLog Prompt Bar.
 * Pure CommonJS with zero external dependencies and zero `vscode` imports.
 */

const CONFIDENCE = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
});

const INTENTS = Object.freeze({
  SESSION_START: 'SESSION_START',
  SESSION_END_WORKED: 'SESSION_END_WORKED',
  SESSION_END_PARTLY: 'SESSION_END_PARTLY',
  SESSION_END_FAILED: 'SESSION_END_FAILED',
  SESSION_ADD_NOTE: 'SESSION_ADD_NOTE',
  SESSION_STATUS: 'SESSION_STATUS',
  COACH_WHY_DROP: 'COACH_WHY_DROP',
  COACH_RECURRING: 'COACH_RECURRING',
  COACH_BEST_WORST_TIME: 'COACH_BEST_WORST_TIME',
  COACH_LESSONS_CORRELATION: 'COACH_LESSONS_CORRELATION',
  COACH_RETRY_FILES: 'COACH_RETRY_FILES',
  STATS_SUMMARY: 'STATS_SUMMARY',
  DASHBOARD_OPEN: 'DASHBOARD_OPEN',
  EXPORT_RUN: 'EXPORT_RUN',
  LESSONS_SHOW: 'LESSONS_SHOW',
  DEMO_LOAD: 'DEMO_LOAD',
  HELP_SHOW: 'HELP_SHOW',
  HELP_CONFIG: 'HELP_CONFIG',
  HELP_MCP: 'HELP_MCP',
  UNKNOWN: 'UNKNOWN',
});

const SUGGESTION_POOL = Object.freeze([
  'start',
  'done it worked',
  'done it failed',
  'how am I doing',
  'why did score drop',
  'show charts',
  'export',
  'help',
]);

const MAX_INPUT_CHARS = 500;

const NOTE_PREFIX_RE = /^(?:note|log|add)\s+([\s\S]{3,})$/i;
const EMOJI_STRIP_RE = /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu;
const SINGLE_ALLOWED_CHARS = new Set(['✓', '✗', '~', '?']);

const PHRASE_RULES = [
  // Specific Help topics BEFORE general help
  { intent: INTENTS.HELP_CONFIG, phrases: ['help config', 'config help', 'help configuration', 'help scoring', 'configure scoring', 'score weights'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.HELP_MCP, phrases: ['help mcp', 'mcp help', 'setup mcp', 'configure mcp', 'mcp server'], confidence: CONFIDENCE.HIGH },

  // LESSONS_SHOW MUST precede COACH_LESSONS_CORRELATION ("show lessons", "my lessons", "what did i learn")
  { intent: INTENTS.LESSONS_SHOW, phrases: ['what did i learn', 'show lessons', 'my lessons', 'view lessons', 'list lessons', 'open lessons', 'read lessons'], confidence: CONFIDENCE.HIGH },

  // Deterministic Coach Questions
  { intent: INTENTS.COACH_WHY_DROP, phrases: ['why did my score drop', 'why did score drop', 'why score drop', 'score drop', 'why did scores drop', 'score decline'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.COACH_RECURRING, phrases: ['top 3 recurring problems', 'recurring problems', 'top recurring problems', 'top 3 problems', 'top problems', 'top errors', 'what keeps failing', 'common problems', 'recurring issues'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.COACH_BEST_WORST_TIME, phrases: ['best and worst time and ide', 'best and worst time', 'best time and ide', 'worst time and ide', 'best ide', 'worst ide', 'best time', 'worst time', 'hour heatmap'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.COACH_LESSONS_CORRELATION, phrases: ['did lessons.md correlate with higher scores', 'did lessons correlate with higher scores', 'did lessons.md correlate', 'did lessons correlate', 'lessons.md correlate', 'lessons correlate', 'lessons correlation', 'before after lessons', 'before and after lessons', 'correlate with higher scores'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.COACH_RETRY_FILES, phrases: ['which files cause the most retries', 'files cause the most retries', 'files cause retries', 'files most retries', 'retry files', 'most retries', 'which files fail'], confidence: CONFIDENCE.HIGH },

  // Outcome completion: PARTLY before WORKED/FAILED so "done it partly worked" never matches WORKED
  { intent: INTENTS.SESSION_END_PARTLY, phrases: ['done it partly worked', 'done partly worked', 'it partly worked', 'partly worked', 'partially worked', 'half worked', 'sort of worked', 'done partly', 'partly'], confidence: CONFIDENCE.HIGH, outcome: 'partly' },
  { intent: INTENTS.SESSION_END_FAILED, phrases: ['done it failed', 'done failed', 'it failed', "didn't work", 'didnt work', 'did not work', 'end failed', 'not working', 'broken', 'failed'], confidence: CONFIDENCE.HIGH, outcome: 'failed' },
  { intent: INTENTS.SESSION_END_WORKED, phrases: ['done it worked', 'done worked', 'it worked', 'session worked', 'end worked', 'all worked', 'worked', 'finished', 'done', 'fixed', 'success'], confidence: CONFIDENCE.HIGH, outcome: 'worked' },

  // Session lifecycle & status
  { intent: INTENTS.SESSION_START, phrases: ['start new session', 'start session', 'begin session', 'new session', 'start coding', 'start tracking', 'start', 'begin'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.SESSION_STATUS, phrases: ['session status', 'current session', 'active session', 'am i tracking', 'what am i tracking', 'status'], confidence: CONFIDENCE.HIGH },

  // Views, exports, demo, summary, help
  { intent: INTENTS.DASHBOARD_OPEN, phrases: ['open analytics dashboard', 'open dashboard', 'show dashboard', 'show charts', 'open charts', 'view charts', 'analytics dashboard', 'dashboard', 'charts', 'graphs'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.EXPORT_RUN, phrases: ['export report bundle', 'export report', 'export bundle', 'export summary', 'export data', 'export'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.DEMO_LOAD, phrases: ['load demo data', 'load sample data', 'load demo', 'demo data', 'sample data', 'seed data', 'demo'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.STATS_SUMMARY, phrases: ['how am i doing', 'how did i do', 'weekly summary', 'session summary', 'show summary', 'my summary', 'my stats', 'summary', 'stats'], confidence: CONFIDENCE.HIGH },
  { intent: INTENTS.STATS_SUMMARY, phrases: ['score', 'my score', 'show score', 'check score'], confidence: CONFIDENCE.HIGH, exact: true },

  // Medium-confidence fallbacks for looser phrasing
  { intent: INTENTS.COACH_LESSONS_CORRELATION, phrases: ['lessons.md', 'lessons', 'correlate'], confidence: CONFIDENCE.MEDIUM },
  { intent: INTENTS.COACH_WHY_DROP, phrases: ['drop', 'decline', 'regression'], confidence: CONFIDENCE.MEDIUM },
  { intent: INTENTS.COACH_RETRY_FILES, phrases: ['retries', 'retry'], confidence: CONFIDENCE.MEDIUM },
  { intent: INTENTS.HELP_SHOW, phrases: ['what can you do', 'show help', 'commands', 'help', '?'], confidence: CONFIDENCE.HIGH },
];

function stripUnknownEmoji(text) {
  return text.replace(EMOJI_STRIP_RE, '');
}

function normalizeForMatching(text) {
  const withoutEmoji = stripUnknownEmoji(text).trim();
  if (withoutEmoji.length === 1 && SINGLE_ALLOWED_CHARS.has(withoutEmoji)) {
    return withoutEmoji;
  }
  return withoutEmoji
    .toLowerCase()
    .replace(/[^a-z0-9\s.'\-_✓✗~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeWords(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9'-]+/)
    .filter(Boolean);
}

function rankSuggestions(normalized) {
  const inputTokens = new Set(tokenizeWords(normalized));
  if (inputTokens.size === 0) {
    return SUGGESTION_POOL.slice(0, 3);
  }

  const scored = SUGGESTION_POOL.map((candidate, index) => {
    const candTokens = tokenizeWords(candidate);
    let overlap = 0;
    for (const tok of candTokens) {
      if (inputTokens.has(tok)) {
        overlap += 1;
      } else {
        for (const inTok of inputTokens) {
          if (inTok.length >= 3 && (tok.startsWith(inTok) || inTok.startsWith(tok))) {
            overlap += 0.5;
            break;
          }
        }
      }
    }
    const union = inputTokens.size + candTokens.length - overlap;
    const ratio = union > 0 ? overlap / union : 0;
    return { candidate, index, overlap, ratio };
  });

  scored.sort((a, b) => {
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    return a.index - b.index;
  });

  return scored.slice(0, 3).map((s) => s.candidate);
}

function matchPhraseBoundary(normalized, phrase) {
  if (normalized === phrase) {
    return true;
  }
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`);
  return re.test(normalized);
}

function buildResult({
  intent,
  confidence,
  note = null,
  outcome = null,
  truncated = false,
  raw = '',
  normalized = '',
  suggestions = [],
}) {
  return {
    intent,
    confidence,
    params: {
      note,
      outcome,
      truncated,
    },
    raw,
    normalized,
    suggestions,
  };
}

/**
 * Deterministically parses natural-language Prompt Bar commands into a typed
 * VibeLog intent without network or LLM calls.
 *
 * @param {string | null | undefined} rawInput
 * @returns {{
 *   intent: string,
 *   confidence: string,
 *   params: { note: string | null, outcome: 'worked' | 'partly' | 'failed' | null, truncated: boolean },
 *   raw: string,
 *   normalized: string,
 *   suggestions: string[],
 * }}
 */
function parseIntent(rawInput) {
  if (typeof rawInput !== 'string') {
    return buildResult({
      intent: INTENTS.UNKNOWN,
      confidence: CONFIDENCE.LOW,
      raw: rawInput === null || rawInput === undefined ? '' : String(rawInput),
      normalized: '',
      suggestions: SUGGESTION_POOL.slice(0, 3),
    });
  }

  const truncated = rawInput.length > MAX_INPUT_CHARS;
  const rawSlice = rawInput.slice(0, MAX_INPUT_CHARS);
  const rawTrimmed = rawSlice.trim();

  if (rawTrimmed.length === 0) {
    return buildResult({
      intent: INTENTS.UNKNOWN,
      confidence: CONFIDENCE.LOW,
      truncated,
      raw: rawTrimmed,
      normalized: '',
      suggestions: SUGGESTION_POOL.slice(0, 3),
    });
  }

  // Raw note extraction before normalization preserves paths, colons, line numbers, and case.
  const noteMatch = NOTE_PREFIX_RE.exec(rawTrimmed);
  if (noteMatch) {
    const noteText = noteMatch[1].trim();
    if (noteText.length >= 3) {
      return buildResult({
        intent: INTENTS.SESSION_ADD_NOTE,
        confidence: CONFIDENCE.HIGH,
        note: noteText,
        truncated,
        raw: rawTrimmed,
        normalized: normalizeForMatching(rawTrimmed),
        suggestions: [],
      });
    }
  }

  const normalized = normalizeForMatching(rawTrimmed);

  if (normalized.length === 0 || /^\d+(?:[.,]\d+)?$/.test(normalized)) {
    return buildResult({
      intent: INTENTS.UNKNOWN,
      confidence: CONFIDENCE.LOW,
      truncated,
      raw: rawTrimmed,
      normalized,
      suggestions: SUGGESTION_POOL.slice(0, 3),
    });
  }

  // Enforce strict single-character token rule: only ✓, ✗, ~, ? are valid single chars.
  if (normalized.length === 1) {
    if (normalized === '✓') {
      return buildResult({
        intent: INTENTS.SESSION_END_WORKED,
        confidence: CONFIDENCE.HIGH,
        outcome: 'worked',
        truncated,
        raw: rawTrimmed,
        normalized,
      });
    }
    if (normalized === '✗') {
      return buildResult({
        intent: INTENTS.SESSION_END_FAILED,
        confidence: CONFIDENCE.HIGH,
        outcome: 'failed',
        truncated,
        raw: rawTrimmed,
        normalized,
      });
    }
    if (normalized === '~') {
      return buildResult({
        intent: INTENTS.SESSION_END_PARTLY,
        confidence: CONFIDENCE.HIGH,
        outcome: 'partly',
        truncated,
        raw: rawTrimmed,
        normalized,
      });
    }
    if (normalized === '?') {
      return buildResult({
        intent: INTENTS.HELP_SHOW,
        confidence: CONFIDENCE.HIGH,
        truncated,
        raw: rawTrimmed,
        normalized,
      });
    }
    return buildResult({
      intent: INTENTS.UNKNOWN,
      confidence: CONFIDENCE.LOW,
      truncated,
      raw: rawTrimmed,
      normalized,
      suggestions: SUGGESTION_POOL.slice(0, 3),
    });
  }

  // Evaluate ordered phrase rules (longest / most specific first)
  for (const rule of PHRASE_RULES) {
    for (const phrase of rule.phrases) {
      const matched = rule.exact
        ? normalized === phrase
        : matchPhraseBoundary(normalized, phrase);
      if (matched) {
        return buildResult({
          intent: rule.intent,
          confidence: rule.confidence,
          outcome: rule.outcome || null,
          truncated,
          raw: rawTrimmed,
          normalized,
        });
      }
    }
  }

  return buildResult({
    intent: INTENTS.UNKNOWN,
    confidence: CONFIDENCE.LOW,
    truncated,
    raw: rawTrimmed,
    normalized,
    suggestions: rankSuggestions(normalized),
  });
}

module.exports = {
  CONFIDENCE,
  INTENTS,
  SUGGESTION_POOL,
  parseIntent,
};
