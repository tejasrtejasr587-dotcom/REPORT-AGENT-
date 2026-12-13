'use strict';

const path = require('node:path');
const { applyBuiltInRedaction } = require('./redactor');

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'are',
  'was',
  'were',
  'have',
  'has',
  'had',
  'not',
  'but',
  'all',
  'can',
  'you',
  'your',
  'how',
  'what',
  'why',
  'when',
  'where',
  'which',
  'who',
]);

/**
 * Splits identifiers and paths cleanly into lowercase BM25 tokens,
 * expanding camelCase/PascalCase segments alongside full tokens.
 *
 * @param {string} text
 * @returns {string[]}
 */
function tokenizeSearchText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return [];
  }
  // Split camelCase transitions before extracting alphanumeric chunks
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const rawTokens = text.toLowerCase().match(/[a-z0-9_]{2,}/g) || [];
  const camelTokens = expanded.toLowerCase().match(/[a-z0-9]{2,}/g) || [];
  const combined = [...rawTokens, ...camelTokens];
  const out = [];
  for (const tok of combined) {
    if (!STOP_WORDS.has(tok) && tok.length >= 2) {
      out.push(tok);
    }
  }
  return out;
}

function buildSnippet(rawText, queryTokens = [], maxLen = 160) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return '';
  }
  const clean = applyBuiltInRedaction(rawText).text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) {
    return clean;
  }
  const lower = clean.toLowerCase();
  let hitIdx = -1;
  for (const qt of queryTokens) {
    const idx = lower.indexOf(qt);
    if (idx !== -1) {
      hitIdx = idx;
      break;
    }
  }
  if (hitIdx <= 20) {
    return `${clean.slice(0, maxLen)}...`;
  }
  const start = Math.max(0, hitIdx - 45);
  return `${start > 0 ? '...' : ''}${clean.slice(start, start + maxLen)}...`;
}

/**
 * Builds a pure in-memory BM25 + prefix search index across codebase files,
 * symbols, Git commits, telemetry sessions, engineering lessons, and plugins.
 */
