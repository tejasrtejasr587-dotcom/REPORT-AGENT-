'use strict';

const { askCoach, classifyQuestion } = require('./coach');
const { findShortestPath, getBlastRadius } = require('./graphBuilder');
const { applyBuiltInRedaction } = require('./redactor');
const { searchAll } = require('./searchEngine');

function cleanTokenTarget(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[`'"]+|[`'"?!.,;:]+$/g, '')
    .trim();
}

function extractPathEndpoints(question) {
  const q = String(question || '').trim();
  const patterns = [
    /how\s+does\s+(.+?)\s+connect\s+to\s+(.+?)[\s?.!]*$/i,
    /path\s+(?:from|between)\s+(.+?)\s+(?:to|and)\s+(.+?)[\s?.!]*$/i,
    /(?:link|route|connection)\s+between\s+(.+?)\s+and\s+(.+?)[\s?.!]*$/i,
    /connect\s+(.+?)\s+(?:to|with|and)\s+(.+?)[\s?.!]*$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(q);
    if (m) {
      const from = cleanTokenTarget(m[1]);
      const to = cleanTokenTarget(m[2]);
      if (from && to) {
        return { from, to };
      }
    }
  }
  return null;
}

function extractBlastTarget(question, graph) {
  const q = String(question || '').trim();
  const patterns = [
    /(?:blast\s+radius|impact)\s+(?:of|for)\s+(?:editing|changing|modifying\s+)?(.+?)[\s?.!]*$/i,
    /what\s+breaks\s+if\s+i\s+(?:edit|change|modify|touch|delete)\s+(.+?)[\s?.!]*$/i,
    /(?:who|what)\s+(?:imports|uses|depends\s+on)\s+(.+?)[\s?.!]*$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(q);
    if (m) {
      const target = cleanTokenTarget(m[1]);
      if (
        target &&
        !/^(?:the\s+)?(?:top|main|biggest)\s+(?:file|god\s+node|module)$/i.test(target)
      ) {
        return target;
      }
    }
  }
  if (graph && Array.isArray(graph.godNodes) && graph.godNodes.length > 0) {
    return graph.godNodes[0].path || graph.godNodes[0].nodeId;
  }
  return null;
}

function finalizeReply({ replyMarkdown, intent, citations = [], relatedNodeIds = [] }) {
  const safeReply = applyBuiltInRedaction(String(replyMarkdown || '')).text;
  const safeCitations = Array.from(new Set(citations.filter(Boolean))).slice(0, 12);
  const safeNodes = Array.from(new Set(relatedNodeIds.filter(Boolean))).slice(0, 12);
  return {
    replyMarkdown: safeReply,
    intent,
    citations: safeCitations,
    relatedNodeIds: safeNodes,
    mode: 'offline',
  };
}

/**
 * Answers user questions deterministically 100% offline using Knowledge Graph traversal,
 * Blast Radius computation, BM25 Search, Project X-Ray, Plugin Intelligence, and Coach analysis.
 */
function answerOfflineChat({
  question,
  analysis = null,
  coachHistory = null,
  config = null,
  projectXray = null,
  graph = null,
  searchIndex = null,
  pluginReport = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
} = {}) {
  const q = typeof question === 'string' ? question.trim() : '';
  if (!q) {
    return finalizeReply({
      intent: 'empty',
      replyMarkdown:
        'Ask about **completed project architecture**, **God Nodes**, **blast radius**, **path between two files**, **plugins**, or **session coaching**.',
    });
  }

  const lower = q.toLowerCase();
  const entryCount = Array.isArray(analysis?.entries) ? analysis.entries.length : 0;

  // 1. Path tracing (A -> B)
  const pathPair = extractPathEndpoints(q);
  if (pathPair && graph) {
    const pathRes = findShortestPath(graph, pathPair.from, pathPair.to);
    if (!pathRes.found) {
      return finalizeReply({
        intent: 'path',
        replyMarkdown: `No dependency path was found in the Knowledge Graph between \`${pathPair.from}\` and \`${pathPair.to}\` (${graph.stats?.nodeCount || 0} nodes indexed). Try referencing exact filenames or symbol names.`,
        relatedNodeIds: [pathRes.fromNode?.id, pathRes.toNode?.id],
      });
    }
    const chain = pathRes.pathNodes.map((n) => `\`${n.path || n.label}\` (${n.kind})`).join(' -> ');
    const edgeSteps = pathRes.pathEdges.map(
      (e, idx) =>
        `${idx + 1}. \`${pathRes.pathNodes[idx]?.label || e.source}\` --[${e.relation} / ${e.confidence}]--> \`${pathRes.pathNodes[idx + 1]?.label || e.target}\``
    );
    return finalizeReply({
      intent: 'path',
      replyMarkdown: [
        `### Shortest Path (${pathRes.hops} hop${pathRes.hops === 1 ? '' : 's'})`,
        '',
        chain,
        '',
        ...edgeSteps,
      ].join('\n'),
      citations: pathRes.pathNodes.map((n) => n.path || n.id),
      relatedNodeIds: pathRes.pathNodes.map((n) => n.id),
    });
  }

  // 2. Blast Radius / Impact
  if (
    /\b(?:blast\s+radius|what\s+breaks|impact\s+of|who\s+imports|depends\s+on)\b/i.test(lower) &&
    graph
  ) {
    const target = extractBlastTarget(q, graph);
    if (!target) {
      return finalizeReply({
        intent: 'blast_radius',
        replyMarkdown: 'No target file or God Node was found in the Knowledge Graph yet.',
      });
    }
    const blast = getBlastRadius(graph, target, { maxDepth: 3 });
    if (!blast.found) {
      return finalizeReply({
        intent: 'blast_radius',
        replyMarkdown: blast.summary,
      });
    }
    const depLines = blast.affectedFiles
      .slice(0, 8)
      .map((n) => `- \`${n.path || n.label}\`${n.meta?.isTest ? ' *(test)*' : ''}`);
    const symNames = blast.affectedSymbols.slice(0, 6).map((s) => `\`${s.label}\``);
    const md = [
      `### Blast Radius: \`${blast.targetNode.path || blast.targetNode.label}\``,
      '',
      blast.summary,
      '',
      depLines.length > 0 ? '**Affected Files & Tests:**' : '**Affected Files:** None beyond this node.',
      ...depLines,
      symNames.length > 0 ? `\n**Defined/Related Symbols:** ${symNames.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    return finalizeReply({
      intent: 'blast_radius',
      replyMarkdown: md,
      citations: [
        blast.targetNode.path || blast.targetNode.id,
        ...blast.affectedFiles.slice(0, 6).map((n) => n.path || n.id),
      ],
      relatedNodeIds: [
        blast.targetNode.id,
        ...blast.transitiveNodes.slice(0, 10).map((n) => n.id),
      ],
    });
  }

  // 3. Coach deterministic questions (from coach.js)
  const coachKind = classifyQuestion(q);
  if (coachKind && analysis && entryCount > 0) {
    const coachRes = askCoach(q, analysis.entries || [], config || undefined);
    if (coachRes && coachRes.status === 'answered') {
      const claims = Array.isArray(coachRes.claims) ? coachRes.claims : [];
      const citations = claims.flatMap((c) => c.cited_entry_ids || []);
      const relatedNodes = citations.map((id) => `session:${id}`);
      const claimLines = claims
        .slice(0, 5)
        .map(
          (c) =>
            `- ${c.summary || c.text || ''} (${(c.cited_entry_ids || []).slice(0, 4).join(', ') || 'evidence'})`
        );
      return finalizeReply({
        intent: `coach:${coachKind}`,
        replyMarkdown: [coachRes.answer || '', '', ...claimLines].filter(Boolean).join('\n'),
        citations,
        relatedNodeIds: relatedNodes,
      });
    }
    if (coachRes && coachRes.status === 'insufficient_data') {
      return finalizeReply({
        intent: `coach:${coachKind}`,
        replyMarkdown: coachRes.answer || 'Insufficient logged session data for this coach question.',
      });
    }
  } else if (coachKind && entryCount === 0 && projectXray) {
    // 0-session completed-project graceful pivot!
    const diag = projectXray.diagnosticsSummary || {};
    const topFiles = (diag.topProblemFiles || [])
      .slice(0, 5)
      .map((f) => `- \`${f.path}\`: ${f.errors} error(s), ${f.warnings} warning(s)`);
    const hotspots = (projectXray.gitHistory?.hotspots || [])
      .slice(0, 5)
      .map((h) => `- \`${h.path}\`: ${h.touches} commit(s)`);
    return finalizeReply({
      intent: 'xray_diagnostics_fallback',
      replyMarkdown: [
        '### Completed Project Diagnostics & Risk Pivot (0 Logged Sessions Yet)',
        '',
        `No VibeLog sessions are recorded yet, so here are the **live workspace findings** from Project X-Ray:`,
        `- **Current Errors / Warnings:** ${diag.totalErrors || 0} error(s), ${diag.totalWarnings || 0} warning(s)`,
        ...(topFiles.length > 0 ? ['', '**Files with Diagnostics:**', ...topFiles] : []),
        ...(hotspots.length > 0 ? ['', '**Git Change Hotspots:**', ...hotspots] : []),
      ].join('\n'),
      citations: [
        ...(diag.topProblemFiles || []).slice(0, 4).map((f) => f.path),
        ...(projectXray.gitHistory?.hotspots || []).slice(0, 4).map((h) => h.path),
      ],
      relatedNodeIds: [
        ...(diag.topProblemFiles || []).slice(0, 4).map((f) => `file:${f.path}`),
        ...(projectXray.gitHistory?.hotspots || []).slice(0, 4).map((h) => `file:${h.path}`),
      ],
    });
  }

  // 4. Organized Multi-Chat Threads, Mistake Pinpoints & Behavior Learner
  if (
    /\b(?:mistake|wrong|given|expected|got|root\s+cause|pinpoint|context\s+drop|gap)\b/i.test(lower) &&
    gapReport
  ) {
    const gaps = Array.isArray(gapReport.gaps) ? gapReport.gaps : [];
    const lines =
      gaps.length > 0
        ? gaps.slice(0, 5).map(
            (g) =>
              `- **${g.rootCauseCategory}** (\`${g.file || 'workspace'}\`): **Expected:** ${g.expected} | **Root Cause:** ${g.rootCause} | **Fix:** ${g.fixRecipe}`
          )
        : ['No mistakes or active diagnostics detected yet.'];
    return finalizeReply({
      intent: 'mistakes',
      replyMarkdown: [
        `### Mistake Lab Pinpoints (${gapReport.totalGaps} issue(s), ${gapReport.criticalCount} high severity)`,
        '',
        ...lines,
      ].join('\n'),
      citations: gaps.slice(0, 5).map((g) => g.entryId || g.file).filter(Boolean),
      relatedNodeIds: gaps.slice(0, 5).map((g) => g.nodeId).filter(Boolean),
    });
  }

  if (
    /\b(?:organize|threads?|chat\s+history|multi[-\s]?chat|conversations?)\b/i.test(lower) &&
    organizedChats
  ) {
    const threads = Array.isArray(organizedChats.threads) ? organizedChats.threads : [];
    const lines =
      threads.length > 0
        ? threads.slice(0, 6).map(
            (t) =>
              `- **[${t.status.toUpperCase()}] ${t.title}** (\`${t.threadId}\`, ${t.entryCount} turns, score ${t.meanScore ?? 'n/a'})`
          )
        : ['No organized threads yet. Log or import chats to cluster threads.'];
    return finalizeReply({
      intent: 'chat_organizer',
      replyMarkdown: [
        `### Organized Multi-Chat Threads (${organizedChats.totalThreads} total: ${organizedChats.resolvedCount} resolved, ${organizedChats.stuckCount} stuck)`,
        '',
        ...lines,
      ].join('\n'),
      citations: threads.slice(0, 5).flatMap((t) => t.entryIds || []).slice(0, 8),
      relatedNodeIds: threads
        .slice(0, 5)
        .flatMap((t) => (t.filesTouched || []).slice(0, 1).map((f) => `file:${f}`)),
    });
  }

  if (
    /\b(?:habit|habits|behavior|behaviour|sweet\s+spot|better\s+prompts?|how\s+do\s+i\s+work)\b/i.test(lower) &&
    behaviorProfile
  ) {
    const sweet = behaviorProfile.promptSweetSpot || {};
    const recs = (behaviorProfile.recommendations || []).slice(0, 5).map((r) => `- ${r}`);
    return finalizeReply({
      intent: 'behavior',
      replyMarkdown: [
        `### AI User Behavior Profile (${behaviorProfile.sampleCount || 0} sessions analyzed)`,
        '',
        `- **Prompt Sweet Spot:** ${sweet.optimalMinChars || 120}–${sweet.optimalMaxChars || 400} chars (avg score: ${sweet.avgScoreInSweetSpot ?? 'n/a'})`,
        '',
        ...recs,
      ].join('\n'),
      citations: (behaviorProfile.frictionHabits || [])
        .flatMap((h) => h.evidenceEntryIds || [])
        .slice(0, 8),
    });
  }

  // 5. Plugin Intelligence Q&A
  if (/\b(?:plugin|plugins|extension|extensions|linter|linters)\b/i.test(lower) && pluginReport) {
    const sum = pluginReport.summary || {};
    const helpers = (pluginReport.plugins || [])
      .slice(0, 6)
      .map(
        (p) =>
          `- **${p.displayName || p.id}** (\`${p.role}\`): ${p.howItHelps || p.impactVerdict}`
      );
    return finalizeReply({
      intent: 'plugins',
      replyMarkdown: [
        '### Plugin Intelligence Summary',
        '',
        `- **Installed Third-Party Plugins:** ${sum.totalPlugins || 0} (${sum.activeInWorkspaceCount || 0} active)`,
        `- **Diagnostic Helpers:** ${sum.diagnosticHelpersCount || 0}`,
        sum.topErrorFixingPlugin ? `- **Top Error-Fixing Tool:** ${sum.topErrorFixingPlugin}` : '',
        '',
        ...helpers,
      ]
        .filter(Boolean)
        .join('\n'),
      citations: (pluginReport.plugins || []).slice(0, 6).map((p) => p.id),
      relatedNodeIds: (pluginReport.plugins || []).slice(0, 6).map((p) => `plugin:${p.id}`),
    });
  }

  // 5. Completed Project Architecture / God Nodes / Tech Stack
  if (
    /\b(?:explain|overview|completed\s+project|architecture|god\s+nodes?|main\s+files|tech\s+stack|subsystems?|communities|hotspots?|riskiest)\b/i.test(
      lower
    ) &&
    (projectXray || graph)
  ) {
    const godNodes = Array.isArray(graph?.godNodes) ? graph.godNodes : [];
    const communities = Array.isArray(graph?.communities) ? graph.communities : [];
    const stack = Array.isArray(projectXray?.techStack) ? projectXray.techStack : [];
    const hotspots = Array.isArray(projectXray?.gitHistory?.hotspots)
      ? projectXray.gitHistory.hotspots
      : [];

    const md = [
      `### Project Architecture & X-Ray: ${projectXray?.projectName || 'Workspace'}`,
      '',
      projectXray
        ? `- **Type & Stack:** ${projectXray.projectType} · ${stack.join(', ') || 'General'} (${projectXray.totalFiles} files)`
        : null,
      graph
        ? `- **Knowledge Graph:** ${graph.stats.nodeCount} nodes, ${graph.stats.edgeCount} edges (${graph.stats.extractedEdgeCount} EXTRACTED, ${graph.stats.inferredEdgeCount} INFERRED), ${graph.stats.communityCount} communities`
        : null,
      '',
      godNodes.length > 0 ? '**Top God Nodes (Highest Blast Radius):**' : null,
      ...godNodes
        .slice(0, 5)
        .map((gn) => `- \`${gn.path || gn.label}\` (degree ${gn.degree}, blast score ${gn.blastScore})`),
      communities.length > 0 ? '\n**Main Subsystems:**' : null,
      ...communities
        .slice(0, 5)
        .map((c) => `- **${c.label}** (${c.id}): ${c.nodeIds.length} nodes, cohesion ${c.cohesionScore}`),
      hotspots.length > 0 ? '\n**Top Git Hotspots:**' : null,
      ...hotspots.slice(0, 4).map((h) => `- \`${h.path}\` (${h.touches} commits)`),
    ]
      .filter((line) => line !== null)
      .join('\n');

    return finalizeReply({
      intent: 'architecture',
      replyMarkdown: md,
      citations: [
        ...godNodes.slice(0, 5).map((gn) => gn.path || gn.nodeId),
        ...hotspots.slice(0, 4).map((h) => h.path),
      ],
      relatedNodeIds: godNodes.slice(0, 6).map((gn) => gn.nodeId),
    });
  }

  // 6. General BM25 search recall
  const cleanSearchQuery = q.replace(/^(?:find|search|where\s+is|show\s+me)\s+/i, '').trim() || q;
  if (searchIndex) {
    const searchRes = searchAll(searchIndex, cleanSearchQuery, { limit: 6 });
    if (searchRes.results.length > 0) {
      const lines = searchRes.results.map(
        (r) => `- **[${r.type}] ${r.title}** (${r.subtitle}): ${r.snippet || ''}`
      );
      return finalizeReply({
        intent: 'search',
        replyMarkdown: [
          `### Offline Search Matches for "${cleanSearchQuery}"`,
          '',
          ...lines,
        ].join('\n'),
        citations: searchRes.results.map((r) => r.filePath || r.id),
        relatedNodeIds: searchRes.results.map((r) => r.nodeId),
      });
    }
  }

  return finalizeReply({
    intent: 'no_match',
    replyMarkdown: `No exact local matches found for "${q}". Try asking:\n- *"Explain this completed project"*\n- *"Show God Nodes"*\n- *"Blast radius of <filename>"*\n- *"How does <A> connect to <B>"*\n- *"Which plugins help most here?"*`,
  });
}

module.exports = {
  answerOfflineChat,
  extractBlastTarget,
  extractPathEndpoints,
};
