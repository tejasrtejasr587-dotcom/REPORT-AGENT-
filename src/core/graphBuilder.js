'use strict';

const path = require('node:path');
const { applyBuiltInRedaction } = require('./redactor');
const { createClock } = require('./time');

const MAX_SYMBOLS_PER_FILE = 14;
const MAX_RECENT_COMMIT_NODES = 15;
const MAX_PLUGIN_LINKED_FILES = 6;

function normalizePosix(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

/**
 * Extracts deterministic imports and top-level symbols from source/markdown text
 * without external AST parsers.
 */
function parseFileStructure(file) {
  const relPath = normalizePosix(file.path);
  const text = typeof file.text === 'string' ? file.text : '';
  const ext = (file.ext || path.posix.extname(relPath)).toLowerCase();

  const imports = [];
  const symbols = [];
  const seenSymbols = new Set();

  function addSymbol(name, kind) {
    if (!name || seenSymbols.has(name) || symbols.length >= MAX_SYMBOLS_PER_FILE) {
      return;
    }
    if (name.length < 2 || name.length > 80) {
      return;
    }
    seenSymbols.add(name);
    symbols.push({ name, kind });
  }

  if (!text) {
    return { imports, symbols };
  }

  if (['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx'].includes(ext)) {
    const reqRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(text)) !== null) {
      imports.push({ spec: m[1], kind: 'require' });
    }

    const impFromRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    while ((m = impFromRe.exec(text)) !== null) {
      imports.push({ spec: m[1], kind: 'esm' });
    }

    const dynImpRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dynImpRe.exec(text)) !== null) {
      imports.push({ spec: m[1], kind: 'dynamic' });
    }

    const fnRe = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm;
    while ((m = fnRe.exec(text)) !== null) {
      addSymbol(m[1], 'function');
    }

    const clsRe = /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm;
    while ((m = clsRe.exec(text)) !== null) {
      addSymbol(m[1], 'class');
    }

    const arrowRe =
      /^\s*(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/gm;
    while ((m = arrowRe.exec(text)) !== null) {
      addSymbol(m[1], 'function');
    }

    const exportObjMatch = /module\.exports\s*=\s*\{([\s\S]{1,1200}?)\}/m.exec(text);
    if (exportObjMatch) {
      const names = exportObjMatch[1].match(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b(?=\s*[,:\n}])/g) || [];
      for (const n of names) {
        addSymbol(n, 'export');
      }
    }
  } else if (ext === '.py') {
    let m;
    const fromRe = /^\s*from\s+(\.{0,3}[A-Za-z0-9_.]+)\s+import\b/gm;
    while ((m = fromRe.exec(text)) !== null) {
      imports.push({ spec: m[1], kind: 'py_from' });
    }
    const impRe = /^\s*import\s+([A-Za-z0-9_.,\s]+)$/gm;
    while ((m = impRe.exec(text)) !== null) {
      for (const part of m[1].split(',')) {
        const mod = part.trim().split(/\s+as\s+/i)[0].trim();
        if (mod) {
          imports.push({ spec: mod, kind: 'py_import' });
        }
      }
    }
    const defRe = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm;
    while ((m = defRe.exec(text)) !== null) {
      addSymbol(m[1], 'function');
    }
    const pyClsRe = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm;
    while ((m = pyClsRe.exec(text)) !== null) {
      addSymbol(m[1], 'class');
    }
  } else if (ext === '.md' || ext === '.mdx') {
    let m;
    const linkRe = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g;
    while ((m = linkRe.exec(text)) !== null) {
      if (!/^[a-z]+:\/\//i.test(m[1])) {
        imports.push({ spec: m[1], kind: 'md_link' });
      }
    }
    const headRe = /^#{1,2}\s+([^\r\n]{2,64})$/gm;
    while ((m = headRe.exec(text)) !== null) {
      addSymbol(m[1].trim(), 'heading');
    }
  } else if (path.posix.basename(relPath).toLowerCase() === 'package.json') {
    try {
      const pkg = JSON.parse(text);
      if (typeof pkg.main === 'string' && pkg.main.trim()) {
        const mainSpec = pkg.main.trim().startsWith('.') ? pkg.main.trim() : `./${pkg.main.trim()}`;
        imports.push({ spec: mainSpec, kind: 'manifest_main' });
      }
    } catch {
      // Ignore invalid JSON safely
    }
  }

  return { imports, symbols };
}