function buildSearchIndex({
  projectXray = null,
  scannedFiles = null,
  graph = null,
  entries = [],
  pluginReport = null,
  lessonsText = '',
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
} = {}) {
  const docs = [];

  const files = Array.isArray(scannedFiles)
    ? scannedFiles
    : Array.isArray(projectXray?.scannedFiles)
      ? projectXray.scannedFiles
      : [];

  // 1. Files
  for (const f of files) {
    if (!f || !f.path) continue;
    const base = path.posix.basename(f.path);
    const bodyText =
      typeof f.text === 'string'
        ? applyBuiltInRedaction(f.text.slice(0, 4000)).text
        : `${f.language || ''} ${f.path}`;
    docs.push({
      id: `doc:file:${f.path}`,
      type: 'file',
      title: base,
      subtitle: `${f.path} (${f.language || 'File'})`,
      filePath: f.path,
      nodeId: `file:${f.path}`,
      rawBody: `${f.path} ${f.language || ''} ${bodyText}`,
      meta: { bytes: f.bytes || 0, language: f.language || 'Other' },
    });
  }

  // 2. Symbols from graph
  if (graph && Array.isArray(graph.nodes)) {
    for (const node of graph.nodes) {
      if (node.kind === 'symbol') {
        docs.push({
          id: `doc:${node.id}`,
          type: 'symbol',
          title: node.label,
          subtitle: `${node.meta?.symbolKind || 'symbol'} in ${node.path || 'workspace'}`,
          filePath: node.path || null,
          nodeId: node.id,
          rawBody: `${node.label} ${node.path || ''} ${node.meta?.symbolKind || ''}`,
          meta: node.meta || {},
        });
      }
    }
  }

  // 3. Git commits
  const commits = Array.isArray(projectXray?.gitHistory?.recentCommits)
    ? projectXray.gitHistory.recentCommits
    : [];
  for (const c of commits) {
    if (!c || !c.hash) continue;
    const msg = applyBuiltInRedaction(c.message || '').text;
    docs.push({
      id: `doc:commit:${c.hash}`,
      type: 'commit',
      title: `${c.hash.slice(0, 7)} — ${msg.slice(0, 72)}`,
      subtitle: `${c.date || 'unknown date'} · ${c.filesChanged ?? 0} file(s)`,
      filePath: null,
      nodeId: `commit:${c.hash}`,
      rawBody: `${c.hash} ${msg}`,
      meta: { hash: c.hash, date: c.date },
    });
  }

  // 4. Telemetry sessions
  const safeEntries = Array.isArray(entries) ? entries : [];
  for (const e of safeEntries) {
    if (!e || !e.entry_id) continue;
    const summary = e.summary ? applyBuiltInRedaction(e.summary).text : '';
    const prompt = e.prompt ? applyBuiltInRedaction(String(e.prompt).slice(0, 400)).text : '';
    const tags = Array.isArray(e.tags) ? e.tags.join(' ') : '';
    const errCodes = Array.isArray(e.diagnostics?.error_codes_added)
      ? e.diagnostics.error_codes_added.join(' ')
      : '';
    docs.push({
      id: `doc:session:${e.entry_id}`,
      type: 'session',
      title: summary ? summary.slice(0, 72) : `${e.entry_id} (${e.rating || 'unrated'})`,
      subtitle: `${e.category || 'session'} · score ${e.score ?? 'n/a'} · ${e.active_file || 'workspace'}`,
      filePath: e.active_file || null,
      nodeId: `session:${e.entry_id}`,
      rawBody: `${e.entry_id} ${summary} ${prompt} ${e.active_file || ''} ${tags} ${errCodes} ${e.rating || ''}`,
      meta: { entry_id: e.entry_id, score: e.score ?? null, rating: e.rating || null },
    });
  }

  // 5. Engineering lessons
  if (typeof lessonsText === 'string' && lessonsText.trim()) {
    const cleanLessons = applyBuiltInRedaction(lessonsText).text;
    const sections = cleanLessons.split(/\r?\n(?=##\s+)/);
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i].trim();
      if (!sec) continue;
      const firstLine = sec.split(/\r?\n/)[0].replace(/^#+\s*/, '').trim() || `Lesson ${i + 1}`;
      docs.push({
        id: `doc:lesson:${i + 1}`,
        type: 'lesson',
        title: firstLine.slice(0, 80),
        subtitle: 'Engineering Lessons',
        filePath: 'docs/ENGINEERING_LESSONS.md',
        nodeId: 'file:docs/ENGINEERING_LESSONS.md',
        rawBody: sec.slice(0, 1500),
        meta: { sectionIndex: i + 1 },
      });
    }
  }

  // 6. Plugins
  const plugins = Array.isArray(pluginReport?.plugins) ? pluginReport.plugins : [];
  for (const p of plugins) {
    if (!p || !p.id) continue;
    docs.push({
      id: `doc:plugin:${p.id}`,
      type: 'plugin',
      title: p.displayName || p.id,
      subtitle: `${p.role || 'Utility'} · ${p.id}`,
      filePath: null,
      nodeId: `plugin:${p.id}`,
      rawBody: `${p.id} ${p.displayName || ''} ${p.publisher || ''} ${p.role || ''} ${p.howItWorks || ''} ${p.howItHelps || ''} ${(p.topFileTypes || []).join(' ')}`,
      meta: { id: p.id, role: p.role, errorsCaughtOrFixed: p.errorsCaughtOrFixed || 0 },
    });
  }

  // 7. Organized Multi-Chat Threads
  const threads = Array.isArray(organizedChats?.threads) ? organizedChats.threads : [];
  for (const t of threads) {
    if (!t || !t.threadId) continue;
    docs.push({
      id: `doc:thread:${t.threadId}`,
      type: 'thread',
      title: applyBuiltInRedaction(t.title || t.threadId).text,
      subtitle: `${t.status} · ${t.entryCount} turn(s) · score ${t.meanScore ?? 'n/a'}`,
      filePath: Array.isArray(t.filesTouched) && t.filesTouched.length > 0 ? t.filesTouched[0] : null,
      nodeId:
        Array.isArray(t.filesTouched) && t.filesTouched.length > 0
          ? `file:${t.filesTouched[0]}`
          : null,
      rawBody: applyBuiltInRedaction(
        `${t.title || ''} ${(t.filesTouched || []).join(' ')} ${(t.errorCodesSeen || []).join(' ')} ${(t.summaryBullets || []).join(' ')}`
      ).text,
      meta: { threadId: t.threadId, status: t.status },
    });
  }

  // 8. Given/Expected/Got Mistakes
  const gaps = Array.isArray(gapReport?.gaps) ? gapReport.gaps : [];
  for (const g of gaps) {
    if (!g || !g.gapId) continue;
    docs.push({
      id: `doc:mistake:${g.gapId}`,
      type: 'mistake',
      title: `${g.rootCauseCategory} (${g.file || 'workspace'})`,
      subtitle: applyBuiltInRedaction(`Expected: ${g.expected} | Got: ${g.rootCause}`).text.slice(0, 140),
      filePath: g.file || null,
      nodeId: g.nodeId || (g.file ? `file:${g.file}` : null),
      rawBody: applyBuiltInRedaction(
        `${g.rootCauseCategory} ${g.given || ''} ${g.expected || ''} ${g.got || ''} ${g.rootCause || ''} ${g.fixRecipe || ''}`
      ).text,
      meta: { gapId: g.gapId, severity: g.severity, entryId: g.entryId || null },
    });
  }

  // 9. Behavior Habits
  const habits = Array.isArray(behaviorProfile?.frictionHabits) ? behaviorProfile.frictionHabits : [];
  for (const h of habits) {
    if (!h || !h.habitId) continue;
    docs.push({
      id: `doc:habit:${h.habitId}`,
      type: 'habit',
      title: applyBuiltInRedaction(h.label || h.habitId).text,
      subtitle: `Frequency ${h.frequency}x · impact ${h.avgScoreImpact} pts`,
      filePath: null,
      nodeId: null,
      rawBody: applyBuiltInRedaction(
        `${h.label || ''} ${h.suggestedLesson?.title || ''} ${h.suggestedLesson?.body || ''}`
      ).text,
      meta: { habitId: h.habitId, frequency: h.frequency },
    });
  }

  // Compute BM25 statistics
  const df = new Map();
  let totalDocLen = 0;
  const indexedDocs = docs.map((d) => {
    const titleTokens = tokenizeSearchText(`${d.title} ${d.filePath || ''}`);
    const bodyTokens = tokenizeSearchText(d.rawBody);
    const allTokens = [...titleTokens, ...titleTokens, ...bodyTokens];
    const tf = new Map();
    const seen = new Set();
    for (const tok of allTokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
      if (!seen.has(tok)) {
        seen.add(tok);
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
    const len = Math.max(1, allTokens.length);
    totalDocLen += len;
    return {
      ...d,
      titleLower: String(d.title || '').toLowerCase(),
      pathLower: String(d.filePath || '').toLowerCase(),
      tf,
      len,
    };
  });

  const avgDocLen = indexedDocs.length > 0 ? totalDocLen / indexedDocs.length : 1;

  return {
    version: 1,
    docCount: indexedDocs.length,
    avgDocLen,
    df,
    docs: indexedDocs,
  };
}

/**
 * Queries the BM25 + prefix search index completely offline.
 */
function searchAll(index, query, options = {}) {
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  const limit =
    typeof options.limit === 'number' && options.limit > 0 ? Math.min(options.limit, 100) : 15;
  const typeFilter =
    Array.isArray(options.types) && options.types.length > 0 ? new Set(options.types) : null;

  if (!index || !Array.isArray(index.docs) || index.docs.length === 0 || !cleanQuery) {
    return {
      query: cleanQuery,
      totalMatches: 0,
      results: [],
    };
  }

  const k1 = 1.5;
  const b = 0.75;
  const N = index.docCount;
  const queryLower = cleanQuery.toLowerCase();
  const queryTokens = Array.from(new Set(tokenizeSearchText(cleanQuery)));
  const rawTerms = queryLower.split(/\s+/).filter(Boolean);

  const scored = [];
  for (const doc of index.docs) {
    if (typeFilter && !typeFilter.has(doc.type)) {
      continue;
    }

    let score = 0;

    // BM25 scoring for exact tokens
    for (const qt of queryTokens) {
      const freq = doc.tf.get(qt) || 0;
      if (freq > 0) {
        const docFreq = index.df.get(qt) || 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const denom = freq + k1 * (1 - b + (b * doc.len) / Math.max(1, index.avgDocLen));
        score += idf * ((freq * (k1 + 1)) / denom);
      } else if (qt.length >= 2) {
        // Substring/prefix fallback on doc tokens
        for (const docTok of doc.tf.keys()) {
          if (docTok.startsWith(qt)) {
            score += 0.35;
            break;
          }
        }
      }
    }

    // Prefix and exact path/title boosts
    if (doc.titleLower === queryLower || doc.pathLower === queryLower) {
      score += 4.5;
    } else if (doc.titleLower.startsWith(queryLower) || doc.pathLower.startsWith(queryLower)) {
      score += 2.2;
    } else if (doc.titleLower.includes(queryLower) || doc.pathLower.includes(queryLower)) {
      score += 1.4;
    } else if (rawTerms.length > 0 && rawTerms.every((rt) => doc.rawBody.toLowerCase().includes(rt))) {
      score += 0.9;
    }

    if (score > 0) {
      scored.push({
        id: doc.id,
        type: doc.type,
        title: doc.title,
        subtitle: doc.subtitle,
        snippet: buildSnippet(doc.rawBody, queryTokens),
        score: Number(score.toFixed(3)),
        nodeId: doc.nodeId,
        filePath: doc.filePath,
        meta: doc.meta,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  return {
    query: cleanQuery,
    totalMatches: scored.length,
    results: scored.slice(0, limit),
  };
}

module.exports = {
  buildSearchIndex,
  searchAll,
  tokenizeSearchText,
};
