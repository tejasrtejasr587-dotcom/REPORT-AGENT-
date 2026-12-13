'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { analyzeEntries } = require('./analyzer');
const { DEFAULT_CONFIG } = require('./config');
const { generateSummaryText } = require('./export');
const { withWriteLock } = require('./lock');
const { assertPathInsideDir } = require('./media');
const { applyBuiltInRedaction, createRedactor } = require('./redactor');
const { resolveTheme } = require('./themes');
const { createClock } = require('./time');

const ILLEGAL_XML_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

/**
 * Strips illegal XML 1.0 control bytes and escapes XML special characters cleanly.
 */
function sanitizeXmlText(value) {
  return String(value ?? '')
    .replace(ILLEGAL_XML_CHARS_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtmlBasic(value) {
  return String(value ?? '')
    .replace(/https?:\/\//gi, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Unsigned IEEE 802.3 CRC-32 returning strictly uint32 (`>>> 0`).
 */
function computeCrc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Packs XML/text entries cleanly into a valid standard ZIP archive using only Node built-in `zlib`.
 */
function buildMinimalZipBuffer(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const cleanName = String(item.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const compressedBuf = zlib.deflateRawSync(rawBuf);
    const crc = computeCrc32(rawBuf);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedBuf.length >>> 0, 18);
    localHeader.writeUInt32LE(rawBuf.length >>> 0, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressedBuf);

    // Central Directory Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedBuf.length >>> 0, 20);
    centralHeader.writeUInt32LE(rawBuf.length >>> 0, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset >>> 0, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildPresentationSlidesData({
  analysis,
  projectXray = null,
  graph = null,
  pluginReport = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  projectJourney = null,
}) {
  const s = analysis?.summary || { totalEntries: 0, overallMeanScore: null, totalErrorsFixed: 0, totalErrorsAdded: 0 };
  const projectName = projectXray?.projectName || 'Workspace';
  const stack = (projectXray?.techStack || []).slice(0, 6).join(', ') || 'General Codebase';
  const godList = (graph?.godNodes || []).slice(0, 5).map((g) => `${g.path || g.label} (deg ${g.degree}, blast ${g.blastScore})`);
  const threadsList = (organizedChats?.threads || []).slice(0, 4).map((t) => `[${t.status.toUpperCase()}] ${t.title} (${t.entryCount} turns)`);
  const topGaps = (gapReport?.gaps || []).slice(0, 3).map(
    (g) => `${g.rootCauseCategory} in ${g.file || 'workspace'} — Expected: ${String(g.expected || '').slice(0, 65)} | Got: ${String(g.got || '').split('\n')[0].slice(0, 75)}`
  );
  const habits = (behaviorProfile?.recommendations || []).slice(0, 4);
  const topPlugins = (pluginReport?.plugins || []).slice(0, 4).map((p) => `${p.displayName || p.id} (${p.role}): ${p.errorsCaughtOrFixed || 0} errors caught/fixed`);

  const branches = projectJourney?.branches;
  const origin = projectJourney?.originToNow;
  const focus = projectJourney?.focusAudit;
  const howToUse = projectJourney?.howToUse;
  const branchSummaryLine = branches?.items?.length
    ? `Active Branch: ${branches.currentBranch || 'n/a'} (${branches.items.length} branch(es), ${(branches.syncWarnings || []).length} sync alert(s))`
    : null;
  const originSummaryLine = origin?.started?.genesisDate
    ? `Started ${origin.started.genesisDate.slice(0, 10)} -> Now: v${origin.goingNow?.version || 'local'} (${origin.goingNow?.totalCommits || 0} commits)`
    : null;
  const focusVerdictLine = focus
    ? `Focus Verdict: ${focus.verdict} — ${String(focus.summary || '').slice(0, 110)}`
    : null;
  const howToUseLine = howToUse?.quickStartSteps?.[0]
    ? `How To Use: ${String(howToUse.quickStartSteps[0]).slice(0, 120)}`
    : null;

  return [
    {
      title: `VibeLog Report: ${projectName}`,
      subtitle: `${projectXray?.projectType || 'Project'} · ${stack}`,
      bullets: [
        `Scanned Files: ${projectXray?.totalFiles ?? 0} | Commits Indexed: ${projectXray?.gitHistory?.totalCommitsScanned ?? 0}`,
        `Logged Sessions: ${s.totalEntries} | Mean Score: ${s.overallMeanScore !== null ? s.overallMeanScore.toFixed(1) : 'n/a'}`,
        `Diagnostics Tracked: Fixed ${s.totalErrorsFixed} / Added ${s.totalErrorsAdded}`,
        ...(originSummaryLine ? [originSummaryLine] : []),
      ],
      notes: `Executive title slide covering ${projectName} stack (${stack}) and project baseline.`,
    },
    {
      title: 'Project X-Ray, Journey & Branches',
      subtitle: 'Codebase structure, branch sync health & Git change cadence',
      bullets: [
        `Primary Entrypoints: ${(projectXray?.entrypoints || []).slice(0, 4).join(', ') || 'Auto-discovered'}`,
        `Top Hotspot: ${projectXray?.gitHistory?.hotspots?.[0] ? `${projectXray.gitHistory.hotspots[0].path} (${projectXray.gitHistory.hotspots[0].touches} commits)` : 'Non-git or initial repository'}`,
        `Live Workspace Errors: ${projectXray?.diagnosticsSummary?.totalErrors ?? 0} error(s), ${projectXray?.diagnosticsSummary?.totalWarnings ?? 0} warning(s)`,
        ...(branchSummaryLine ? [branchSummaryLine] : []),
      ],
      notes: 'Highlights structural entrypoints, active Git branches, hotspots, and live editor diagnostics.',
    },
    {
      title: 'Knowledge Graph & God Nodes',
      subtitle: `${graph?.stats?.nodeCount ?? 0} nodes · ${graph?.stats?.edgeCount ?? 0} edges · ${graph?.stats?.communityCount ?? 0} communities`,
      bullets: godList.length > 0 ? godList : ['No high-degree hub nodes detected yet.'],
      notes: 'Changes to God Nodes carry the highest downstream blast radius.',
    },
    {
      title: 'Organized Multi-Chat Threads',
      subtitle: `${organizedChats?.totalThreads ?? 0} threads (${organizedChats?.resolvedCount ?? 0} resolved, ${organizedChats?.stuckCount ?? 0} stuck)`,
      bullets: threadsList.length > 0 ? threadsList : ['No grouped chat threads recorded yet.'],
      notes: 'Flat prompts are clustered chronologically into topic threads by shared files and retry chains.',
    },
    {
      title: 'Mistake Lab — Given / Expected / Got',
      subtitle: `${gapReport?.totalGaps ?? 0} pinpointed issue(s) · ${gapReport?.criticalCount ?? 0} high severity`,
      bullets: topGaps.length > 0 ? topGaps : ['No high-severity mistakes or diagnostic regressions found.'],
      notes: 'Root-cause breakdown comparing stated prompt constraints against observed outcomes.',
    },
    {
      title: 'AI User Behavior & Prompt Sweet Spot',
      subtitle: `Analyzed ${behaviorProfile?.sampleCount ?? 0} session(s) · Optimal length ${behaviorProfile?.promptSweetSpot?.optimalMinChars ?? 120}–${behaviorProfile?.promptSweetSpot?.optimalMaxChars ?? 400} chars`,
      bullets: habits.length > 0 ? habits : ['Collect 3+ sessions to calibrate personalized workflow habits.'],
      notes: 'Empirical correlations computed strictly locally offline from past sessions.',
    },
    {
      title: 'Plugin Intelligence & Error Defense',
      subtitle: `${pluginReport?.summary?.totalPlugins ?? 0} installed plugins · ${pluginReport?.summary?.diagnosticHelpersCount ?? 0} diagnostic helpers`,
      bullets: topPlugins.length > 0 ? topPlugins : ['No active third-party diagnostic helpers detected.'],
      notes: 'Measures third-party extensions from package manifests and diagnostic source attribution.',
    },
    {
      title: 'Focus Audit, Rules & How To Use',
      subtitle: 'End-product guardrails, cleanup & quick-start steps',
      bullets: [
        ...(focusVerdictLine ? [focusVerdictLine] : []),
        ...(howToUseLine ? [howToUseLine] : []),
        ...(behaviorProfile?.workWithUserRules || []).slice(0, 2).map((r) => `${r.title}: ${r.guidance}`),
        'Review AGENTS.md diff preview in Mistake Lab before approving compound rules.',
      ],
      notes: 'Closing action plan combining end-product focus audit, usage guide, and VibeLog rules.',
    },
  ];
}

/**
 * Generates instant copy-paste reports (Markdown, Plain/Slack, 8-Slide PPT Outline, HTML)
 * after fail-closed redaction across all outputs.
 */
async function buildCopyPasteReport({
  entries = [],
  analysis = null,
  projectXray = null,
  graph = null,
  pluginReport = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  projectJourney = null,
  config = DEFAULT_CONFIG,
  redactor = null,
} = {}) {
  if (redactor !== undefined && redactor !== null && typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to buildCopyPasteReport');
  }

  const effectiveAnalysis = analysis || analyzeEntries(entries, config);
  const slides = buildPresentationSlidesData({
    analysis: effectiveAnalysis,
    projectXray,
    graph,
    pluginReport,
    organizedChats,
    gapReport,
    behaviorProfile,
    projectJourney,
  });

  const journeySections = projectJourney
    ? [
        '## Project Journey & Branches',
        `- **Started:** ${projectJourney.originToNow?.started?.genesisDate || 'unknown'} — ${projectJourney.originToNow?.started?.genesisMessage || projectJourney.originToNow?.started?.purpose || ''}`,
        `- **Going Now:** v${projectJourney.originToNow?.goingNow?.version || 'n/a'} on \`${projectJourney.originToNow?.goingNow?.activeBranch || 'none'}\``,
        ...(projectJourney.branches?.syncWarnings || []).map((w) => `- Sync Alert: ${w}`),
        '',
        '## Unnecessary Things & Focus Audit',
        `- **Verdict:** ${projectJourney.focusAudit?.verdict || 'ON TRACK'} — ${projectJourney.focusAudit?.summary || ''}`,
        ...(projectJourney.focusAudit?.topActions || []).map((a) => `- ${a}`),
        '',
        '## How To Use This End Product',
        ...(projectJourney.howToUse?.quickStartSteps || []).map((st) => `- ${st}`),
        '',
      ]
    : [];

  const mdLines = [
    `# VibeLog Executive Report — ${projectXray?.projectName || 'Workspace'}`,
    '',
    `- **Sessions Scored:** ${effectiveAnalysis.summary.totalEntries} (${effectiveAnalysis.summary.scoredEntries} rated)`,
    `- **Mean Score:** ${effectiveAnalysis.summary.overallMeanScore !== null ? effectiveAnalysis.summary.overallMeanScore.toFixed(1) : 'n/a'}`,
    `- **Knowledge Graph:** ${graph?.stats?.nodeCount ?? 0} nodes, ${graph?.stats?.edgeCount ?? 0} edges`,
    `- **Organized Threads:** ${organizedChats?.totalThreads ?? 0} | **Pinpointed Mistakes:** ${gapReport?.totalGaps ?? 0}`,
    '',
    ...slides.slice(1, 8).flatMap((sl) => [
      `## ${sl.title}`,
      ...sl.bullets.map((b) => `- ${b}`),
      '',
    ]),
    ...journeySections,
  ];
  const rawMarkdown = `${mdLines.join('\n')}\n`;

  const rawPlain = [
    generateSummaryText(entries, effectiveAnalysis).trim(),
    '',
    ...(projectJourney
      ? [
          'PROJECT JOURNEY & FOCUS VERDICT',
          `- Verdict: ${projectJourney.focusAudit?.verdict || 'ON TRACK'} (${projectJourney.branches?.currentBranch || 'no-branch'})`,
          ...(projectJourney.focusAudit?.topActions || []).slice(0, 3).map((a) => `- ${a}`),
          '',
        ]
      : []),
    'ORGANIZED THREADS & MISTAKE LAB HIGHLIGHTS',
    ...(organizedChats?.threads || []).slice(0, 4).map((t) => `- [${t.status}] ${t.title} (${t.entryCount} entries)`),
    ...(gapReport?.gaps || []).slice(0, 4).map((g) => `- [${g.rootCauseCategory}] ${g.file || 'workspace'}: ${g.rootCause}`),
    '',
    'USER BEHAVIOR RECOMMENDATIONS',
    ...(behaviorProfile?.recommendations || []).map((r) => `- ${r}`),
    '',
  ].join('\n');

  const rawOutline = [
    `# VibeLog 8-Slide Presentation Outline (${projectXray?.projectName || 'Workspace'})`,
    '',
    ...slides.flatMap((sl, idx) => [
      `## Slide ${idx + 1}: ${sl.title}`,
      `*${sl.subtitle}*`,
      ...sl.bullets.map((b) => `- ${b}`),
      `Speaker Notes: ${sl.notes}`,
      '',
    ]),
  ].join('\n');

  const theme = resolveTheme(config?.ui?.theme || DEFAULT_CONFIG.ui.theme, {
    customAccentHex: config?.ui?.customAccentHex || '',
  });
  const rawHtmlFragment = `<section style="background:${escapeHtmlBasic(theme.bg)};color:${escapeHtmlBasic(theme.text)};padding:16px;border:1px solid ${escapeHtmlBasic(theme.border)};font-family:sans-serif">
  <h2 style="color:${escapeHtmlBasic(theme.primary)}">VibeLog Report: ${escapeHtmlBasic(projectXray?.projectName || 'Workspace')}</h2>
  ${slides
    .slice(0, 6)
    .map(
      (sl) =>
        `<div><h3>${escapeHtmlBasic(sl.title)}</h3><ul>${sl.bullets.map((b) => `<li>${escapeHtmlBasic(b)}</li>`).join('')}</ul></div>`
    )
    .join('\n')}
</section>`;

  let ownedRedactor = null;
  const activeRedactor = redactor || (ownedRedactor = createRedactor());
  try {
    const [rMd, rPlain, rOutline, rHtml] = await Promise.all([
      activeRedactor.redactText(rawMarkdown),
      activeRedactor.redactText(rawPlain),
      activeRedactor.redactText(rawOutline),
      activeRedactor.redactText(rawHtmlFragment),
    ]);
    return {
      markdown: rMd.text,
      plainText: rPlain.text,
      pptOutline: rOutline.text,
      htmlFragment: rHtml.text,
    };
  } finally {
    if (ownedRedactor) {
      await ownedRedactor.dispose().catch(() => {});
    }
  }
}

function hexNoHash(hex, fallback = '14F1D9') {
  const clean = String(hex || '').replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(clean) ? clean : fallback;
}

function renderOoxmlSlideXml({ slide, slideIndex, theme }) {
  const bgHex = hexNoHash(theme.bg, 'FFFFFF');
  const textHex = hexNoHash(theme.text, '1F2421');
  const primaryHex = hexNoHash(theme.primary, 'C8553D');
  const mutedHex = hexNoHash(theme.muted, '6B7280');

  const bulletParagraphs = (slide.bullets || [])
    .slice(0, 6)
    .map(
      (b) => `<a:p><a:pPr lvl="0" marL="342900" indent="-228600"><a:buChar char="•"/></a:pPr><a:r><a:rPr lang="en-US" sz="1800" dirty="0"><a:solidFill><a:srgbClr val="${textHex}"/></a:solidFill></a:rPr><a:t>${sanitizeXmlText(String(b).slice(0, 190))}</a:t></a:r></a:p>`
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title ${slideIndex}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="914400"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800" b="1" dirty="0"><a:solidFill><a:srgbClr val="${primaryHex}"/></a:solidFill></a:rPr><a:t>${sanitizeXmlText(slide.title)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Subtitle ${slideIndex}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1320800"/><a:ext cx="10820400" cy="457200"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1400" i="1" dirty="0"><a:solidFill><a:srgbClr val="${mutedHex}"/></a:solidFill></a:rPr><a:t>${sanitizeXmlText(slide.subtitle)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Content ${slideIndex}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1879600"/><a:ext cx="10820400" cy="4419600"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${bulletParagraphs}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`;
}

/**
 * Generates a self-contained OOXML `.pptx` slide deck strictly with Node.js built-ins
 * (`node:zlib`) and writes atomically after fail-closed redaction & path containment checks.
 */
async function exportPresentationPptx({
  workspaceRoot,
  outputPath = null,
  isTrusted = false,
  entries = [],
  analysis = null,
  projectXray = null,
  graph = null,
  pluginReport = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  projectJourney = null,
  config = DEFAULT_CONFIG,
  redactor = null,
  clock = createClock(),
  lockOptions = {},
} = {}) {
  if (isTrusted !== true) {
    throw new Error('Workspace is untrusted; exporting PowerPoint (.pptx) decks is disabled.');
  }
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    throw new Error('exportPresentationPptx requires a workspaceRoot path.');
  }
  if (redactor !== undefined && redactor !== null && typeof redactor.redactText !== 'function') {
    throw new Error('Fail-closed policy: invalid redactor instance passed to exportPresentationPptx');
  }

  const rootResolved = path.resolve(workspaceRoot);
  const vibelogDir = assertPathInsideDir(rootResolved, path.join(rootResolved, '.vibelog'));
  const defaultOutPath = path.join(
    vibelogDir,
    'exports',
    `VibeLog-Presentation-${clock.nowSafeStamp()}.pptx`
  );
  const resolvedOut = assertPathInsideDir(rootResolved, outputPath ? path.resolve(rootResolved, outputPath) : defaultOutPath);

  const effectiveAnalysis = analysis || analyzeEntries(entries, config);
  const theme = resolveTheme(config?.ui?.theme || DEFAULT_CONFIG.ui.theme, {
    customAccentHex: config?.ui?.customAccentHex || '',
  });
  const rawSlides = buildPresentationSlidesData({
    analysis: effectiveAnalysis,
    projectXray,
    graph,
    pluginReport,
    organizedChats,
    gapReport,
    behaviorProfile,
    projectJourney,
  });

  // Fail-closed redaction BEFORE building OOXML parts
  let ownedRedactor = null;
  const activeRedactor = redactor || (ownedRedactor = createRedactor());
  const cleanSlides = [];
  try {
    for (const sl of rawSlides) {
      const cleanTitle = (await activeRedactor.redactText(sl.title)).text;
      const cleanSub = (await activeRedactor.redactText(sl.subtitle)).text;
      const cleanBullets = [];
      for (const b of sl.bullets) {
        cleanBullets.push((await activeRedactor.redactText(b)).text);
      }
      cleanSlides.push({
        title: applyBuiltInRedaction(cleanTitle).text,
        subtitle: applyBuiltInRedaction(cleanSub).text,
        bullets: cleanBullets,
      });
    }
  } finally {
    if (ownedRedactor) {
      await ownedRedactor.dispose().catch(() => {});
    }
  }

  const slideCount = cleanSlides.length;
  const contentTypeOverrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    ...cleanSlides.map(
      (_, idx) =>
        `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    ),
  ].join('');

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${contentTypeOverrides}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;

  const sldIdsXml = cleanSlides
    .map((_, idx) => `<p:sldId id="${256 + idx}" r:id="rId${idx + 2}"/>`)
    .join('');

  const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdsXml}</p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`;

  const presRelsList = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    ...cleanSlides.map(
      (_, idx) =>
        `<Relationship Id="rId${idx + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`
    ),
    `<Relationship Id="rId${slideCount + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`,
  ].join('');

  const presRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRelsList}</Relationships>`;

  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="VibeLog_${sanitizeXmlText(theme.id)}">
  <a:themeElements>
    <a:clrScheme name="VibeLog">
      <a:dk1><a:srgbClr val="${hexNoHash(theme.text, '1F2421')}"/></a:dk1>
      <a:lt1><a:srgbClr val="${hexNoHash(theme.bg, 'FAF8F5')}"/></a:lt1>
      <a:dk2><a:srgbClr val="${hexNoHash(theme.secondary, '2B3A42')}"/></a:dk2>
      <a:lt2><a:srgbClr val="${hexNoHash(theme.card, 'FFFFFF')}"/></a:lt2>
      <a:accent1><a:srgbClr val="${hexNoHash(theme.primary, 'C8553D')}"/></a:accent1>
      <a:accent2><a:srgbClr val="${hexNoHash(theme.positive, '16A34A')}"/></a:accent2>
      <a:accent3><a:srgbClr val="${hexNoHash(theme.warning, 'D97706')}"/></a:accent3>
      <a:accent4><a:srgbClr val="${hexNoHash(theme.negative, 'DC2626')}"/></a:accent4>
      <a:accent5><a:srgbClr val="${hexNoHash(theme.neutral, '64748B')}"/></a:accent5>
      <a:accent6><a:srgbClr val="${hexNoHash(theme.muted, '6B7280')}"/></a:accent6>
      <a:hlink><a:srgbClr val="${hexNoHash(theme.primary, '0563C1')}"/></a:hlink>
      <a:folHlink><a:srgbClr val="${hexNoHash(theme.secondary, '954F72')}"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="VibeLog">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="VibeLog">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

  const slideMasterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`;

  const slideMasterRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;

  const slideLayoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="titleAndBody" preserve="1">
  <p:cSld name="Title and Content"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`;

  const slideLayoutRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;

  const slideRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`;

  const zipEntries = [
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'ppt/presentation.xml', data: presentationXml },
    { name: 'ppt/_rels/presentation.xml.rels', data: presRelsXml },
    { name: 'ppt/theme/theme1.xml', data: themeXml },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: slideMasterXml },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: slideMasterRelsXml },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: slideLayoutXml },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: slideLayoutRelsXml },
  ];

  cleanSlides.forEach((slide, idx) => {
    const n = idx + 1;
    zipEntries.push({
      name: `ppt/slides/slide${n}.xml`,
      data: renderOoxmlSlideXml({ slide, slideIndex: n, theme }),
    });
    zipEntries.push({
      name: `ppt/slides/_rels/slide${n}.xml.rels`,
      data: slideRelsXml,
    });
  });

  const pptxBuffer = buildMinimalZipBuffer(zipEntries);

  await fs.mkdir(vibelogDir, { recursive: true });
  await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
  const lockPath = path.join(vibelogDir, '.pptx-export.lock');
  await withWriteLock(
    lockPath,
    async () => {
      const tmpPath = path.join(vibelogDir, `.tmp-pptx-${process.pid}-${crypto.randomUUID()}.pptx`);
      try {
        await fs.writeFile(tmpPath, pptxBuffer);
        await fs.rename(tmpPath, resolvedOut);
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
    },
    lockOptions
  );

  return {
    written: true,
    outputPath: resolvedOut,
    slideCount,
    bytes: pptxBuffer.length,
    themeId: theme.id,
  };
}

module.exports = {
  buildCopyPasteReport,
  buildMinimalZipBuffer,
  buildPresentationSlidesData,
  computeCrc32,
  exportPresentationPptx,
  sanitizeXmlText,
};