function resolveImportToFile(sourceRelPath, importInfo, fileSet) {
  const spec = String(importInfo.spec || '').trim();
  if (!spec) {
    return null;
  }

  // Relative JS/TS/MD paths
  if (spec.startsWith('./') || spec.startsWith('../') || importInfo.kind === 'md_link') {
    const dir = path.posix.dirname(sourceRelPath);
    const joined = normalizePosix(dir === '.' ? spec : path.posix.join(dir, spec));
    const candidates = [
      joined,
      `${joined}.js`,
      `${joined}.cjs`,
      `${joined}.mjs`,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}.jsx`,
      `${joined}.json`,
      `${joined}.py`,
      `${joined}/index.js`,
      `${joined}/index.ts`,
      `${joined}/index.jsx`,
      `${joined}/index.tsx`,
      `${joined}/__init__.py`,
    ];
    for (const cand of candidates) {
      if (fileSet.has(cand) && cand !== sourceRelPath) {
        return { targetPath: cand, confidence: 'EXTRACTED' };
      }
    }
    return null;
  }

  // Python relative dot imports (e.g. `.utils`)
  if (importInfo.kind === 'py_from' && spec.startsWith('.')) {
    const dotMatch = /^(\.+)(.*)$/.exec(spec);
    if (dotMatch) {
      const upCount = Math.max(0, dotMatch[1].length - 1);
      let baseDir = path.posix.dirname(sourceRelPath);
      for (let i = 0; i < upCount; i += 1) {
        baseDir = path.posix.dirname(baseDir);
      }
      const modSub = dotMatch[2].replace(/\./g, '/');
      const joined = normalizePosix(baseDir === '.' ? modSub : path.posix.join(baseDir, modSub));
      for (const cand of [`${joined}.py`, `${joined}/__init__.py`]) {
        if (fileSet.has(cand) && cand !== sourceRelPath) {
          return { targetPath: cand, confidence: 'EXTRACTED' };
        }
      }
    }
    return null;
  }

  // Non-relative Python package path match against workspace
  if (importInfo.kind === 'py_from' || importInfo.kind === 'py_import') {
    const modPath = spec.replace(/\./g, '/');
    for (const cand of [`${modPath}.py`, `src/${modPath}.py`, `${modPath}/__init__.py`]) {
      if (fileSet.has(cand) && cand !== sourceRelPath) {
        return { targetPath: cand, confidence: 'INFERRED' };
      }
    }
  }

  return null;
}

function directoryLabelForPath(relPath) {
  const parts = normalizePosix(relPath).split('/');
  if (parts.length <= 1) return 'root';
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}

function detectCommunitiesDeterministic(nodes, edges) {
  if (nodes.length === 0) {
    return [];
  }

  const adjacency = new Map();
  for (const n of nodes) {
    adjacency.set(n.id, []);
  }
  for (const e of edges) {
    if (adjacency.has(e.source) && adjacency.has(e.target) && e.source !== e.target) {
      const edgeWeight = e.confidence === 'EXTRACTED' ? 2 : 1;
      adjacency.get(e.source).push({ neighbor: e.target, weight: edgeWeight });
      adjacency.get(e.target).push({ neighbor: e.source, weight: edgeWeight });
    }
  }

  const labelOf = new Map();
  const orderedIds = nodes.map((n) => n.id).sort((a, b) => a.localeCompare(b));
  for (const n of nodes) {
    if (n.kind === 'file' && n.path) {
      labelOf.set(n.id, `dir:${directoryLabelForPath(n.path)}`);
    } else if (n.path) {
      labelOf.set(n.id, `dir:${directoryLabelForPath(n.path)}`);
    } else {
      labelOf.set(n.id, `kind:${n.kind}`);
    }
  }

  for (let iter = 0; iter < 8; iter += 1) {
    const nextLabels = new Map(labelOf);
    for (const nodeId of orderedIds) {
      const neighbors = adjacency.get(nodeId) || [];
      if (neighbors.length === 0) {
        continue;
      }
      const scores = new Map();
      // Slight self-bias maintains module stability while merging tight neighbors
      const currentLbl = labelOf.get(nodeId);
      scores.set(currentLbl, 0.5);
      for (const nb of neighbors) {
        const nbLbl = labelOf.get(nb.neighbor);
        scores.set(nbLbl, (scores.get(nbLbl) || 0) + nb.weight);
      }
      let bestLabel = currentLbl;
      let bestScore = -1;
      for (const [lbl, sc] of scores.entries()) {
        if (sc > bestScore || (sc === bestScore && lbl.localeCompare(bestLabel) < 0)) {
          bestScore = sc;
          bestLabel = lbl;
        }
      }
      nextLabels.set(nodeId, bestLabel);
    }
    for (const [k, v] of nextLabels.entries()) {
      labelOf.set(k, v);
    }
  }

  const groups = new Map();
  for (const n of nodes) {
    const lbl = labelOf.get(n.id);
    if (!groups.has(lbl)) {
      groups.set(lbl, []);
    }
    groups.get(lbl).push(n.id);
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const rawCommunities = [];

  for (const [rawLabel, memberIds] of groups.entries()) {
    memberIds.sort((a, b) => a.localeCompare(b));
    const memberSet = new Set(memberIds);
    const kindCounts = {};
    const dirCounts = new Map();

    for (const id of memberIds) {
      const n = nodeById.get(id);
      kindCounts[n.kind] = (kindCounts[n.kind] || 0) + 1;
      if (n.kind === 'file' && n.path) {
        const d = directoryLabelForPath(n.path);
        dirCounts.set(d, (dirCounts.get(d) || 0) + 1);
      }
    }

    let humanLabel = rawLabel.replace(/^(?:dir|kind):/, '');
    if (dirCounts.size > 0) {
      const topDir = Array.from(dirCounts.entries()).sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return a[0].localeCompare(b[0]);
      })[0][0];
      humanLabel = topDir;
    }

    let internalEdges = 0;
    let boundaryEdges = 0;
    for (const e of edges) {
      const inSrc = memberSet.has(e.source);
      const inDst = memberSet.has(e.target);
      if (inSrc && inDst) internalEdges += 1;
      else if (inSrc || inDst) boundaryEdges += 1;
    }
    const cohesionScore =
      internalEdges + boundaryEdges > 0
        ? Number((internalEdges / (internalEdges + boundaryEdges)).toFixed(2))
        : 1;

    rawCommunities.push({
      rawLabel,
      label: humanLabel,
      nodeIds: memberIds,
      topKinds: kindCounts,
      cohesionScore,
    });
  }

  rawCommunities.sort((a, b) => {
    if (b.nodeIds.length !== a.nodeIds.length) return b.nodeIds.length - a.nodeIds.length;
    return a.label.localeCompare(b.label);
  });

  const communities = rawCommunities.map((c, idx) => {
    const cid = `community-${idx + 1}`;
    for (const id of c.nodeIds) {
      const node = nodeById.get(id);
      if (node) {
        node.communityId = cid;
      }
    }
    return {
      id: cid,
      label: c.label,
      nodeIds: c.nodeIds,
      topKinds: c.topKinds,
      cohesionScore: c.cohesionScore,
    };
  });

  return communities;
}

/**
 * Builds a deterministic Graphify-style Knowledge Graph combining codebase structure,
 * Git hotspots, telemetry sessions, diagnostics/errors, lessons, and installed plugins.
 */
function buildKnowledgeGraph({
  projectXray = null,
  scannedFiles = null,
  entries = [],
  pluginReport = null,
  lessonsText = '',
  clock = createClock(),
} = {}) {
  const files = Array.isArray(scannedFiles)
    ? scannedFiles
    : Array.isArray(projectXray?.scannedFiles)
      ? projectXray.scannedFiles
      : [];

  const nodesMap = new Map();
  const edgesMap = new Map();

  function ensureNode(node) {
    if (!node || !node.id) return null;
    if (!nodesMap.has(node.id)) {
      nodesMap.set(node.id, {
        id: node.id,
        kind: node.kind,
        label: node.label,
        path: node.path ?? null,
        communityId: 'community-1',
        weight: typeof node.weight === 'number' ? node.weight : 1,
        degree: 0,
        isGodNode: false,
        meta: node.meta || {},
      });
    } else if (node.meta) {
      const existing = nodesMap.get(node.id);
      existing.meta = { ...existing.meta, ...node.meta };
      if (typeof node.weight === 'number' && node.weight > existing.weight) {
        existing.weight = node.weight;
      }
    }
    return nodesMap.get(node.id);
  }

  function addEdge(source, target, relation, confidence = 'EXTRACTED') {
    if (!source || !target || source === target) return;
    if (!nodesMap.has(source) || !nodesMap.has(target)) return;
    const key = `${source}::${target}::${relation}`;
    const existing = edgesMap.get(key);
    if (existing) {
      if (existing.confidence !== 'EXTRACTED' && confidence === 'EXTRACTED') {
        existing.confidence = 'EXTRACTED';
      }
      return;
    }
    edgesMap.set(key, {
      id: `e_${edgesMap.size + 1}`,
      source,
      target,
      relation,
      confidence: confidence === 'INFERRED' ? 'INFERRED' : 'EXTRACTED',
    });
  }

  const normalizedFiles = files.map((f) => ({
    ...f,
    path: normalizePosix(f.path),
  }));
  const fileSet = new Set(normalizedFiles.map((f) => f.path));

  const hotspotByPath = new Map();
  if (Array.isArray(projectXray?.gitHistory?.hotspots)) {
    for (const h of projectXray.gitHistory.hotspots) {
      hotspotByPath.set(normalizePosix(h.path), h);
    }
  }

  // 1. File + Symbol nodes & import/definition edges
  const parsedByFile = new Map();
  for (const file of normalizedFiles) {
    const hotspot = hotspotByPath.get(file.path);
    const parsed = parseFileStructure(file);
    parsedByFile.set(file.path, parsed);

    const fileId = `file:${file.path}`;
    ensureNode({
      id: fileId,
      kind: 'file',
      label: path.posix.basename(file.path),
      path: file.path,
      weight: 1 + (hotspot ? hotspot.touches * 0.5 : 0),
      meta: {
        language: file.language || 'Unknown',
        bytes: file.bytes || 0,
        touches: hotspot ? hotspot.touches : 0,
        symbolCount: parsed.symbols.length,
        isTest: /(?:^|\/)tests?\/|\.test\.|_test\./i.test(file.path),
      },
    });

    for (const sym of parsed.symbols) {
      const symId = `symbol:${file.path}::${sym.name}`;
      ensureNode({
        id: symId,
        kind: 'symbol',
        label: sym.name,
        path: file.path,
        weight: 0.8,
        meta: { symbolKind: sym.kind, file: file.path },
      });
      addEdge(
        fileId,
        symId,
        sym.kind === 'export' ? 'EXPORTS_SYMBOL' : 'DEFINES',
        'EXTRACTED'
      );
    }
  }

  for (const file of normalizedFiles) {
    const parsed = parsedByFile.get(file.path);
    if (!parsed) continue;
    const srcId = `file:${file.path}`;
    for (const imp of parsed.imports) {
      const resolved = resolveImportToFile(file.path, imp, fileSet);
      if (resolved) {
        const relName = imp.kind === 'md_link' ? 'LINKS_TO' : 'IMPORTS';
        addEdge(srcId, `file:${resolved.targetPath}`, relName, resolved.confidence);
      }
    }
  }

  // 2. Git commit nodes & co-change edges (great for completed projects with 0 sessions)
  const commitFilesList = Array.isArray(projectXray?.gitHistory?.commitFiles)
    ? projectXray.gitHistory.commitFiles
    : [];
  const coChangeCounts = new Map();
  for (let i = 0; i < commitFilesList.length; i += 1) {
    const commit = commitFilesList[i];
    const changedWorkspaceFiles = (commit.files || []).filter((fp) => fileSet.has(fp));
    if (i < MAX_RECENT_COMMIT_NODES && changedWorkspaceFiles.length > 0) {
      const commitId = `commit:${commit.hash}`;
      ensureNode({
        id: commitId,
        kind: 'commit',
        label: commit.hash.slice(0, 7),
        path: null,
        weight: 1,
        meta: {
          hash: commit.hash,
          date: commit.date,
          message: applyBuiltInRedaction(commit.message || '').text,
        },
      });
      for (const fp of changedWorkspaceFiles.slice(0, 10)) {
        addEdge(commitId, `file:${fp}`, 'MODIFIED_WITH', 'EXTRACTED');
      }
    }
    for (let a = 0; a < Math.min(changedWorkspaceFiles.length, 8); a += 1) {
      for (let b = a + 1; b < Math.min(changedWorkspaceFiles.length, 8); b += 1) {
        const [f1, f2] = [changedWorkspaceFiles[a], changedWorkspaceFiles[b]].sort();
        const k = `${f1}::${f2}`;
        coChangeCounts.set(k, (coChangeCounts.get(k) || 0) + 1);
      }
    }
  }
  for (const [pairKey, count] of coChangeCounts.entries()) {
    if (count >= 2) {
      const [f1, f2] = pairKey.split('::');
      addEdge(`file:${f1}`, `file:${f2}`, 'MODIFIED_WITH', 'INFERRED');
    }
  }

  // 3. Current workspace diagnostics
  const diagItems = Array.isArray(projectXray?.diagnosticsSummary?.items)
    ? projectXray.diagnosticsSummary.items
    : [];
  for (const item of diagItems) {
    const filePath = normalizePosix(item.file || '');
    const errKey = `${item.source || 'ide'}:${item.code || 'UNKNOWN'}`;
    const errId = `error:${errKey}`;
    ensureNode({
      id: errId,
      kind: 'error',
      label: errKey,
      path: fileSet.has(filePath) ? filePath : null,
      weight: item.severity === 'error' ? 1.5 : 0.9,
      meta: {
        source: item.source || 'ide',
        code: item.code || 'UNKNOWN',
        severity: item.severity || 'error',
      },
    });
    if (fileSet.has(filePath)) {
      const fileNode = nodesMap.get(`file:${filePath}`);
      if (fileNode) {
        fileNode.meta.errorCount = (fileNode.meta.errorCount || 0) + 1;
      }
      addEdge(`file:${filePath}`, errId, 'CAUSED_ERROR', 'EXTRACTED');
    }
  }

  // 4. VibeLog session entries
  const safeEntries = Array.isArray(entries) ? entries.slice(-40) : [];
  for (const entry of safeEntries) {
    if (!entry || !entry.entry_id) continue;
    const sessId = `session:${entry.entry_id}`;
    const cleanSummary = entry.summary
      ? applyBuiltInRedaction(entry.summary).text
      : entry.category || entry.rating || entry.entry_id;
    ensureNode({
      id: sessId,
      kind: 'session',
      label: String(cleanSummary).slice(0, 48),
      path: entry.active_file ? normalizePosix(entry.active_file) : null,
      weight: 1.1,
      meta: {
        entry_id: entry.entry_id,
        rating: entry.rating || null,
        score: entry.score ?? null,
        category: entry.category || null,
      },
    });

    const touched = new Set();
    if (entry.active_file) touched.add(normalizePosix(entry.active_file));
    if (Array.isArray(entry.git?.files_touched)) {
      for (const f of entry.git.files_touched) touched.add(normalizePosix(f));
    }
    for (const fp of touched) {
      if (fileSet.has(fp)) {
        addEdge(sessId, `file:${fp}`, 'MODIFIED_WITH', 'EXTRACTED');
      }
    }

    if (Array.isArray(entry.diagnostics?.error_codes_added)) {
      for (const code of entry.diagnostics.error_codes_added.slice(0, 6)) {
        const errId = `error:${code}`;
        ensureNode({
          id: errId,
          kind: 'error',
          label: code,
          path: null,
          weight: 1.2,
          meta: { code },
        });
        addEdge(sessId, errId, 'CAUSED_ERROR', 'EXTRACTED');
      }
    }

    if (entry.lesson_version) {
      const lessonId = `symbol:LESSONS.md::${entry.lesson_version}`;
      if (fileSet.has('.vibelog/LESSONS.md') || fileSet.has('docs/ENGINEERING_LESSONS.md')) {
        const targetLessonFile = fileSet.has('docs/ENGINEERING_LESSONS.md')
          ? 'file:docs/ENGINEERING_LESSONS.md'
          : 'file:.vibelog/LESSONS.md';
        addEdge(sessId, targetLessonFile, 'LEARNED_FROM', 'EXTRACTED');
      } else if (nodesMap.has(lessonId)) {
        addEdge(sessId, lessonId, 'LEARNED_FROM', 'EXTRACTED');
      }
    }

    if (Array.isArray(entry.plugins?.activated_in_session)) {
      for (const pid of entry.plugins.activated_in_session) {
        ensureNode({
          id: `plugin:${pid}`,
          kind: 'plugin',
          label: pid,
          path: null,
          weight: 1,
          meta: { id: pid },
        });
        addEdge(sessId, `plugin:${pid}`, 'USES_PLUGIN', 'EXTRACTED');
      }
    }
  }

  // 5. Plugin nodes + file-type / diagnostic correlations
  const pluginsList = Array.isArray(pluginReport?.plugins) ? pluginReport.plugins : [];
  for (const p of pluginsList) {
    if (!p || !p.id) continue;
    const plugId = `plugin:${p.id}`;
    ensureNode({
      id: plugId,
      kind: 'plugin',
      label: p.displayName || p.id,
      path: null,
      weight: 1 + Math.min(3, (p.errorsCaughtOrFixed || 0) * 0.4),
      meta: {
        id: p.id,
        role: p.role || 'Utility',
        errorsCaughtOrFixed: p.errorsCaughtOrFixed || 0,
        topFileTypes: p.topFileTypes || [],
      },
    });

    const exts = new Set(Array.isArray(p.topFileTypes) ? p.topFileTypes : []);
    if (exts.size > 0) {
      let linked = 0;
      for (const file of normalizedFiles) {
        if (exts.has(file.ext)) {
          addEdge(plugId, `file:${file.path}`, 'USES_PLUGIN', 'INFERRED');
          linked += 1;
          if (linked >= MAX_PLUGIN_LINKED_FILES) break;
        }
      }
    }
  }

  // 6. Lessons text file cross-references (`INFERRED` / `EXTRACTED`)
  if (typeof lessonsText === 'string' && lessonsText.trim()) {
    const lessonFilePath = fileSet.has('docs/ENGINEERING_LESSONS.md')
      ? 'docs/ENGINEERING_LESSONS.md'
      : fileSet.has('.vibelog/LESSONS.md')
        ? '.vibelog/LESSONS.md'
        : null;
    if (lessonFilePath) {
      for (const file of normalizedFiles) {
        if (file.path !== lessonFilePath && lessonsText.includes(file.path)) {
          addEdge(`file:${lessonFilePath}`, `file:${file.path}`, 'LEARNED_FROM', 'EXTRACTED');
        }
      }
    }
  }

  // 7. Compute degrees, God Nodes, and Communities
  const nodes = Array.from(nodesMap.values());
  const edges = Array.from(edgesMap.values());

  for (const edge of edges) {
    const src = nodesMap.get(edge.source);
    const dst = nodesMap.get(edge.target);
    if (src) src.degree += 1;
    if (dst) dst.degree += 1;
  }

  const candidateGodTargets = nodes.filter((n) => n.kind === 'file');
  const godPool = candidateGodTargets.length > 0 ? candidateGodTargets : nodes;
  const scoredGodPool = godPool
    .map((n) => {
      const blastScore = Number(
        (
          n.degree * 2 +
          (n.meta?.touches || 0) * 0.75 +
          (n.meta?.symbolCount || 0) * 0.2 +
          (n.meta?.errorCount || 0) * 1.5
        ).toFixed(2)
      );
      return { node: n, blastScore };
    })
    .sort((a, b) => {
      if (b.blastScore !== a.blastScore) return b.blastScore - a.blastScore;
      return a.node.id.localeCompare(b.node.id);
    });

  const maxGodNodes = Math.min(8, Math.max(1, Math.ceil(godPool.length * 0.15)));
  const godNodes = [];
  for (const item of scoredGodPool) {
    if (godNodes.length >= maxGodNodes) break;
    if (item.node.degree === 0 && item.blastScore <= 1) continue;
    item.node.isGodNode = true;
    godNodes.push({
      nodeId: item.node.id,
      label: item.node.label,
      kind: item.node.kind,
      path: item.node.path,
      blastScore: item.blastScore,
      degree: item.node.degree,
      communityId: item.node.communityId,
    });
  }

  const communities = detectCommunitiesDeterministic(nodes, edges);
  // Sync final communityIds onto godNodes
  for (const gn of godNodes) {
    const node = nodesMap.get(gn.nodeId);
    if (node) gn.communityId = node.communityId;
  }

  let extractedEdgeCount = 0;
  let inferredEdgeCount = 0;
  for (const e of edges) {
    if (e.confidence === 'EXTRACTED') extractedEdgeCount += 1;
    else inferredEdgeCount += 1;
  }

  return {
    version: 1,
    generatedAt: clock.nowIso(),
    stats: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      extractedEdgeCount,
      inferredEdgeCount,
      communityCount: communities.length,
    },
    nodes,
    edges,
    communities,
    godNodes,
  };
}

function resolveGraphNode(graph, query) {
  if (!graph || !Array.isArray(graph.nodes) || !query) {
    return null;
  }
  const q = String(query).trim();
  if (!q) return null;
  const qLower = q.toLowerCase();
  const qNorm = normalizePosix(qLower);

  const kindPriority = { file: 0, symbol: 1, plugin: 2, session: 3, error: 4, commit: 5 };
  const byPriority = [...graph.nodes].sort((a, b) => {
    const pa = kindPriority[a.kind] ?? 9;
    const pb = kindPriority[b.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.id.localeCompare(b.id);
  });

  return (
    byPriority.find((n) => n.id === q) ||
    byPriority.find((n) => n.path && n.path.toLowerCase() === qNorm) ||
    byPriority.find((n) => n.label.toLowerCase() === qLower) ||
    byPriority.find((n) => n.path && n.path.toLowerCase().endsWith(`/${qNorm}`)) ||
    byPriority.find((n) => n.path && n.path.toLowerCase().includes(qNorm)) ||
    byPriority.find((n) => n.label.toLowerCase().includes(qLower)) ||
    null
  );
}

/**
 * Finds the shortest path between two graph nodes via deterministic BFS.
 */
function findShortestPath(graph, fromQuery, toQuery) {
  const fromNode = resolveGraphNode(graph, fromQuery);
  const toNode = resolveGraphNode(graph, toQuery);
  if (!fromNode || !toNode) {
    return {
      found: false,
      fromNode,
      toNode,
      hops: 0,
      pathNodes: [],
      pathEdges: [],
    };
  }

  if (fromNode.id === toNode.id) {
    return {
      found: true,
      fromNode,
      toNode,
      hops: 0,
      pathNodes: [fromNode],
      pathEdges: [],
    };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const adj = new Map();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    if (adj.has(e.source) && adj.has(e.target)) {
      adj.get(e.source).push({ next: e.target, edge: e });
      adj.get(e.target).push({ next: e.source, edge: e });
    }
  }
  for (const list of adj.values()) {
    list.sort((a, b) => a.next.localeCompare(b.next));
  }

  const queue = [fromNode.id];
  const visited = new Set([fromNode.id]);
  const parent = new Map();

  let hit = false;
  while (queue.length > 0) {
    const curr = queue.shift();
    if (curr === toNode.id) {
      hit = true;
      break;
    }
    for (const step of adj.get(curr) || []) {
      if (!visited.has(step.next)) {
        visited.add(step.next);
        parent.set(step.next, { prev: curr, edge: step.edge });
        queue.push(step.next);
      }
    }
  }

  if (!hit) {
    return {
      found: false,
      fromNode,
      toNode,
      hops: 0,
      pathNodes: [],
      pathEdges: [],
    };
  }

  const pathNodes = [];
  const pathEdges = [];
  let cursor = toNode.id;
  while (cursor) {
    pathNodes.unshift(nodeById.get(cursor));
    const p = parent.get(cursor);
    if (!p) break;
    pathEdges.unshift(p.edge);
    cursor = p.prev;
  }

  return {
    found: true,
    fromNode,
    toNode,
    hops: pathEdges.length,
    pathNodes,
    pathEdges,
  };
}

/**
 * Computes direct and transitive blast radius for editing a target file or symbol.
 */
function getBlastRadius(graph, targetQuery, options = {}) {
  const maxDepth =
    typeof options.maxDepth === 'number' && options.maxDepth >= 1 ? options.maxDepth : 3;
  const targetNode = resolveGraphNode(graph, targetQuery);
  if (!targetNode) {
    return {
      found: false,
      targetNode: null,
      maxDepth,
      directDependents: [],
      directDependencies: [],
      affectedFiles: [],
      affectedTests: [],
      affectedSymbols: [],
      affectedErrors: [],
      transitiveNodes: [],
      edges: [],
      impactCount: 0,
      summary: `Target "${targetQuery}" was not found in the knowledge graph.`,
    };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const incoming = new Map();
  const outgoing = new Map();
  for (const n of graph.nodes) {
    incoming.set(n.id, []);
    outgoing.set(n.id, []);
  }
  for (const e of graph.edges) {
    if (outgoing.has(e.source)) outgoing.get(e.source).push(e);
    if (incoming.has(e.target)) incoming.get(e.target).push(e);
  }

  const directDependents = (incoming.get(targetNode.id) || [])
    .map((e) => nodeById.get(e.source))
    .filter(Boolean);
  const directDependencies = (outgoing.get(targetNode.id) || [])
    .map((e) => nodeById.get(e.target))
    .filter(Boolean);

  // Traverse direct definitions first, plus multi-hop dependents (reverse IMPORTS/LINKS)
  const visited = new Set([targetNode.id]);
  const visitedEdges = [];
  const queue = [{ id: targetNode.id, depth: 0 }];
  const transitiveNodes = [];

  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (depth >= maxDepth) continue;

    // Dependents pointing INTO `id` propagate blast impact outward
    for (const e of incoming.get(id) || []) {
      visitedEdges.push(e);
      if (!visited.has(e.source)) {
        visited.add(e.source);
        const srcNode = nodeById.get(e.source);
        if (srcNode) {
          transitiveNodes.push(srcNode);
          queue.push({ id: srcNode.id, depth: depth + 1 });
        }
      }
    }

    // Also include symbols/errors/files directly linked out at depth 0
    if (depth === 0) {
      for (const e of outgoing.get(id) || []) {
        visitedEdges.push(e);
        if (!visited.has(e.target)) {
          visited.add(e.target);
          const dstNode = nodeById.get(e.target);
          if (dstNode) {
            transitiveNodes.push(dstNode);
          }
        }
      }
    }
  }

  const affectedFiles = transitiveNodes.filter((n) => n.kind === 'file');
  const affectedTests = affectedFiles.filter((n) => Boolean(n.meta?.isTest));
  const affectedSymbols = transitiveNodes.filter((n) => n.kind === 'symbol');
  const affectedErrors = transitiveNodes.filter((n) => n.kind === 'error');

  return {
    found: true,
    targetNode,
    maxDepth,
    directDependents,
    directDependencies,
    affectedFiles,
    affectedTests,
    affectedSymbols,
    affectedErrors,
    transitiveNodes,
    edges: visitedEdges,
    impactCount: transitiveNodes.length,
    summary: `Editing ${targetNode.path || targetNode.label} touches ${affectedFiles.length} related file(s) (${affectedTests.length} test(s)), ${affectedSymbols.length} symbol(s), and ${affectedErrors.length} tracked error(s) within ${maxDepth} hops.`,
  };
}

/**
 * Formats the Knowledge Graph into Markdown (`GRAPH_REPORT.md`).
 */
function formatGraphReportMarkdown(graph) {
  if (!graph || !graph.stats) {
    return '# Knowledge Graph Report\n\nNo graph data available.\n';
  }

  const lines = [
    '# Knowledge Graph Report',
    '',
    `- **Generated:** ${graph.generatedAt || 'unknown'}`,
    `- **Nodes:** ${graph.stats.nodeCount}`,
    `- **Edges:** ${graph.stats.edgeCount} (${graph.stats.extractedEdgeCount} EXTRACTED, ${graph.stats.inferredEdgeCount} INFERRED)`,
    `- **Communities:** ${graph.stats.communityCount}`,
    '',
    '## God Nodes (Highest Blast Radius)',
    '',
  ];

  if (Array.isArray(graph.godNodes) && graph.godNodes.length > 0) {
    lines.push('| Node | Path | Degree | Blast Score | Community |', '| --- | --- | ---: | ---: | --- |');
    for (const gn of graph.godNodes) {
      lines.push(
        `| ${gn.label} | \`${gn.path || gn.nodeId}\` | ${gn.degree} | ${gn.blastScore} | ${gn.communityId} |`
      );
    }
    lines.push('');
  } else {
    lines.push('No high-degree hub nodes detected yet.', '');
  }

  lines.push('## Detected Subsystems / Communities', '');
  if (Array.isArray(graph.communities) && graph.communities.length > 0) {
    for (const c of graph.communities.slice(0, 12)) {
      lines.push(
        `- **${c.id} (${c.label})**: ${c.nodeIds.length} node(s), cohesion ${c.cohesionScore}`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  buildKnowledgeGraph,
  findShortestPath,
  formatGraphReportMarkdown,
  getBlastRadius,
  parseFileStructure,
  resolveGraphNode,
};
