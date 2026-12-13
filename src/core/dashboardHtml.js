'use strict';

const crypto = require('node:crypto');
const { DEFAULT_CONFIG, getDefaultVisibleReportsDir } = require('./config');
const { generateSummaryText } = require('./export');
const {
  THEME_SWATCHES,
  buildThemeCssVarsBlock,
  pickAccessibleInk,
  resolveTheme,
} = require('./themes');
const { renderMistakeLabTabHtml } = require('./ui/mistakeLabTab');
const {
  renderProjectJourneyTabHtml,
  renderSavedReportsShelfHtml,
} = require('./ui/projectJourneyTab');

const ISSUE_KEYWORD_RE =
  /\b(fix|fixed|fixing|bug|bugs|error|errors|crash|crashed|fail|failed|broken|issue|issues|debug|patch|patched|regress\w*)\b/i;
const UPGRADE_KEYWORD_RE =
  /\b(upgrade|upgraded|add|added|adding|feature|implement\w*|build|built|enhance\w*|refactor\w*|improv\w*|overhaul)\b/i;

const AUTOPILOT_STAGE_META = Object.freeze({
  capture: Object.freeze({
    label: 'Capture Session',
    description: 'Snapshot branch, touched files, and editor errors at start & end.',
  }),
  redact: Object.freeze({
    label: 'Fail-Closed Redaction',
    description: 'Scrub API keys, tokens, and custom regexes before saving or sending.',
  }),
  analyze: Object.freeze({
    label: 'Deterministic Scoring',
    description: 'Score outcomes, retry chains, vague prompts, and 7-day trends.',
  }),
  coach: Object.freeze({
    label: 'Evidence Coach',
    description: 'Answer questions with cited entry IDs (plus opt-in AI Deep Coach).',
  }),
  compound: Object.freeze({
    label: 'Compound Lessons',
    description: 'Propose LESSONS.md and AGENTS.md rules from repeating patterns.',
  }),
  export: Object.freeze({
    label: 'Export Bundle',
    description: 'Generate SVG/PNG charts, CSV, JSON, and plain-English summary.txt.',
  }),
});

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripRawUrlSchemes(value) {
  return String(value ?? '').replace(/https?:\/\//gi, '');
}

function cleanHtml(value) {
  return escapeHtml(stripRawUrlSchemes(value));
}

function sanitizePayloadStrings(value) {
  if (typeof value === 'string') {
    return stripRawUrlSchemes(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizePayloadStrings);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizePayloadStrings(v);
    }
    return out;
  }
  return value;
}

function buildDashboardCsp(cspSource, nonce) {
  return [
    "default-src 'none'",
    "connect-src 'none'",
    `img-src ${cspSource} blob: data:`,
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
}

function computeSha256CspSource(content) {
  const hash = crypto.createHash('sha256').update(String(content ?? ''), 'utf8').digest('base64');
  return `'sha256-${hash}'`;
}

function buildStandaloneCsp({ styleHash, scriptHash }) {
  return [
    "default-src 'none'",
    "connect-src 'none'",
    'img-src blob: data:',
    `style-src ${styleHash}`,
    `script-src ${scriptHash}`,
  ].join('; ');
}

/**
 * Classifies an entry into display metadata and one of the 3 UI filter buckets
 * (`issue`, `upgrade`, or `other`), falling back to tags/prompt keywords when
 * `entry.category` is absent on legacy records.
 *
 * @param {Record<string, any>} entry
 * @returns {{ key: string, filterGroup: 'issue' | 'upgrade' | 'other', label: string }}
 */
function classifyEntryCategory(entry = {}) {
  const explicit =
    typeof entry.category === 'string' ? entry.category.trim().toLowerCase() : '';
  if (explicit === 'issue') {
    return { key: 'issue', filterGroup: 'issue', label: 'Issue Solved' };
  }
  if (explicit === 'upgrade') {
    return { key: 'upgrade', filterGroup: 'upgrade', label: 'Upgrade' };
  }
  if (explicit === 'feature') {
    return { key: 'feature', filterGroup: 'upgrade', label: 'Feature' };
  }
  if (explicit === 'setup') {
    return { key: 'setup', filterGroup: 'other', label: 'Setup' };
  }
  if (explicit === 'other') {
    return { key: 'other', filterGroup: 'other', label: 'Other' };
  }

  const tagsText = Array.isArray(entry.tags) ? entry.tags.join(' ') : '';
  const bodyText = [entry.summary || '', entry.prompt || ''].join(' ');
  const combined = `${tagsText} ${bodyText}`;

  if (ISSUE_KEYWORD_RE.test(tagsText)) {
    return { key: 'issue', filterGroup: 'issue', label: 'Issue Solved' };
  }
  if (UPGRADE_KEYWORD_RE.test(tagsText) || /\bsetup\b/i.test(tagsText)) {
    if (UPGRADE_KEYWORD_RE.test(tagsText)) {
      return { key: 'upgrade', filterGroup: 'upgrade', label: 'Upgrade' };
    }
    return { key: 'setup', filterGroup: 'other', label: 'Setup' };
  }
  if (ISSUE_KEYWORD_RE.test(combined)) {
    return { key: 'issue', filterGroup: 'issue', label: 'Issue Solved' };
  }
  if (UPGRADE_KEYWORD_RE.test(combined)) {
    return { key: 'upgrade', filterGroup: 'upgrade', label: 'Upgrade' };
  }
  return { key: 'other', filterGroup: 'other', label: 'Other' };
}

function renderStepsOrFallbackHtml(entry, includeOutputWhenStepsPresent = false) {
  const steps = Array.isArray(entry.steps)
    ? entry.steps.filter((s) => typeof s === 'string' && s.trim())
    : [];
  const notes = Array.isArray(entry.notes)
    ? entry.notes.filter((n) => n && typeof n.text === 'string' && n.text.trim())
    : [];
  const fullOutput =
    typeof entry.output === 'string' && entry.output.trim() ? entry.output.trim() : '';

  if (steps.length > 0) {
    const itemsHtml = steps.map((step) => `<li>${cleanHtml(step)}</li>`).join('');
    const outputBlock =
      includeOutputWhenStepsPresent && fullOutput
        ? `<div class="step-section"><div class="detail-heading">Output</div><pre class="prompt-full">${cleanHtml(fullOutput)}</pre></div>`
        : '';
    return `<div class="step-section"><div class="detail-heading">Steps Taken</div><ol class="steps-list">${itemsHtml}</ol></div>${outputBlock}`;
  }

  const fallbackParts = [];
  if (fullOutput) {
    fallbackParts.push(
      `<div class="step-section"><div class="detail-heading">Output</div><pre class="prompt-full">${cleanHtml(fullOutput)}</pre></div>`
    );
  }
  if (notes.length > 0) {
    const noteItems = notes
      .map(
        (n) =>
          `<li>${n.ts ? `<span class="muted">${cleanHtml(n.ts)} — </span>` : ''}${cleanHtml(n.text)}</li>`
      )
      .join('');
    fallbackParts.push(
      `<div class="step-section"><div class="detail-heading">Session Notes</div><ul class="steps-list">${noteItems}</ul></div>`
    );
  }
  if (fallbackParts.length === 0) {
    return '<div class="step-section muted">No detailed steps or output recorded for this session.</div>';
  }
  return fallbackParts.join('');
}

function renderEntryRowsHtml(entries, mediaUriMap = {}) {
  if (!entries || entries.length === 0) {
    return '<tr><td colspan="7" class="muted">No telemetry entries recorded yet.</td></tr>';
  }
  const ordered = [...entries].reverse();
  return ordered
    .map((e) => {
      const fullPrompt = typeof e.prompt === 'string' ? e.prompt : '';
      const promptPreview = fullPrompt.slice(0, 120);
      const isTruncated = fullPrompt.length > 120;
      const flags = [];
      if (e.flags?.vague) flags.push('vague');
      if (e.flags?.retry) flags.push('retry');
      const codes = (e.diagnostics?.error_codes_added || []).join(', ');
      const thumbs = (e.screenshot_paths || [])
        .map((p) => {
          const uri = mediaUriMap[p];
          if (!uri) {
            return `<span class="chip">${escapeHtml(p)}</span>`;
          }
          return `<img class="thumb" src="${escapeHtml(uri)}" alt="${escapeHtml(p)}" title="${escapeHtml(p)}" />`;
        })
        .join(' ');

      const summaryHtml =
        typeof e.summary === 'string' && e.summary.trim()
          ? `<div class="step-section"><div class="detail-heading">Summary</div><div>${cleanHtml(e.summary.trim())}</div></div>`
          : '';
      const steps = Array.isArray(e.steps)
        ? e.steps.filter((s) => typeof s === 'string' && s.trim())
        : [];
      const stepsHtml =
        steps.length > 0
          ? `<div class="step-section"><div class="detail-heading">Steps Taken</div><ol class="steps-list">${steps.map((s) => `<li>${cleanHtml(s)}</li>`).join('')}</ol></div>`
          : '';
      const outputHtml =
        typeof e.output === 'string' && e.output.trim()
          ? `<div class="step-section"><div class="detail-heading">Output</div><pre class="prompt-full">${cleanHtml(e.output.trim())}</pre></div>`
          : '';

      return `<tr>
        <td><code>${cleanHtml(e.entry_id)}</code></td>
        <td>${cleanHtml(e.timestamp)}</td>
        <td>${cleanHtml(e.ide ?? 'Unknown')}</td>
        <td>${cleanHtml(e.rating ?? 'unrated')} (${cleanHtml(e.score ?? 'n/a')})</td>
        <td>${cleanHtml(flags.join(', ') || 'none')}</td>
        <td>${cleanHtml(codes || (e.tags || []).join(', ') || '—')}</td>
        <td>
          <details class="prompt-details">
            <summary class="prompt-cell">${cleanHtml(promptPreview || '(no prompt)')}${isTruncated ? '...' : ''}</summary>
            <div class="prompt-expanded">
              <div class="detail-heading">Full Prompt</div>
              <pre class="prompt-full">${cleanHtml(fullPrompt || '(no prompt)')}</pre>
              ${summaryHtml}
              ${stepsHtml}
              ${outputHtml}
            </div>
          </details>
          <div class="thumbs">${thumbs}</div>
        </td>
      </tr>`;
    })
    .join('\n');
}

function renderDetailedStepsSectionHtml(entries) {
  const ordered = Array.isArray(entries) ? [...entries].reverse() : [];
  const counts = { all: ordered.length, issue: 0, upgrade: 0, other: 0 };
  const cardsHtml = ordered
    .map((e) => {
      const cat = classifyEntryCategory(e);
      counts[cat.filterGroup] += 1;

      const rawPrompt =
        typeof e.prompt === 'string' && e.prompt.trim()
          ? e.prompt.trim()
          : '(no prompt recorded)';
      const summaryLine =
        typeof e.summary === 'string' && e.summary.trim()
          ? e.summary.trim()
          : rawPrompt.length > 100
            ? `${rawPrompt.slice(0, 100)}...`
            : rawPrompt;

      const summaryDetailHtml =
        typeof e.summary === 'string' && e.summary.trim()
          ? `<div class="step-section"><div class="detail-heading">Summary</div><div>${cleanHtml(e.summary.trim())}</div></div>`
          : '';

      const files = Array.isArray(e.git?.files_touched)
        ? e.git.files_touched.filter(Boolean)
        : [];
      const filesHtml =
        files.length > 0
          ? files.map((f) => `<span class="chip">${cleanHtml(f)}</span>`).join(' ')
          : '<span class="muted">None recorded</span>';

      const fixed = Math.max(0, Number(e.diagnostics?.errors_fixed) || 0);
      const added = Math.max(0, Number(e.diagnostics?.errors_added) || 0);
      const codes = Array.isArray(e.diagnostics?.error_codes_added)
        ? e.diagnostics.error_codes_added.filter(Boolean)
        : [];
      const codesHtml =
        codes.length > 0 ? ` (${codes.map((c) => cleanHtml(c)).join(', ')})` : '';

      return `<details class="step-card" data-filter-group="${escapeHtml(cat.filterGroup)}">
        <summary class="step-summary">
          <div class="step-meta">
            <span class="badge badge-${escapeHtml(cat.filterGroup)}">${escapeHtml(cat.label)}</span>
            ${e.workspace_name ? `<span class="chip">${cleanHtml(e.workspace_name)}</span>` : ''}
            <span class="chip">${cleanHtml(e.rating ?? 'unrated')} (${cleanHtml(e.score ?? 'n/a')})</span>
            <span class="muted">${cleanHtml(e.timestamp || e.updated_at || 'unknown time')}</span>
            <span class="muted">&bull; ${cleanHtml(e.ide ?? 'Unknown')}</span>
          </div>
          <div class="step-headline">${cleanHtml(summaryLine)}</div>
        </summary>
        <div class="step-body">
          ${summaryDetailHtml}
          ${renderStepsOrFallbackHtml(e, true)}
          <div class="step-meta-grid">
            <div><span class="detail-heading">Files Touched:</span> ${filesHtml}</div>
            <div><span class="detail-heading">Diagnostic Errors:</span> ${fixed} fixed, ${added} added${codesHtml}</div>
          </div>
          <div class="step-section">
            <div class="detail-heading">Full Prompt</div>
            <pre class="prompt-full">${cleanHtml(rawPrompt)}</pre>
          </div>
        </div>
      </details>`;
    })
    .join('\n');

  const filterBarHtml = `<div class="filter-bar" role="group" aria-label="Filter entries by category">
    <button type="button" class="filter-btn active" data-filter="all">All (${counts.all})</button>
    <button type="button" class="filter-btn" data-filter="issue">Issues Solved (${counts.issue})</button>
    <button type="button" class="filter-btn" data-filter="upgrade">Upgrades (${counts.upgrade})</button>
    <button type="button" class="filter-btn" data-filter="other">Other (${counts.other})</button>
  </div>`;

  const bodyHtml =
    ordered.length > 0
      ? `<div id="detailed-steps-list" class="steps-cards">${cardsHtml}</div>
         <p id="filter-empty-msg" class="muted hidden">No entries match the selected filter.</p>`
      : '<p class="muted">No sessions or fixes recorded yet. Log an entry via VibeLog or MCP to see step-by-step details here.</p>';

  return `${filterBarHtml}${bodyHtml}`;
}

function renderPluginIntelligenceTabHtml(pluginReport, onlineStatus = {}) {
  const report =
    pluginReport && typeof pluginReport === 'object'
      ? pluginReport
      : {
          summary: {
            totalPlugins: 0,
            activeInWorkspaceCount: 0,
            diagnosticHelpersCount: 0,
            topErrorFixingPlugin: null,
          },
          plugins: [],
          transparencyNote:
            'VibeLog inspects official extension packageJSON manifests, session activation diffs, and editor diagnostic.source labels only — never private extension memory, source internals, or user credentials.',
        };

  const sum = report.summary || {};
  const plugins = Array.isArray(report.plugins) ? report.plugins : [];
  const roles = Array.from(new Set(plugins.map((p) => p.role).filter(Boolean))).sort();
  const canLookupOnline = Boolean(onlineStatus.enabled && onlineStatus.allowPluginLookup);

  const topFixerLabel = sum.topErrorFixingPlugin
    ? `${sum.topErrorFixingPlugin.displayName} (${sum.topErrorFixingPlugin.errorsCaughtOrFixed})`
    : 'None recorded yet';

  const roleOptionsHtml = roles
    .map((r) => `<option value="${escapeHtml(r)}">${escapeHtml(r)}</option>`)
    .join('');

  const cardsHtml =
    plugins.length > 0
      ? plugins
          .map((p) => {
            const searchBlob = [p.displayName, p.id, p.publisher, p.role, p.howItWorks]
              .join(' ')
              .toLowerCase();
            const fileChips =
              Array.isArray(p.topFileTypes) && p.topFileTypes.length > 0
                ? p.topFileTypes
                    .map((ft) => `<span class="chip">${escapeHtml(ft)}</span>`)
                    .join(' ')
                : '<span class="muted">No session files correlated yet</span>';

            const onlineBadgeHtml = p.onlineMeta
              ? `<div class="plugin-online-box">
                  <div class="plugin-online-head">
                    <span class="badge badge-online">Open VSX Cached</span>
                    ${p.onlineMeta.verified ? '<span class="chip">Verified Namespace</span>' : ''}
                    ${p.onlineMeta.downloadCount !== null ? `<span class="chip">${escapeHtml(p.onlineMeta.downloadCount.toLocaleString())} downloads</span>` : ''}
                    ${p.onlineMeta.averageRating !== null ? `<span class="chip">${escapeHtml(p.onlineMeta.averageRating.toFixed(1))} stars</span>` : ''}
                  </div>
                  ${p.onlineMeta.summary ? `<div class="muted">${escapeHtml(stripRawUrlSchemes(p.onlineMeta.summary))}</div>` : ''}
                </div>`
              : '';

            return `<article class="card plugin-card" data-plugin-role="${escapeHtml(p.role)}" data-plugin-search="${escapeHtml(searchBlob)}">
              <div class="plugin-card-head">
                <div>
                  <h3 class="plugin-title">${escapeHtml(p.displayName)}</h3>
                  <div class="muted plugin-id">${escapeHtml(p.id)} &bull; v${escapeHtml(p.version)} &bull; ${escapeHtml(p.publisher)}</div>
                </div>
                <div class="plugin-badges">
                  <span class="badge badge-role">${escapeHtml(p.role)}</span>
                  <span class="badge ${p.isActive ? 'badge-active' : 'badge-other'}">${p.isActive ? 'Active' : 'Idle'}</span>
                </div>
              </div>
              <div class="plugin-section">
                <div class="detail-heading">How It Works</div>
                <p class="plugin-copy">${escapeHtml(p.howItWorks)}</p>
              </div>
              <div class="plugin-section">
                <div class="detail-heading">How It Solves / Eases Your Work</div>
                <p class="plugin-copy"><strong>${escapeHtml(p.impactVerdict)}</strong> ${escapeHtml(p.howItHelps)}</p>
                <div class="plugin-metrics">
                  <span class="chip">Sessions Active: ${escapeHtml(p.sessionsActiveCount ?? 0)}</span>
                  <span class="chip">Errors Fixed: ${escapeHtml(p.errorsCaughtOrFixed ?? 0)}</span>
                  <span class="chip">Errors Flagged: ${escapeHtml(p.errorsFlagged ?? 0)}</span>
                  <span class="chip">Avg Score: ${p.avgScoreWhenActive !== null && p.avgScoreWhenActive !== undefined ? escapeHtml(Number(p.avgScoreWhenActive).toFixed(1)) : 'n/a'}</span>
                  <span class="plugin-files">${fileChips}</span>
                </div>
              </div>
              ${onlineBadgeHtml}
            </article>`;
          })
          .join('\n')
      : '<div class="card muted">No third-party extensions detected or workspace is untrusted. Open a trusted workspace and click Refresh to inspect installed plugins.</div>';

  return `
    <section class="kpi-grid">
      <div class="card"><div class="kpi-label">Total Third-Party Plugins</div><div class="kpi-value">${escapeHtml(sum.totalPlugins ?? 0)}</div></div>
      <div class="card"><div class="kpi-label">Active in Workspace</div><div class="kpi-value">${escapeHtml(sum.activeInWorkspaceCount ?? 0)}</div></div>
      <div class="card"><div class="kpi-label">Diagnostic Helpers Detected</div><div class="kpi-value">${escapeHtml(sum.diagnosticHelpersCount ?? 0)}</div></div>
      <div class="card"><div class="kpi-label">Top Error-Fixing Tool</div><div class="kpi-value kpi-small">${escapeHtml(topFixerLabel)}</div></div>
    </section>

    <section class="card">
      <div class="plugin-toolbar">
        <input type="search" id="plugin-search-input" class="studio-input" placeholder="Filter plugins by name, publisher, or capability..." aria-label="Filter installed plugins" />
        <select id="plugin-role-filter" aria-label="Filter plugins by role">
          <option value="all">All Roles (${plugins.length})</option>
          ${roleOptionsHtml}
        </select>
        <button type="button" id="btn-enrich-plugins" class="${canLookupOnline ? 'primary' : ''}" ${canLookupOnline ? '' : 'disabled'} title="${canLookupOnline ? 'Fetch public Open VSX catalog summaries and cache locally' : 'Enable Online Mode + Open VSX Lookup in Setup Studio first'}">
          ${canLookupOnline ? 'Enrich via Open VSX (Online)' : 'Open VSX Enrichment (Offline)'}
        </button>
      </div>
      <div id="plugin-enrich-status" class="muted"></div>
    </section>

    <section id="plugin-cards-list" class="plugin-grid">
      ${cardsHtml}
    </section>
    <p id="plugin-empty-msg" class="muted hidden">No installed plugins match your search or role filter.</p>

    <div class="banner info">${escapeHtml(stripRawUrlSchemes(report.transparencyNote || ''))}</div>
  `;
}

function renderProjectXRayOverviewHtml({
  projectXray = null,
  graph = null,
  pluginReport = null,
  entriesCount = 0,
  isTrusted = false,
  autopilotStatus = null,
} = {}) {
  if (!projectXray) {
    if (entriesCount === 0) {
      return `
        <section class="card xray-hero" id="project-xray-card">
          <div class="card-head">
            <div>
              <h2>Completed-Project X-Ray Ready</h2>
              <div class="muted">No telemetry sessions logged yet. Run <strong>VibeLog: Start</strong> to inspect your files, Git hotspots, plugins, and Knowledge Graph automatically.</div>
            </div>
            <div class="actions">
              <button type="button" id="btn-start-live-autopilot" class="primary" ${isTrusted ? '' : 'disabled'}>Start Live Autopilot</button>
            </div>
          </div>
        </section>
      `;
    }
    return '';
  }

  const stackChips = (projectXray.techStack || [])
    .slice(0, 10)
    .map((t) => `<span class="chip">${escapeHtml(stripRawUrlSchemes(t))}</span>`)
    .join(' ');
  const entrypointsHtml = (projectXray.entrypoints || [])
    .slice(0, 6)
    .map((ep) => `<span class="chip mono">${escapeHtml(stripRawUrlSchemes(ep))}</span>`)
    .join(' ');

  const totalLangFiles = Math.max(
    1,
    (projectXray.languages || []).reduce((acc, l) => acc + (l.fileCount || 0), 0)
  );
  const langBarsHtml = (projectXray.languages || [])
    .slice(0, 5)
    .map((lang) => {
      const pct = Math.max(4, Math.round(((lang.fileCount || 0) / totalLangFiles) * 100));
      return `<div class="lang-bar-row">
        <span class="lang-name">${escapeHtml(lang.language)} (${lang.fileCount})</span>
        <div class="lang-track"><div class="lang-fill" style="width:${pct}%"></div></div>
        <span class="muted">${pct}%</span>
      </div>`;
    })
    .join('');

  const hotspots = projectXray.gitHistory?.hotspots || [];
  const hotspotsHtml =
    projectXray.gitHistory?.available && hotspots.length > 0
      ? hotspots
          .slice(0, 5)
          .map(
            (h) =>
              `<li><button type="button" class="link-pill mono" data-focus-node="file:${escapeHtml(h.path)}">${escapeHtml(stripRawUrlSchemes(h.path))}</button> <span class="muted">(${h.touches} commits, +${h.additions}/-${h.deletions})</span></li>`
          )
          .join('')
      : '<li class="muted">No Git commit history found (works cleanly on non-git folders).</li>';

  const godNodes = graph?.godNodes || [];
  const godNodesHtml =
    godNodes.length > 0
      ? godNodes
          .slice(0, 5)
          .map(
            (gn) =>
              `<button type="button" class="chip-btn mono" data-focus-node="${escapeHtml(gn.nodeId)}">${escapeHtml(stripRawUrlSchemes(gn.path || gn.label))} (${gn.degree})</button>`
          )
          .join(' ')
      : '<span class="muted">No hub files indexed yet.</span>';

  const diag = projectXray.diagnosticsSummary || { totalErrors: 0, totalWarnings: 0, topProblemFiles: [] };
  const plugSummary = pluginReport?.summary || projectXray.pluginIntelligenceSummary || {};
  const isCompletedZero = entriesCount === 0;
  const apActive = Boolean(autopilotStatus?.effectiveEnabled && !autopilotStatus?.paused);

  return `
    <section class="card xray-hero" id="project-xray-card">
      <div class="card-head">
        <div>
          <div class="actions">
            <h2>${isCompletedZero ? 'Completed-Project X-Ray' : 'Project X-Ray Snapshot'}: ${escapeHtml(stripRawUrlSchemes(projectXray.projectName || 'Workspace'))}</h2>
            <span class="badge badge-role">${escapeHtml(stripRawUrlSchemes(projectXray.projectType || 'general'))}</span>
            ${isCompletedZero ? '<span class="badge badge-upgrade">0 Sessions Yet · Instant Analysis</span>' : ''}
          </div>
          <div class="muted">${escapeHtml(String(projectXray.totalFiles || 0))} file(s) scanned · ${escapeHtml(String(projectXray.gitHistory?.totalCommitsScanned || 0))} commits indexed · ${escapeHtml(String(diag.totalErrors || 0))} error(s), ${escapeHtml(String(diag.totalWarnings || 0))} warning(s) · ${escapeHtml(String(plugSummary.totalPlugins || 0))} plugin(s)</div>
        </div>
        <div class="actions">
          <button type="button" id="btn-jump-journey" data-jump-tab="journey">Project Focus &amp; Branches</button>
          <button type="button" id="btn-jump-graph" data-jump-tab="graph">Explore Knowledge Graph</button>
          <button type="button" id="btn-jump-chat" data-jump-tab="chat">Ask Offline Chat</button>
          <button type="button" id="btn-start-live-autopilot" class="primary" ${isTrusted ? '' : 'disabled'}>${apActive ? 'Autopilot Running' : 'Start Live Autopilot'}</button>
        </div>
      </div>

      <div class="xray-grid">
        <div class="xray-block">
          <div class="detail-heading">Tech Stack &amp; Entrypoints</div>
          <div class="chip-row">${stackChips || '<span class="muted">General workspace</span>'}</div>
          <div class="detail-heading xray-subhead">Entrypoints</div>
          <div class="chip-row">${entrypointsHtml || '<span class="muted">Auto-discovery</span>'}</div>
          <div class="detail-heading xray-subhead">Language Mix</div>
          <div class="lang-bars">${langBarsHtml || '<span class="muted">No code files scanned.</span>'}</div>
        </div>

        <div class="xray-block">
          <div class="detail-heading">Git Commit Hotspots</div>
          <ul class="xray-list">${hotspotsHtml}</ul>
          <div class="detail-heading xray-subhead">Top God Nodes (Blast Radius)</div>
          <div class="chip-row">${godNodesHtml}</div>
          <div class="detail-heading xray-subhead">Plugin Helpers Paired</div>
          <div class="muted">${escapeHtml(String(plugSummary.diagnosticHelpersCount || 0))} diagnostic helper(s)${plugSummary.topErrorFixingPlugin ? ` · Top helper: ${escapeHtml(stripRawUrlSchemes(plugSummary.topErrorFixingPlugin))}` : ''}</div>
        </div>
      </div>
    </section>
  `;
}

function renderKnowledgeGraphTabHtml({ graph = null, isTrusted = false, standalone = false } = {}) {
  const stats = graph?.stats || {
    nodeCount: 0,
    edgeCount: 0,
    extractedEdgeCount: 0,
    inferredEdgeCount: 0,
    communityCount: 0,
  };
  const godNodes = Array.isArray(graph?.godNodes) ? graph.godNodes : [];
  const communities = Array.isArray(graph?.communities) ? graph.communities : [];

  const godNodesHtml =
    godNodes.length > 0
      ? godNodes
          .map(
            (gn) =>
              `<button type="button" class="chip-btn mono" data-focus-node="${escapeHtml(gn.nodeId)}" title="Focus God Node">${escapeHtml(stripRawUrlSchemes(gn.path || gn.label))} · deg ${gn.degree}</button>`
          )
          .join(' ')
      : '<span class="muted">No God Nodes identified yet. Run VibeLog: Start to index workspace files.</span>';

  const communityLegendHtml =
    communities.length > 0
      ? communities
          .slice(0, 10)
          .map(
            (c) =>
              `<span class="chip" data-community-id="${escapeHtml(c.id)}">${escapeHtml(stripRawUrlSchemes(c.label))} (${c.nodeIds.length})</span>`
          )
          .join(' ')
      : '<span class="muted">No communities clustered yet.</span>';

  return `
    <section class="card" id="graph-toolbar">
      <div class="card-head">
        <div>
          <h2>Interactive Knowledge Graph</h2>
          <div class="muted" id="graph-stats-line">${stats.nodeCount} nodes · ${stats.edgeCount} edges (${stats.extractedEdgeCount} EXTRACTED, ${stats.inferredEdgeCount} INFERRED) · ${stats.communityCount} communities</div>
        </div>
        <div class="actions">
          <button type="button" id="btn-graph-zoom-in" title="Zoom In">+</button>
          <button type="button" id="btn-graph-zoom-out" title="Zoom Out">-</button>
          <button type="button" id="btn-graph-reset">Reset View</button>
          <button type="button" id="btn-rebuild-graph" class="primary" ${standalone || !isTrusted ? 'disabled' : ''}>Rebuild Graph</button>
        </div>
      </div>
      <div class="filter-bar">
        <button type="button" class="filter-btn graph-filter-btn active" data-graph-kind="all">All</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="file">Files</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="symbol">Symbols</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="session">Sessions</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="error">Errors</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="plugin">Plugins</button>
        <button type="button" class="filter-btn graph-filter-btn" data-graph-kind="commit">Commits</button>
        <input type="search" id="graph-node-filter" class="studio-input" placeholder="Filter graph nodes by name or path..." aria-label="Filter graph nodes" />
      </div>
    </section>

    <div class="graph-workspace">
      <section class="card graph-canvas-card">
        <div class="graph-canvas-wrap">
          <canvas id="graph-canvas" width="900" height="520" aria-label="Knowledge Graph Canvas"></canvas>
          <div id="graph-empty-overlay" class="muted ${stats.nodeCount > 0 ? 'hidden' : ''}">No graph nodes available yet. Run <strong>VibeLog: Start</strong> in a trusted workspace.</div>
        </div>
        <div class="graph-legend-bar">
          <div><strong>God Nodes (Largest Rings):</strong> <span id="graph-god-nodes-list">${godNodesHtml}</span></div>
          <div><strong>Communities:</strong> <span id="graph-communities-list">${communityLegendHtml}</span></div>
        </div>
      </section>

      <aside class="card graph-inspector" id="graph-inspector" aria-label="Node Inspector Drawer">
        <div class="card-head">
          <h3 id="inspector-title">Select a Node</h3>
          <span id="inspector-kind-badge" class="badge badge-other">Inspector</span>
        </div>
        <div id="inspector-meta" class="muted">Click any node in the graph or a God Node chip to inspect its EXTRACTED / INFERRED connections and blast radius.</div>
        <div id="inspector-actions" class="actions hidden">
          <button type="button" id="btn-graph-open-file" class="primary">Open File in Editor</button>
        </div>
        <div id="inspector-blast" class="xray-subhead"></div>
        <div id="inspector-edges" class="inspector-edge-list"></div>
      </aside>
    </div>
  `;
}

function renderSearchAndChatTabHtml({
  projectXray = null,
  graph = null,
  searchIndex = null,
  resolvedOnlineStatus = {},
  entriesCount = 0,
} = {}) {
  const aiReady = Boolean(resolvedOnlineStatus.enabled && resolvedOnlineStatus.allowAiCoach);
  const topGod = graph?.godNodes?.[0]?.path || graph?.godNodes?.[0]?.label || 'top file';
  const starterChips = [
    'Explain this completed project',
    'Show God Nodes',
    `Blast radius of ${stripRawUrlSchemes(topGod)}`,
    'Which plugins help most here?',
    entriesCount > 0 ? 'Why did my score drop?' : 'Top 3 recurring problems?',
  ];
  const chipsHtml = starterChips
    .map(
      (prompt) =>
        `<button type="button" class="chip-btn chat-chip-btn" data-chat-prompt="${escapeHtml(prompt)}">${escapeHtml(prompt)}</button>`
    )
    .join(' ');

  const initialDocs = Array.isArray(searchIndex?.docs) ? searchIndex.docs.slice(0, 12) : [];
  const initialResultsHtml =
    initialDocs.length > 0
      ? initialDocs
          .map(
            (d) => `<article class="search-item" data-search-type="${escapeHtml(d.type)}">
              <div class="search-item-head">
                <strong>${escapeHtml(stripRawUrlSchemes(d.title))}</strong>
                <span class="badge badge-other">${escapeHtml(d.type)}</span>
              </div>
              <div class="muted">${escapeHtml(stripRawUrlSchemes(d.subtitle || ''))}</div>
              <div class="actions">
                ${d.nodeId ? `<button type="button" class="chip-btn" data-focus-node="${escapeHtml(d.nodeId)}">Show in Graph</button>` : ''}
                ${d.filePath ? `<button type="button" class="chip-btn" data-open-file="${escapeHtml(d.filePath)}">Open File</button>` : ''}
              </div>
            </article>`
          )
          .join('')
      : '<p class="muted">No searchable files or sessions indexed yet.</p>';

  return `
    <section class="card">
      <div class="card-head">
        <div>
          <h2>Offline Search &amp; Graph-Grounded Chat</h2>
          <div class="muted">Searches files, symbols, Git commits, sessions, lessons, and plugins locally using BM25 + Knowledge Graph traversal.</div>
        </div>
        <span id="offline-chat-pill" class="status-pill offline">
          <span class="status-dot"></span>
          Offline Ready (100% Local)
        </span>
      </div>
    </section>

    <div class="chat-search-split">
      <section class="card" id="offline-search-panel">
        <div class="card-head">
          <h3>Local BM25 Search</h3>
          <span id="offline-search-count" class="muted">${searchIndex?.docCount || 0} indexed item(s)</span>
        </div>
        <div class="plugin-toolbar">
          <input type="search" id="offline-search-input" class="studio-input" placeholder="Search files, symbols, commits, sessions, plugins..." aria-label="Search codebase and VibeLog index" />
        </div>
        <div class="filter-bar xray-subhead">
          <button type="button" class="filter-btn search-type-btn active" data-search-type="all">All</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="file">Files</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="symbol">Symbols</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="commit">Commits</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="session">Sessions</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="lesson">Lessons</button>
          <button type="button" class="filter-btn search-type-btn" data-search-type="plugin">Plugins</button>
        </div>
        <div id="offline-search-results" class="search-results-list">${initialResultsHtml}</div>
      </section>

      <section class="card" id="offline-chat-panel">
        <div class="card-head">
          <h3>Offline Project &amp; Session Chat</h3>
          <button type="button" id="btn-enhance-online-chat" ${aiReady ? '' : 'disabled'} title="${aiReady ? 'Send redacted local graph context to Online AI Deep Coach' : 'Enable Online Mode + AI Coach in Setup Studio to enhance with Online AI'}">Enhance with Online AI</button>
        </div>
        <div class="chip-row">${chipsHtml}</div>
        <div id="offline-chat-thread" class="chat-thread" aria-live="polite">
          <div class="chat-bubble assistant">
            <div class="chat-bubble-meta">VibeLog Offline Chat · ${escapeHtml(stripRawUrlSchemes(projectXray?.projectName || 'Workspace'))}</div>
            <div>Ready 100% offline. Click any starter question or ask about architecture, God Nodes, blast radius, paths between files, or coaching insights.</div>
          </div>
        </div>
        <div class="paste-controls xray-subhead">
          <input type="text" id="offline-chat-input" class="studio-input" placeholder="Ask offline: e.g. 'What breaks if I edit config.js?' or 'Explain this project'..." aria-label="Ask Offline Chat" />
          <button type="button" id="btn-send-offline-chat" class="primary">Ask Offline</button>
        </div>
      </section>
    </div>
  `;
}

function renderSetupStudioTabHtml({
  config = DEFAULT_CONFIG,
  resolvedTheme,
  onlineStatus = {},
  isTrusted = false,
  autopilotProfile = null,
  autopilotStatus = null,
}) {
  const cfg = config || DEFAULT_CONFIG;
  const ui = { ...DEFAULT_CONFIG.ui, ...(cfg.ui || {}) };
  const scoring = { ...DEFAULT_CONFIG.scoring, ...(cfg.scoring || {}) };
  const autopilotStages =
    Array.isArray(autopilotProfile?.order) && autopilotProfile.order.length > 0
      ? autopilotProfile.order
      : Array.isArray(cfg.autopilot?.stages) && cfg.autopilot.stages.length > 0
        ? cfg.autopilot.stages
        : [...DEFAULT_CONFIG.autopilot.stages];
  const style = { ...DEFAULT_CONFIG.style, ...(cfg.style || {}), ...(autopilotProfile?.style || {}) };
  const rules = { ...DEFAULT_CONFIG.rules, ...(cfg.rules || {}), ...(autopilotProfile?.rules || {}) };
  const ux = { ...DEFAULT_CONFIG.ux, ...(cfg.ux || {}) };
  const idleMinutes =
    typeof autopilotProfile?.rules?.idleTimeoutMinutes === 'number'
      ? autopilotProfile.rules.idleTimeoutMinutes
      : ux.idlePromptMinutes;
  const autoEndOnCommit =
    typeof autopilotProfile?.rules?.autoEndOnCommit === 'boolean'
      ? autopilotProfile.rules.autoEndOnCommit
      : Boolean(ux.autoDetectCommit);
  const autoRateWhenSilent =
    typeof autopilotProfile?.rules?.autoRateWhenSilent === 'boolean'
      ? autopilotProfile.rules.autoRateWhenSilent
      : true;
  const autoCompoundInterval =
    typeof autopilotProfile?.rules?.autoCompoundIntervalSessions === 'number'
      ? autopilotProfile.rules.autoCompoundIntervalSessions
      : 5;
  const ignoreGlobsValue = Array.isArray(autopilotProfile?.rules?.ignoreGlobs)
    ? autopilotProfile.rules.ignoreGlobs.join(', ')
    : 'node_modules/**, .git/**, dist/**, build/**, .vibelog/**, vibelog-data/**';
  const apEnabledSetting = Boolean(autopilotStatus?.enabledSetting ?? cfg.autopilot?.enabled);
  const apPaused = Boolean(autopilotStatus?.paused);
  const apConfigured = Boolean(autopilotStatus?.configured ?? autopilotProfile?.configured);
  const apLastRun = autopilotStatus?.lastRunSummary || 'No automated run recorded yet.';
  const apBadgeLabel = !apEnabledSetting
    ? 'User Setting Off'
    : !apConfigured
      ? 'Save Studio to Arm'
      : apPaused
        ? 'Paused'
        : 'Live Autopilot Active';
  const storage = { ...DEFAULT_CONFIG.storage, ...(cfg.storage || {}) };
  const notepadPath = cfg.notepad?.filePath || '';
  const online = { ...DEFAULT_CONFIG.online, ...(cfg.online || {}) };

  const allStageKeys = Object.keys(AUTOPILOT_STAGE_META);
  const orderedStages = [
    ...autopilotStages.filter((s) => Object.prototype.hasOwnProperty.call(AUTOPILOT_STAGE_META, s)),
    ...allStageKeys.filter((s) => !autopilotStages.includes(s)),
  ];
  const enabledStageSet = new Set(autopilotStages);

  const swatchCardsHtml = THEME_SWATCHES.map((sw) => {
    const isSelected = resolvedTheme.id === sw.id;
    return `<button type="button" class="palette-card ${isSelected ? 'selected' : ''}" data-studio-theme="${escapeHtml(sw.id)}" aria-pressed="${isSelected ? 'true' : 'false'}">
      <div class="palette-preview" style="background:${escapeHtml(sw.bg)};border-color:${escapeHtml(sw.primary)};color:${escapeHtml(sw.text)}">
        <span class="palette-dot" style="background:${escapeHtml(sw.primary)}"></span>
        <span class="palette-dot" style="background:${escapeHtml(sw.secondary)}"></span>
        <span class="palette-dot" style="background:${escapeHtml(sw.card)}"></span>
      </div>
      <div class="palette-meta">
        <strong>${escapeHtml(sw.label)}</strong>
        <span class="muted">${escapeHtml(sw.signature ? 'Signature' : 'Classic')}</span>
      </div>
    </button>`;
  }).join('\n');

  const stageRowsHtml = orderedStages
    .map((stageKey) => {
      const meta = AUTOPILOT_STAGE_META[stageKey];
      const enabled = enabledStageSet.has(stageKey);
      return `<li class="autopilot-item" data-stage-id="${escapeHtml(stageKey)}">
        <label class="autopilot-check">
          <input type="checkbox" class="studio-stage-toggle" value="${escapeHtml(stageKey)}" ${enabled ? 'checked' : ''} />
          <span><strong>${escapeHtml(meta.label)}</strong> <span class="muted">&mdash; ${escapeHtml(meta.description)}</span></span>
        </label>
        <div class="autopilot-order-btns">
          <button type="button" class="btn-stage-up" aria-label="Move ${escapeHtml(meta.label)} up">&uarr;</button>
          <button type="button" class="btn-stage-down" aria-label="Move ${escapeHtml(meta.label)} down">&darr;</button>
        </div>
      </li>`;
    })
    .join('\n');

  const accentHexValue = ui.customAccentHex || resolvedTheme.primary;
  const endpointDisplay = stripRawUrlSchemes(online.aiEndpoint || '');
  const hasApiKey = Boolean(onlineStatus.hasApiKey);
  const aiCoachReady = Boolean(online.enabled && online.allowAiCoach && online.aiEndpoint && hasApiKey);

  return `
    <div class="studio-layout">
      <section class="card">
        <div class="card-head">
          <h2>1. Signature Theme &amp; Accent Studio</h2>
          <span class="badge badge-role" id="studio-contrast-badge">WCAG AA Contrast Verified</span>
        </div>
        <p class="muted">Pick one of 5 signature palettes or classic presets, customize your accent color, and switch dashboard density without editing JSON.</p>
        <input type="hidden" id="studio-selected-theme" value="${escapeHtml(resolvedTheme.id)}" />
        <div class="palette-grid">${swatchCardsHtml}</div>

        <div class="studio-row">
          <div class="studio-field">
            <label for="studio-accent-picker"><strong>Custom Accent Color</strong></label>
            <div class="accent-controls">
              <input type="color" id="studio-accent-picker" value="${escapeHtml(accentHexValue)}" aria-label="Custom accent color picker" />
              <input type="text" id="studio-accent-hex" class="studio-input mono" maxlength="7" value="${escapeHtml(ui.customAccentHex || '')}" placeholder="Palette default (#RRGGBB)" aria-label="Custom accent hex code" />
              <button type="button" id="btn-reset-accent">Use Palette Default</button>
            </div>
            <div id="accent-validation-msg" class="muted"></div>
          </div>

          <div class="studio-field">
            <label><strong>Layout Density</strong></label>
            <input type="hidden" id="studio-selected-density" value="${escapeHtml(ui.density || 'comfortable')}" />
            <div class="density-toggle" role="group" aria-label="Layout Density">
              <button type="button" class="density-btn ${ui.density !== 'compact' ? 'active' : ''}" data-studio-density="comfortable">Comfortable</button>
              <button type="button" class="density-btn ${ui.density === 'compact' ? 'active' : ''}" data-studio-density="compact">Compact</button>
            </div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2>2. Autopilot Pipeline Order</h2>
          <div class="actions">
            <span id="studio-autopilot-status-badge" class="badge ${apEnabledSetting && apConfigured && !apPaused ? 'badge-active' : 'badge-other'}">${escapeHtml(apBadgeLabel)}</span>
            <button type="button" id="btn-toggle-autopilot" ${isTrusted ? '' : 'disabled'}>${apPaused || !apEnabledSetting ? 'Resume / Enable Autopilot' : 'Pause Autopilot'}</button>
          </div>
        </div>
        <p class="muted">Choose which stages run in your VibeLog workflow and arrange their exact execution order. Profile saves to <code>~/.vibelog/autopilot-profile.json</code>. Last run: <span id="studio-autopilot-last-run">${escapeHtml(stripRawUrlSchemes(apLastRun))}</span></p>
        <ul id="studio-autopilot-list" class="autopilot-list">
          ${stageRowsHtml}
        </ul>
      </section>

      <div class="studio-two-col">
        <section class="card">
          <h2>3. User Style</h2>
          <div class="studio-stack">
            <label class="studio-field">
              <span>Coach &amp; Summary Tone</span>
              <select id="studio-style-tone">
                <option value="concise" ${style.tone === 'concise' ? 'selected' : ''}>Concise (Direct &amp; brief)</option>
                <option value="detailed" ${style.tone === 'detailed' ? 'selected' : ''}>Detailed (Full breakdown)</option>
                <option value="coaching" ${style.tone === 'coaching' ? 'selected' : ''}>Coaching (Actionable tips)</option>
              </select>
            </label>
            <label class="studio-field">
              <span>Report Detail Level</span>
              <select id="studio-style-detail">
                <option value="compact" ${style.detail === 'compact' ? 'selected' : ''}>Compact</option>
                <option value="standard" ${style.detail === 'standard' ? 'selected' : ''}>Standard</option>
                <option value="comprehensive" ${style.detail === 'comprehensive' ? 'selected' : ''}>Comprehensive</option>
              </select>
            </label>
            <label class="studio-field">
              <span>Primary Focus</span>
              <select id="studio-style-focus">
                <option value="balanced" ${style.focus === 'balanced' ? 'selected' : ''}>Balanced Quality &amp; Speed</option>
                <option value="errors" ${style.focus === 'errors' ? 'selected' : ''}>Zero Diagnostic Errors</option>
                <option value="velocity" ${style.focus === 'velocity' ? 'selected' : ''}>Prompt Clarity &amp; Velocity</option>
                <option value="learning" ${style.focus === 'learning' ? 'selected' : ''}>Compounding Lessons</option>
              </select>
            </label>
          </div>
        </section>

        <section class="card">
          <h2>4. Automation Rules</h2>
          <div class="studio-stack">
            <label class="studio-check"><input type="checkbox" id="studio-rule-autostart" ${rules.autoStartOnEdit ? 'checked' : ''} /> Auto-start prompt/session when editing saved code files</label>
            <label class="studio-check"><input type="checkbox" id="studio-rule-autocommit" ${autoEndOnCommit ? 'checked' : ''} /> Auto-end session cleanly on Git commit</label>
            <label class="studio-check"><input type="checkbox" id="studio-rule-autorate" ${autoRateWhenSilent ? 'checked' : ''} /> Auto-rate silent sessions deterministically (<code>rating_source: auto</code>)</label>
            <label class="studio-check"><input type="checkbox" id="studio-rule-autocompound" ${rules.autoCompoundPrompt ? 'checked' : ''} /> Suggest LESSONS.md rules on repeat habits</label>
            <label class="studio-check"><input type="checkbox" id="studio-rule-hud" ${ux.hudEnabled !== false ? 'checked' : ''} /> Show live Status Bar HUD</label>
            <label class="studio-field">
              <span>Idle Session End Delay (minutes, 5–120)</span>
              <input type="number" id="studio-rule-idle" class="studio-input" min="5" max="120" value="${escapeHtml(idleMinutes)}" />
            </label>
            <label class="studio-field">
              <span>Auto-Compound Interval (sessions, 1–50)</span>
              <input type="number" id="studio-rule-compound-interval" class="studio-input" min="1" max="50" value="${escapeHtml(autoCompoundInterval)}" />
            </label>
            <label class="studio-field">
              <span>Ignore Globs (comma-separated)</span>
              <input type="text" id="studio-rule-ignore-globs" class="studio-input mono" value="${escapeHtml(ignoreGlobsValue)}" />
            </label>
          </div>
        </section>
      </div>

      <section class="card">
        <h2>5. Scoring Weights</h2>
        <div class="scoring-grid">
          <label class="studio-field"><span>Worked Base</span><input type="number" id="studio-score-worked" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.worked)}" /></label>
          <label class="studio-field"><span>Partly Base</span><input type="number" id="studio-score-partly" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.partly)}" /></label>
          <label class="studio-field"><span>Failed Base</span><input type="number" id="studio-score-failed" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.failed)}" /></label>
          <label class="studio-field"><span>Retry Penalty</span><input type="number" id="studio-score-retry" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.retryPenalty)}" /></label>
          <label class="studio-field"><span>Error Fixed Bonus</span><input type="number" id="studio-score-fixed-bonus" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.errorFixedBonusPerError)}" /></label>
          <label class="studio-field"><span>Fixed Bonus Cap</span><input type="number" id="studio-score-fixed-cap" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.errorFixedCap)}" /></label>
          <label class="studio-field"><span>Error Added Penalty</span><input type="number" id="studio-score-added-pen" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.errorAddedPenaltyPerError)}" /></label>
          <label class="studio-field"><span>Added Penalty Cap</span><input type="number" id="studio-score-added-cap" class="studio-input" min="0" max="100" value="${escapeHtml(scoring.errorAddedCap)}" /></label>
        </div>
      </section>

      <div class="studio-two-col">
        <section class="card">
          <h2>6. Storage &amp; Visible Reports Hub</h2>
          <div class="studio-stack">
            <label class="studio-check"><input type="checkbox" id="studio-storage-global" ${storage.globalStoreEnabled !== false ? 'checked' : ''} /> Mirror entries to personal ~/.vibelog Global Store (User Settings Only)</label>
            <div class="studio-field">
              <span>Visible Reports Folder (PowerPoint .pptx, Markdown, HTML)</span>
              <div class="muted mono" id="studio-reports-dir-display">${cleanHtml(cfg.reports?.visibleDir || getDefaultVisibleReportsDir())}</div>
              <div><button type="button" id="btn-studio-choose-reports-dir">Choose Visible Reports Folder</button></div>
            </div>
            <label class="studio-check"><input type="checkbox" id="studio-reports-auto-toast" ${cfg.reports?.autoOpenToast !== false ? 'checked' : ''} /> Offer 1-click "Open File / Open Reports Folder" toast after every export</label>
            <div class="studio-field">
              <span>Windows Notepad Plain-Text Mirror</span>
              <div class="muted mono">${notepadPath ? escapeHtml(notepadPath) : 'Not configured yet'}</div>
              <div><button type="button" id="btn-choose-notepad">Choose Notepad .txt File</button></div>
            </div>
            <div class="muted">${isTrusted ? 'Workspace is trusted: workspace telemetry & exports enabled.' : 'Untrusted workspace: workspace writes are safely paused.'}</div>
          </div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>7. Hybrid Online Mode (Opt-In)</h2>
            <span class="badge badge-other">User Settings Only</span>
          </div>
          <div class="banner info">Offline by default: 100% of core telemetry, charts, and deterministic Coach make zero network calls. API keys stay strictly in OS SecretStorage.</div>
          <div class="studio-stack">
            <label class="studio-check"><input type="checkbox" id="studio-online-enabled" ${online.enabled ? 'checked' : ''} /> Enable Opt-In Online Mode (<code>vibelog.online.enabled</code>)</label>
            <div id="studio-online-subpanel" class="online-subpanel ${online.enabled ? 'active' : ''}">
              <label class="studio-check"><input type="checkbox" id="studio-online-lookup" ${online.allowPluginLookup ? 'checked' : ''} ${online.enabled ? '' : 'disabled'} /> Allow Open VSX Plugin Metadata Lookup &amp; Local Cache</label>
              <label class="studio-check"><input type="checkbox" id="studio-online-ai" ${online.allowAiCoach ? 'checked' : ''} ${online.enabled ? '' : 'disabled'} /> Allow BYOK AI Deep Coach (Fail-Closed Redaction)</label>
              <label class="studio-field">
                <span>AI HTTPS Endpoint (HTTPS scheme applied automatically)</span>
                <input type="text" id="studio-online-endpoint" class="studio-input mono" value="${escapeHtml(endpointDisplay)}" placeholder="api.openai.com/v1/chat/completions" ${online.enabled ? '' : 'disabled'} />
              </label>
              <div class="actions">
                <button type="button" id="btn-set-api-key">Set SecretStorage API Key</button>
                <span id="studio-apikey-status" class="chip">${hasApiKey ? 'SecretStorage Key: Configured' : 'SecretStorage Key: Not set'}</span>
              </div>
            </div>
          </div>
        </section>
      </div>

      <section class="card">
        <div class="card-head">
          <h2>Optional Online AI Deep Coach (Redacted)</h2>
          <span class="badge ${aiCoachReady ? 'badge-online' : 'badge-other'}">${aiCoachReady ? 'Ready (Opt-In Active)' : 'Local Coach Active'}</span>
        </div>
        <div class="paste-controls">
          <input type="text" id="ai-coach-question" class="studio-input" placeholder="Ask a deep coaching question about your redacted session trends..." ${aiCoachReady ? '' : 'disabled'} />
          <button type="button" id="btn-ask-ai-coach" ${aiCoachReady ? 'class="primary"' : 'disabled'}>Ask AI Deep Coach</button>
        </div>
        <pre id="ai-coach-output" class="summary-pre hidden"></pre>
      </section>

      <section class="card studio-save-bar">
        <div class="actions">
          <button type="button" id="btn-save-setup" class="primary">Save &amp; Apply Settings</button>
          <span id="setup-save-status" class="muted"></span>
        </div>
      </section>
    </div>
  `;
}

function renderSharedStyles(theme) {
  const varsBlock = buildThemeCssVarsBlock(theme);
  const warnBg = theme.isDark ? '#3F2E12' : '#FEF3C7';
  const warnText = theme.isDark ? '#FDE68A' : '#78350F';
  const warnBorder = theme.isDark ? '#D97706' : '#F59E0B';
  const alertBg = theme.isDark ? '#3F151A' : '#FEE2E2';
  const alertText = theme.isDark ? '#FECACA' : '#7F1D1D';
  const alertBorder = theme.isDark ? '#EF4444' : '#EF4444';
  const infoBg = theme.isDark ? '#172554' : '#DBEAFE';
  const infoText = theme.isDark ? '#BFDBFE' : '#1E3A8A';
  const infoBorder = theme.isDark ? '#3B82F6' : '#3B82F6';
  const issueBadgeBg = theme.isDark ? '#451A1E' : '#FEE2E2';
  const issueBadgeText = theme.isDark ? '#FCA5A5' : '#991B1B';
  const upgBadgeBg = theme.isDark ? '#172554' : '#DBEAFE';
  const upgBadgeText = theme.isDark ? '#93C5FD' : '#1E40AF';
  const otherBadgeBg = theme.isDark ? '#27272A' : '#E5E7EB';
  const otherBadgeText = theme.isDark ? '#E4E4E7' : '#1F2937';
  const activeBadgeBg = theme.isDark ? '#064E3B' : '#DCFCE7';
  const activeBadgeText = theme.isDark ? '#6EE7B7' : '#166534';

  return `
    :root { ${varsBlock} }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: var(--vl-body-pad);
      background: var(--vl-bg); color: var(--vl-text);
      font-family: ${theme.fontSans};
      line-height: 1.45;
    }
    button:focus-visible, input:focus-visible, select:focus-visible {
      outline: 2px solid var(--vl-primary);
      outline-offset: 2px;
    }
    header {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; margin-bottom: 14px; border-bottom: 1px solid var(--vl-border); padding-bottom: 12px;
    }
    .header-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 4px; }
    h1 { margin: 0; font-family: ${theme.fontSerif}; font-size: 24px; }
    h2 { margin: 0; font-family: ${theme.fontSerif}; font-size: 16px; }
    h3 { margin: 0; font-size: 15px; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .status-pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px;
      border-radius: 999px; font-size: 11px; font-weight: 700;
      border: 1px solid var(--vl-border); background: var(--vl-card); color: var(--vl-text);
    }
    .status-pill.clickable { cursor: pointer; }
    .status-pill.clickable:hover:not(:disabled) { border-color: var(--vl-primary); }
    .status-pill.online { border-color: var(--vl-primary); }
    .status-dot { width: 8px; height: 8px; border-radius: 999px; display: inline-block; background: var(--vl-positive); }
    .status-pill.online .status-dot { background: var(--vl-primary); }
    .reports-shelf-card { border-left: 4px solid var(--vl-secondary); }
    .reports-shelf-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; margin-top: 8px; }
    .report-shelf-item {
      border: 1px solid var(--vl-border); border-radius: 6px; padding: 8px 10px;
      background: var(--vl-bg); display: flex; flex-direction: column; gap: 6px; font-size: 12px;
    }
    .report-shelf-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; word-break: break-all; }
    .online-subpanel {
      display: flex; flex-direction: column; gap: 10px; padding: 10px;
      border-radius: 6px; border: 1px dashed var(--vl-border); background: var(--vl-bg);
    }
    .online-subpanel.active { border: 1px solid var(--vl-primary); }
    .quick-swatches { display: inline-flex; align-items: center; gap: 5px; }
    .swatch-dot-btn {
      width: 18px; height: 18px; padding: 0; border-radius: 999px;
      border: 2px solid var(--vl-border); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    }
    .swatch-dot-btn.active { border-color: var(--vl-text); transform: scale(1.12); }
    .nav-strip {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
      gap: 12px; margin-bottom: var(--vl-gap); border-bottom: 1px solid var(--vl-border); padding-bottom: 10px;
    }
    .tab-bar { display: flex; flex-wrap: wrap; gap: 8px; }
    .scope-switcher { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .scope-label { font-size: 12px; font-weight: 600; color: var(--vl-muted); margin-right: 2px; }
    .tab-btn, .filter-btn, .scope-btn, .density-btn {
      background: var(--vl-card); color: var(--vl-text); border: 1px solid var(--vl-border);
      border-radius: 6px; padding: 7px 14px; cursor: pointer; font-size: 12px; font-weight: 600;
    }
    .tab-btn.active, .filter-btn.active, .scope-btn.active, .density-btn.active {
      background: var(--vl-primary); color: var(--vl-primary-ink); border-color: var(--vl-primary);
    }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }
    .hidden { display: none; }
    button {
      background: var(--vl-card); color: var(--vl-text); border: 1px solid var(--vl-border);
      border-radius: 6px; padding: 6px 12px; cursor: pointer; font-size: 12px; font-weight: 600;
    }
    button.primary { background: var(--vl-primary); color: var(--vl-primary-ink); border-color: var(--vl-primary); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .banner { padding: 10px 14px; border-radius: var(--vl-radius); margin-bottom: 12px; font-size: 13px; }
    .banner.warn { background: ${warnBg}; color: ${warnText}; border: 1px solid ${warnBorder}; }
    .banner.alert { background: ${alertBg}; color: ${alertText}; border: 1px solid ${alertBorder}; }
    .banner.info { background: ${infoBg}; color: ${infoText}; border: 1px solid ${infoBorder}; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: var(--vl-gap); }
    .card { background: var(--vl-card); border: 1px solid var(--vl-border); border-radius: var(--vl-radius); padding: var(--vl-card-pad); margin-bottom: var(--vl-gap); }
    .kpi-grid .card { margin-bottom: 0; }
    .kpi-label { font-size: 11px; color: var(--vl-muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 22px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .kpi-small { font-size: 15px; line-height: 1.3; }
    .charts-grid { display: grid; grid-template-columns: 1fr; gap: var(--vl-gap); margin-bottom: 20px; }
    .charts-grid .card { margin-bottom: 0; }
    .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; gap: 8px; flex-wrap: wrap; }
    .actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .svg-wrap svg { width: 100%; height: auto; display: block; }
    .paste-zone {
      border: 2px dashed var(--vl-border); border-radius: var(--vl-radius); padding: var(--vl-card-pad);
      margin-bottom: var(--vl-gap); background: var(--vl-card);
    }
    .paste-controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 8px; }
    select, .studio-input {
      padding: 6px 8px; border-radius: 6px; border: 1px solid var(--vl-border);
      background: var(--vl-bg); color: var(--vl-text); font-size: 12px;
    }
    .studio-input { flex: 1 1 220px; min-width: 140px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: var(--vl-row-pad); border-bottom: 1px solid var(--vl-border); vertical-align: top; }
    .prompt-cell { max-width: 340px; white-space: pre-wrap; word-break: break-word; cursor: pointer; }
    .prompt-details summary { list-style-position: inside; }
    .prompt-expanded { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--vl-border); }
    .prompt-full, .summary-pre {
      margin: 4px 0 0 0; padding: 10px; border-radius: 6px;
      border: 1px solid var(--vl-border); background: var(--vl-bg);
      font-family: inherit; font-size: 12px; line-height: 1.5;
      white-space: pre-wrap; word-break: break-word;
    }
    .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
    .steps-cards { display: flex; flex-direction: column; gap: 10px; }
    .step-card {
      border: 1px solid var(--vl-border); border-radius: var(--vl-radius);
      background: var(--vl-bg); padding: 10px 12px;
    }
    .step-summary { cursor: pointer; list-style-position: inside; }
    .step-meta { display: inline-flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; }
    .step-headline { margin-top: 6px; font-weight: 600; font-size: 13px; word-break: break-word; }
    .step-body { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--vl-border); font-size: 12px; }
    .step-section { margin-bottom: 10px; }
    .detail-heading { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--vl-muted); margin-bottom: 4px; }
    .steps-list { margin: 4px 0 0 0; padding-left: 20px; line-height: 1.5; }
    .step-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; margin-bottom: 10px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .badge-issue { background: ${issueBadgeBg}; color: ${issueBadgeText}; }
    .badge-upgrade { background: ${upgBadgeBg}; color: ${upgBadgeText}; }
    .badge-other { background: ${otherBadgeBg}; color: ${otherBadgeText}; }
    .badge-active { background: ${activeBadgeBg}; color: ${activeBadgeText}; }
    .badge-role { background: var(--vl-primary); color: var(--vl-primary-ink); }
    .badge-online { background: var(--vl-secondary); color: ${pickAccessibleInk(theme.secondary)}; }
    .thumb { max-width: 96px; max-height: 64px; border-radius: 4px; border: 1px solid var(--vl-border); margin-top: 4px; }
    .chip { display: inline-block; padding: 2px 6px; border-radius: 4px; border: 1px solid var(--vl-border); font-size: 11px; }
    .muted { color: var(--vl-muted); }
    .plugin-toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .plugin-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: var(--vl-gap); margin-bottom: var(--vl-gap); }
    .plugin-card { margin-bottom: 0; display: flex; flex-direction: column; gap: 10px; }
    .plugin-card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
    .plugin-badges { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
    .plugin-id { font-size: 11px; word-break: break-all; }
    .plugin-copy { margin: 0; font-size: 12px; }
    .plugin-metrics { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; align-items: center; }
    .plugin-online-box { padding: 8px; border-radius: 6px; border: 1px dashed var(--vl-border); background: var(--vl-bg); font-size: 12px; }
    .plugin-online-head { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 4px; }
    .studio-layout { display: flex; flex-direction: column; gap: var(--vl-gap); }
    .studio-layout > .card { margin-bottom: 0; }
    .studio-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: var(--vl-gap); }
    .studio-two-col > .card { margin-bottom: 0; }
    .palette-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 12px 0; }
    .palette-card {
      text-align: left; padding: 8px; border-radius: 8px; border: 2px solid var(--vl-border);
      background: var(--vl-bg); color: var(--vl-text); display: flex; flex-direction: column; gap: 6px;
    }
    .palette-card.selected { border-color: var(--vl-primary); box-shadow: 0 0 0 1px var(--vl-primary); }
    .palette-preview {
      height: 36px; border-radius: 6px; border: 2px solid; padding: 6px;
      display: flex; align-items: center; gap: 6px;
    }
    .palette-dot { width: 14px; height: 14px; border-radius: 999px; border: 1px solid rgba(128,128,128,0.4); }
    .palette-meta { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
    .studio-row { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; align-items: flex-end; }
    .studio-field { display: flex; flex-direction: column; gap: 6px; font-size: 12px; flex: 1 1 220px; }
    .accent-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .density-toggle { display: flex; gap: 8px; }
    .studio-stack { display: flex; flex-direction: column; gap: 10px; margin-top: 10px; }
    .studio-check { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
    .autopilot-list { list-style: none; padding: 0; margin: 10px 0 0 0; display: flex; flex-direction: column; gap: 8px; }
    .autopilot-item {
      display: flex; justify-content: space-between; align-items: center; gap: 10px;
      padding: 8px 10px; border-radius: 6px; border: 1px solid var(--vl-border); background: var(--vl-bg);
    }
    .autopilot-check { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; cursor: pointer; }
    .autopilot-order-btns { display: flex; gap: 4px; flex-shrink: 0; }
    .scoring-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-top: 10px; }
    .studio-save-bar { position: sticky; bottom: 8px; z-index: 20; }
    .xray-hero { border-left: 4px solid var(--vl-primary); }
    .xray-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: var(--vl-gap); margin-top: 12px; }
    .xray-block { display: flex; flex-direction: column; gap: 6px; }
    .xray-subhead { margin-top: 10px; }
    .chip-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .chip-btn, .link-pill {
      display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px;
      border-radius: 999px; border: 1px solid var(--vl-border); background: var(--vl-bg);
      color: var(--vl-text); font-size: 11px; cursor: pointer;
    }
    .chip-btn:hover, .link-pill:hover { border-color: var(--vl-primary); color: var(--vl-primary); }
    .xray-list { margin: 4px 0 0 0; padding-left: 18px; font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
    .lang-bars { display: flex; flex-direction: column; gap: 6px; margin-top: 4px; }
    .lang-bar-row { display: grid; grid-template-columns: 120px 1fr 40px; gap: 8px; align-items: center; font-size: 12px; }
    .lang-track { height: 8px; border-radius: 999px; background: var(--vl-grid); overflow: hidden; }
    .lang-fill { height: 100%; background: var(--vl-primary); border-radius: 999px; }
    .graph-workspace { display: grid; grid-template-columns: minmax(0, 2fr) minmax(260px, 1fr); gap: var(--vl-gap); align-items: start; }
    @media (max-width: 960px) { .graph-workspace { grid-template-columns: 1fr; } }
    .graph-canvas-card { margin-bottom: 0; }
    .graph-canvas-wrap {
      position: relative; width: 100%; min-height: 460px; border: 1px solid var(--vl-border);
      border-radius: 8px; background: var(--vl-bg); overflow: hidden;
    }
    #graph-canvas { display: block; width: 100%; height: 500px; cursor: grab; touch-action: none; }
    #graph-canvas:active { cursor: grabbing; }
    #graph-empty-overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 20px; text-align: center; }
    #graph-empty-overlay.hidden { display: none; }
    .graph-legend-bar { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; font-size: 12px; }
    .graph-inspector { margin-bottom: 0; position: sticky; top: 12px; }
    .inspector-edge-list { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; max-height: 280px; overflow-y: auto; }
    .inspector-edge-row {
      display: flex; flex-direction: column; gap: 4px; padding: 6px 8px;
      border: 1px solid var(--vl-border); border-radius: 6px; background: var(--vl-bg); font-size: 11px;
    }
    .edge-badge-extracted { background: ${activeBadgeBg}; color: ${activeBadgeText}; }
    .edge-badge-inferred { background: ${warnBg}; color: ${warnText}; }
    .chat-search-split { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: var(--vl-gap); align-items: start; }
    .search-results-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; max-height: 440px; overflow-y: auto; }
    .search-item {
      padding: 8px 10px; border: 1px solid var(--vl-border); border-radius: 6px;
      background: var(--vl-bg); display: flex; flex-direction: column; gap: 4px; font-size: 12px;
    }
    .search-item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .chat-thread {
      display: flex; flex-direction: column; gap: 10px; margin-top: 10px;
      padding: 10px; border: 1px solid var(--vl-border); border-radius: 8px;
      background: var(--vl-bg); min-height: 260px; max-height: 380px; overflow-y: auto;
    }
    .chat-bubble { padding: 8px 10px; border-radius: 8px; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
    .chat-bubble.user { background: var(--vl-primary); color: var(--vl-primary-ink); align-self: flex-end; max-width: 88%; }
    .chat-bubble.assistant { background: var(--vl-card); color: var(--vl-text); border: 1px solid var(--vl-border); align-self: flex-start; width: 100%; }
    .chat-bubble-meta { font-size: 10px; opacity: 0.8; margin-bottom: 4px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
    .thread-card { border: 1px solid var(--vl-border); border-radius: var(--vl-radius); padding: 10px 12px; background: var(--vl-bg); display: flex; flex-direction: column; gap: 6px; }
    .mistake-card { border-left: 4px solid var(--vl-negative); }
    .gap-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; margin-top: 8px; }
    .gap-col { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--vl-border); background: var(--vl-bg); display: flex; flex-direction: column; gap: 6px; }
    .gap-body { font-size: 12px; white-space: pre-wrap; word-break: break-word; line-height: 1.45; }
    .gap-pinpoint { margin-top: 10px; padding: 8px 10px; border-radius: 6px; border: 1px dashed var(--vl-border); background: var(--vl-bg); font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
    .expected-edit-box { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .import-textarea { width: 100%; resize: vertical; font-size: 12px; }
    .habit-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid var(--vl-border); border-radius: 6px; background: var(--vl-bg); font-size: 12px; }
    .modal-backdrop {
      display: none; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.55);
      align-items: center; justify-content: center; z-index: 100; padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: var(--vl-card); color: var(--vl-text); border: 1px solid var(--vl-border);
      border-radius: 10px; max-width: 640px; width: 100%; padding: 18px;
    }
    .modal img { max-width: 100%; max-height: 360px; display: block; margin: 12px auto; border: 1px solid var(--vl-border); border-radius: 6px; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `;
}

function buildClientScriptBody() {
  return `
    (function () {
      const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
      const chartData = JSON.parse(document.getElementById('vibelog-chart-data').textContent);
      const hubEl = document.getElementById('vibelog-hub-data');
      let hubData = hubEl ? JSON.parse(hubEl.textContent) : { graph: { nodes: [], edges: [], communities: [], godNodes: [] }, searchDocs: [], xray: null, themeColors: {} };
      const modal = document.getElementById('preview-modal');
      const previewImg = document.getElementById('preview-img');
      const previewMeta = document.getElementById('preview-meta');
      const entrySelect = document.getElementById('attach-entry-select');
      const pasteStatus = document.getElementById('paste-status');
      let pendingAttachment = null;

      function switchTab(targetTab) {
        for (const btn of document.querySelectorAll('.tab-btn')) {
          const isMatch = btn.getAttribute('data-tab') === targetTab;
          btn.classList.toggle('active', isMatch);
          btn.setAttribute('aria-selected', isMatch ? 'true' : 'false');
        }
        for (const panel of document.querySelectorAll('.tab-panel')) {
          panel.classList.toggle('active', panel.id === 'tab-' + targetTab);
        }
        if (targetTab === 'graph' && typeof renderKnowledgeGraphCanvas === 'function') {
          renderKnowledgeGraphCanvas();
        }
      }

      for (const tabBtn of document.querySelectorAll('.tab-btn')) {
        tabBtn.addEventListener('click', () => {
          const targetTab = tabBtn.getAttribute('data-tab');
          if (targetTab) switchTab(targetTab);
        });
      }

      for (const scopeBtn of document.querySelectorAll('.scope-btn')) {
        scopeBtn.addEventListener('click', () => {
          if (scopeBtn.disabled) return;
          const targetScope = scopeBtn.getAttribute('data-scope');
          if (targetScope && vscode) {
            vscode.postMessage({ type: 'switchScope', scope: targetScope });
          }
        });
      }

      function applyThemeTokensToRoot(themeId, customHex, densityId) {
        const swatches = chartData.swatches || [];
        const sw = swatches.find((s) => s.id === themeId);
        const root = document.documentElement.style;
        if (sw) {
          root.setProperty('--vl-bg', sw.bg);
          root.setProperty('--vl-card', sw.card);
          root.setProperty('--vl-text', sw.text);
          root.setProperty('--vl-secondary', sw.secondary);
        }
        const effectivePrimary = /^#[0-9A-Fa-f]{6}$/.test(customHex || '')
          ? customHex
          : (sw ? sw.primary : null);
        if (effectivePrimary) {
          root.setProperty('--vl-primary', effectivePrimary);
        }
        if (densityId === 'compact') {
          root.setProperty('--vl-body-pad', '14px');
          root.setProperty('--vl-card-pad', '10px');
          root.setProperty('--vl-gap', '10px');
          root.setProperty('--vl-row-pad', '5px');
        } else if (densityId === 'comfortable') {
          root.setProperty('--vl-body-pad', '20px');
          root.setProperty('--vl-card-pad', '14px');
          root.setProperty('--vl-gap', '16px');
          root.setProperty('--vl-row-pad', '8px');
        }
      }

      for (const dotBtn of document.querySelectorAll('[data-quick-theme]')) {
        dotBtn.addEventListener('click', () => {
          const themeId = dotBtn.getAttribute('data-quick-theme');
          if (!themeId) return;
          for (const b of document.querySelectorAll('[data-quick-theme]')) {
            b.classList.toggle('active', b.getAttribute('data-quick-theme') === themeId);
          }
          const hiddenTheme = document.getElementById('studio-selected-theme');
          if (hiddenTheme) hiddenTheme.value = themeId;
          for (const c of document.querySelectorAll('[data-studio-theme]')) {
            const match = c.getAttribute('data-studio-theme') === themeId;
            c.classList.toggle('selected', match);
            c.setAttribute('aria-pressed', match ? 'true' : 'false');
          }
          applyThemeTokensToRoot(themeId, document.getElementById('studio-accent-hex')?.value || '', document.getElementById('studio-selected-density')?.value || 'comfortable');
          if (vscode) {
            vscode.postMessage({ type: 'switchTheme', theme: themeId });
          }
        });
      }

      function applyCategoryFilter(filterKey) {
        for (const filterBtn of document.querySelectorAll('.filter-btn')) {
          filterBtn.classList.toggle('active', filterBtn.getAttribute('data-filter') === filterKey);
        }
        let visibleCount = 0;
        for (const card of document.querySelectorAll('.step-card')) {
          const group = card.getAttribute('data-filter-group');
          const show = filterKey === 'all' || group === filterKey;
          card.classList.toggle('hidden', !show);
          if (show) visibleCount += 1;
        }
        const emptyMsg = document.getElementById('filter-empty-msg');
        if (emptyMsg) {
          emptyMsg.classList.toggle('hidden', visibleCount > 0);
        }
      }

      for (const filterBtn of document.querySelectorAll('.filter-btn')) {
        filterBtn.addEventListener('click', () => {
          const filterKey = filterBtn.getAttribute('data-filter') || 'all';
          applyCategoryFilter(filterKey);
        });
      }

      function filterPluginsList() {
        const searchEl = document.getElementById('plugin-search-input');
        const roleEl = document.getElementById('plugin-role-filter');
        const query = (searchEl ? searchEl.value : '').trim().toLowerCase();
        const role = roleEl ? roleEl.value : 'all';
        let visible = 0;
        for (const card of document.querySelectorAll('.plugin-card')) {
          const cardRole = card.getAttribute('data-plugin-role') || '';
          const haystack = card.getAttribute('data-plugin-search') || '';
          const matchesRole = role === 'all' || cardRole === role;
          const matchesQuery = !query || haystack.includes(query);
          const show = matchesRole && matchesQuery;
          card.classList.toggle('hidden', !show);
          if (show) visible += 1;
        }
        const emptyMsg = document.getElementById('plugin-empty-msg');
        if (emptyMsg) emptyMsg.classList.toggle('hidden', visible > 0);
      }

      const pluginSearch = document.getElementById('plugin-search-input');
      if (pluginSearch) pluginSearch.addEventListener('input', filterPluginsList);
      const pluginRole = document.getElementById('plugin-role-filter');
      if (pluginRole) pluginRole.addEventListener('change', filterPluginsList);

      const enrichBtn = document.getElementById('btn-enrich-plugins');
      if (enrichBtn) {
        enrichBtn.addEventListener('click', () => {
          if (enrichBtn.disabled || !vscode) return;
          const st = document.getElementById('plugin-enrich-status');
          if (st) st.textContent = 'Refreshing Open VSX metadata...';
          vscode.postMessage({ type: 'enrichPluginsOnline' });
        });
      }

      // Setup Studio controls
      for (const card of document.querySelectorAll('[data-studio-theme]')) {
        card.addEventListener('click', () => {
          const id = card.getAttribute('data-studio-theme');
          if (!id) return;
          const hidden = document.getElementById('studio-selected-theme');
          if (hidden) hidden.value = id;
          for (const c of document.querySelectorAll('[data-studio-theme]')) {
            const m = c.getAttribute('data-studio-theme') === id;
            c.classList.toggle('selected', m);
            c.setAttribute('aria-pressed', m ? 'true' : 'false');
          }
          applyThemeTokensToRoot(
            id,
            document.getElementById('studio-accent-hex')?.value || '',
            document.getElementById('studio-selected-density')?.value || 'comfortable'
          );
        });
      }

      const accentPicker = document.getElementById('studio-accent-picker');
      const accentHex = document.getElementById('studio-accent-hex');
      const accentMsg = document.getElementById('accent-validation-msg');
      const resetAccentBtn = document.getElementById('btn-reset-accent');
      if (accentPicker && accentHex) {
        accentPicker.addEventListener('input', () => {
          accentHex.value = accentPicker.value.toUpperCase();
          if (accentMsg) accentMsg.textContent = '';
          applyThemeTokensToRoot(
            document.getElementById('studio-selected-theme')?.value || 'light-editorial',
            accentHex.value,
            document.getElementById('studio-selected-density')?.value || 'comfortable'
          );
        });
        accentHex.addEventListener('input', () => {
          const val = accentHex.value.trim();
          if (!val) {
            if (accentMsg) accentMsg.textContent = '';
            applyThemeTokensToRoot(
              document.getElementById('studio-selected-theme')?.value || 'light-editorial',
              '',
              document.getElementById('studio-selected-density')?.value || 'comfortable'
            );
            return;
          }
          if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
            accentPicker.value = val;
            if (accentMsg) accentMsg.textContent = 'Valid 6-digit hex color.';
            applyThemeTokensToRoot(
              document.getElementById('studio-selected-theme')?.value || 'light-editorial',
              val,
              document.getElementById('studio-selected-density')?.value || 'comfortable'
            );
          } else if (accentMsg) {
            accentMsg.textContent = 'Enter a 6-digit hex color like #14F1D9 or leave blank.';
          }
        });
      }
      if (resetAccentBtn && accentHex) {
        resetAccentBtn.addEventListener('click', () => {
          accentHex.value = '';
          if (accentMsg) accentMsg.textContent = 'Using palette default accent.';
          applyThemeTokensToRoot(
            document.getElementById('studio-selected-theme')?.value || 'light-editorial',
            '',
            document.getElementById('studio-selected-density')?.value || 'comfortable'
          );
        });
      }

      for (const dBtn of document.querySelectorAll('[data-studio-density]')) {
        dBtn.addEventListener('click', () => {
          const d = dBtn.getAttribute('data-studio-density') || 'comfortable';
          const hidden = document.getElementById('studio-selected-density');
          if (hidden) hidden.value = d;
          for (const b of document.querySelectorAll('[data-studio-density]')) {
            b.classList.toggle('active', b.getAttribute('data-studio-density') === d);
          }
          applyThemeTokensToRoot(
            document.getElementById('studio-selected-theme')?.value || 'light-editorial',
            accentHex ? accentHex.value.trim() : '',
            d
          );
        });
      }

      const stageList = document.getElementById('studio-autopilot-list');
      if (stageList) {
        stageList.addEventListener('click', (ev) => {
          const target = ev.target;
          if (!(target instanceof HTMLElement)) return;
          const li = target.closest('.autopilot-item');
          if (!li) return;
          if (target.classList.contains('btn-stage-up') && li.previousElementSibling) {
            stageList.insertBefore(li, li.previousElementSibling);
          } else if (target.classList.contains('btn-stage-down') && li.nextElementSibling) {
            stageList.insertBefore(li.nextElementSibling, li);
          }
        });
      }

      const onlineEnabledBox = document.getElementById('studio-online-enabled');
      const onlineLookupBox = document.getElementById('studio-online-lookup');
      const onlineAiBox = document.getElementById('studio-online-ai');
      const onlineEndpointInput = document.getElementById('studio-online-endpoint');
      const onlineSubpanel = document.getElementById('studio-online-subpanel');
      function syncOnlineControlStates(on) {
        if (onlineLookupBox) onlineLookupBox.disabled = !on;
        if (onlineAiBox) onlineAiBox.disabled = !on;
        if (onlineEndpointInput) onlineEndpointInput.disabled = !on;
        if (onlineSubpanel) onlineSubpanel.classList.toggle('active', Boolean(on));
      }
      if (onlineEnabledBox) {
        onlineEnabledBox.addEventListener('change', () => {
          syncOnlineControlStates(onlineEnabledBox.checked);
        });
      }

      const onlinePillBtn = document.getElementById('online-status-pill');
      if (onlinePillBtn) {
        onlinePillBtn.addEventListener('click', () => {
          if (onlinePillBtn.disabled) return;
          if (vscode) {
            vscode.postMessage({ type: 'toggleOnlineMode' });
          }
        });
      }

      const chooseStudioReportsBtn = document.getElementById('btn-studio-choose-reports-dir');
      if (chooseStudioReportsBtn) {
        chooseStudioReportsBtn.addEventListener('click', () => {
          if (vscode) vscode.postMessage({ type: 'chooseReportsFolder' });
        });
      }

      const setApiKeyBtn = document.getElementById('btn-set-api-key');
      if (setApiKeyBtn) {
        setApiKeyBtn.addEventListener('click', () => {
          if (vscode) vscode.postMessage({ type: 'setOnlineApiKey' });
        });
      }

      const chooseNotepadBtn = document.getElementById('btn-choose-notepad');
      if (chooseNotepadBtn) {
        chooseNotepadBtn.addEventListener('click', () => {
          if (vscode) vscode.postMessage({ type: 'chooseNotepadFile' });
        });
      }

      const askAiBtn = document.getElementById('btn-ask-ai-coach');
      const askAiInput = document.getElementById('ai-coach-question');
      const aiOutput = document.getElementById('ai-coach-output');
      if (askAiBtn && askAiInput) {
        askAiBtn.addEventListener('click', () => {
          const q = askAiInput.value.trim();
          if (!q || !vscode) return;
          if (aiOutput) {
            aiOutput.classList.remove('hidden');
            aiOutput.textContent = 'Asking AI Deep Coach (redacting telemetry first)...';
          }
          vscode.postMessage({ type: 'askAiDeepCoach', question: q });
        });
      }

      const saveSetupBtn = document.getElementById('btn-save-setup');
      const saveSetupStatus = document.getElementById('setup-save-status');
      if (saveSetupBtn) {
        saveSetupBtn.addEventListener('click', () => {
          const rawHex = accentHex ? accentHex.value.trim() : '';
          if (rawHex && !/^#[0-9A-Fa-f]{6}$/.test(rawHex)) {
            if (saveSetupStatus) saveSetupStatus.textContent = 'Invalid custom hex color (#RRGGBB required).';
            return;
          }
          const stageItems = Array.from(document.querySelectorAll('#studio-autopilot-list .autopilot-item'));
          const stages = stageItems
            .filter((el) => el.querySelector('.studio-stage-toggle')?.checked)
            .map((el) => el.getAttribute('data-stage-id'))
            .filter(Boolean);
          if (stages.length === 0) {
            if (saveSetupStatus) saveSetupStatus.textContent = 'Keep at least one Autopilot stage enabled.';
            return;
          }

          const settings = {
            ui: {
              theme: document.getElementById('studio-selected-theme')?.value || 'light-editorial',
              customAccentHex: rawHex,
              density: document.getElementById('studio-selected-density')?.value || 'comfortable',
            },
            autopilot: { stages },
            style: {
              tone: document.getElementById('studio-style-tone')?.value || 'concise',
              detail: document.getElementById('studio-style-detail')?.value || 'standard',
              focus: document.getElementById('studio-style-focus')?.value || 'balanced',
            },
            rules: {
              autoStartOnEdit: Boolean(document.getElementById('studio-rule-autostart')?.checked),
              autoCompoundPrompt: Boolean(document.getElementById('studio-rule-autocompound')?.checked),
            },
            ux: {
              autoDetectCommit: Boolean(document.getElementById('studio-rule-autocommit')?.checked),
              hudEnabled: Boolean(document.getElementById('studio-rule-hud')?.checked),
              idlePromptMinutes: Number(document.getElementById('studio-rule-idle')?.value || 20),
            },
            scoring: {
              worked: Number(document.getElementById('studio-score-worked')?.value ?? 80),
              partly: Number(document.getElementById('studio-score-partly')?.value ?? 50),
              failed: Number(document.getElementById('studio-score-failed')?.value ?? 20),
              retryPenalty: Number(document.getElementById('studio-score-retry')?.value ?? 5),
              errorFixedBonusPerError: Number(document.getElementById('studio-score-fixed-bonus')?.value ?? 2),
              errorFixedCap: Number(document.getElementById('studio-score-fixed-cap')?.value ?? 20),
              errorAddedPenaltyPerError: Number(document.getElementById('studio-score-added-pen')?.value ?? 3),
              errorAddedCap: Number(document.getElementById('studio-score-added-cap')?.value ?? 30),
            },
            storage: {
              globalStoreEnabled: Boolean(document.getElementById('studio-storage-global')?.checked),
            },
            reports: {
              autoOpenToast: document.getElementById('studio-reports-auto-toast')
                ? Boolean(document.getElementById('studio-reports-auto-toast').checked)
                : true,
            },
            online: {
              enabled: Boolean(onlineEnabledBox?.checked),
              allowPluginLookup: Boolean(onlineLookupBox?.checked),
              allowAiCoach: Boolean(onlineAiBox?.checked),
              aiEndpoint: onlineEndpointInput ? onlineEndpointInput.value.trim() : '',
            },
          };

          const rawGlobs = document.getElementById('studio-rule-ignore-globs')?.value || '';
          const ignoreGlobs = rawGlobs.split(/[,\\n]/).map((s) => s.trim()).filter(Boolean);
          const autopilotProfile = {
            configured: true,
            order: stages,
            style: {
              tone: settings.style.tone,
              detail: settings.style.detail,
              theme: settings.ui.theme,
              focus: settings.style.focus,
            },
            rules: {
              autoStartOnSave: settings.rules.autoStartOnEdit,
              idleTimeoutMinutes: settings.ux.idlePromptMinutes,
              autoEndOnCommit: settings.ux.autoDetectCommit,
              autoRateWhenSilent: Boolean(document.getElementById('studio-rule-autorate')?.checked),
              ignoreGlobs,
              autoCompoundIntervalSessions: Number(document.getElementById('studio-rule-compound-interval')?.value || 5),
              autoCompoundPrompt: settings.rules.autoCompoundPrompt,
            },
          };

          if (saveSetupStatus) saveSetupStatus.textContent = 'Saving to User Settings & Autopilot Profile...';
          if (vscode) {
            vscode.postMessage({ type: 'saveSetupStudio', settings, autopilotProfile });
          } else if (saveSetupStatus) {
            saveSetupStatus.textContent = 'Standalone preview: configure live preferences inside VS Code Setup Studio.';
          }
        });
      }

      const toggleApBtn = document.getElementById('btn-toggle-autopilot');
      if (toggleApBtn) {
        toggleApBtn.addEventListener('click', () => {
          if (vscode) vscode.postMessage({ type: 'toggleAutopilot' });
        });
      }
      const startLiveApBtn = document.getElementById('btn-start-live-autopilot');
      if (startLiveApBtn) {
        startLiveApBtn.addEventListener('click', () => {
          if (vscode) {
            vscode.postMessage({ type: 'startLiveAutopilot' });
          } else {
            switchTab('setup');
          }
        });
      }

      // Knowledge Graph interactive local canvas
      const graphState = {
        kind: 'all',
        query: '',
        zoom: 1,
        panX: 0,
        panY: 0,
        selectedId: null,
        draggingMode: null,
        dragNode: null,
        lastX: 0,
        lastY: 0,
        positions: new Map(),
      };

      function getGraphColorsFromCss() {
        const cs = getComputedStyle(document.documentElement);
        return {
          bg: (cs.getPropertyValue('--vl-bg') || '#FAF8F5').trim(),
          card: (cs.getPropertyValue('--vl-card') || '#FFFFFF').trim(),
          border: (cs.getPropertyValue('--vl-border') || '#D6D3D1').trim(),
          text: (cs.getPropertyValue('--vl-text') || '#1F2421').trim(),
          muted: (cs.getPropertyValue('--vl-muted') || '#6B7280').trim(),
          primary: (cs.getPropertyValue('--vl-primary') || '#C8553D').trim(),
          secondary: (cs.getPropertyValue('--vl-secondary') || '#2B3A42').trim(),
          positive: (cs.getPropertyValue('--vl-positive') || '#16A34A').trim(),
          warning: (cs.getPropertyValue('--vl-warning') || '#D97706').trim(),
          negative: (cs.getPropertyValue('--vl-negative') || '#DC2626').trim(),
        };
      }

      function initializeGraphPositions() {
        const graph = hubData.graph || { nodes: [], edges: [], communities: [] };
        const nodes = graph.nodes || [];
        if (nodes.length === 0) return;
        const w = 900;
        const h = 500;
        const cx = w / 2;
        const cy = h / 2;
        const commIds = Array.from(new Set(nodes.map((n) => n.communityId || 'c1')));
        const commCenter = new Map();
        for (let i = 0; i < commIds.length; i += 1) {
          const ang = (2 * Math.PI * i) / Math.max(1, commIds.length);
          const rad = commIds.length > 1 ? 150 : 0;
          commCenter.set(commIds[i], { x: cx + Math.cos(ang) * rad, y: cy + Math.sin(ang) * rad });
        }
        for (let i = 0; i < nodes.length; i += 1) {
          const n = nodes[i];
          if (graphState.positions.has(n.id)) continue;
          const center = commCenter.get(n.communityId || 'c1') || { x: cx, y: cy };
          const localAngle = (i * 2.39996) % (Math.PI * 2);
          const r = n.isGodNode ? 18 : 35 + ((i % 7) * 14);
          graphState.positions.set(n.id, {
            x: Math.max(40, Math.min(w - 40, center.x + Math.cos(localAngle) * r)),
            y: Math.max(40, Math.min(h - 40, center.y + Math.sin(localAngle) * r)),
          });
        }
      }

      function getVisibleGraphElements() {
        const graph = hubData.graph || { nodes: [], edges: [] };
        const q = graphState.query.trim().toLowerCase();
        const nodes = (graph.nodes || []).filter((n) => {
          const kindOk = graphState.kind === 'all' || n.kind === graphState.kind;
          const qOk = !q || (n.label || '').toLowerCase().includes(q) || (n.path || '').toLowerCase().includes(q);
          return kindOk && qOk;
        });
        const visibleSet = new Set(nodes.map((n) => n.id));
        const edges = (graph.edges || []).filter((e) => visibleSet.has(e.source) && visibleSet.has(e.target));
        return { nodes, edges };
      }

      function populateGraphInspector(nodeId) {
        const graph = hubData.graph || { nodes: [], edges: [], communities: [] };
        const node = (graph.nodes || []).find((n) => n.id === nodeId);
        const titleEl = document.getElementById('inspector-title');
        const badgeEl = document.getElementById('inspector-kind-badge');
        const metaEl = document.getElementById('inspector-meta');
        const actionsEl = document.getElementById('inspector-actions');
        const blastEl = document.getElementById('inspector-blast');
        const edgesEl = document.getElementById('inspector-edges');
        const openBtn = document.getElementById('btn-graph-open-file');
        if (!node || !titleEl || !metaEl || !edgesEl) return;

        graphState.selectedId = node.id;
        titleEl.textContent = node.label || node.id;
        if (badgeEl) badgeEl.textContent = (node.kind || 'node') + (node.isGodNode ? ' · GOD NODE' : '');
        metaEl.textContent = (node.path ? 'Path: ' + node.path + ' · ' : '') + 'Degree: ' + (node.degree || 0) + ' · Community: ' + (node.communityId || 'n/a');

        if (actionsEl && openBtn) {
          if (node.path) {
            actionsEl.classList.remove('hidden');
            openBtn.setAttribute('data-file-path', node.path);
            openBtn.disabled = !vscode;
            openBtn.textContent = vscode ? 'Open File in Editor' : 'Open File (VS Code Only)';
          } else {
            actionsEl.classList.add('hidden');
          }
        }

        const connected = (graph.edges || []).filter((e) => e.source === node.id || e.target === node.id);
        const directImpact = connected.filter((e) => e.target === node.id).length;
        if (blastEl) {
          blastEl.textContent = 'Direct Blast Radius: ' + directImpact + ' incoming dependent(s) · ' + connected.length + ' total edge(s)';
        }

        const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));
        edgesEl.textContent = '';
        for (const e of connected.slice(0, 24)) {
          const otherId = e.source === node.id ? e.target : e.source;
          const other = nodeById.get(otherId);
          const row = document.createElement('div');
          row.className = 'inspector-edge-row';

          const top = document.createElement('div');
          top.className = 'actions';
          const dir = document.createElement('span');
          dir.textContent = (e.source === node.id ? '-> ' : '<- ') + e.relation;
          const badge = document.createElement('span');
          badge.className = 'badge ' + (e.confidence === 'EXTRACTED' ? 'edge-badge-extracted' : 'edge-badge-inferred');
          badge.textContent = e.confidence || 'EXTRACTED';
          top.appendChild(dir);
          top.appendChild(badge);

          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'chip-btn mono';
          jumpBtn.setAttribute('data-focus-node', otherId);
          jumpBtn.textContent = other ? (other.path || other.label) : otherId;

          row.appendChild(top);
          row.appendChild(jumpBtn);
          edgesEl.appendChild(row);
        }
      }

      function renderKnowledgeGraphCanvas() {
        const canvas = document.getElementById('graph-canvas');
        if (!canvas || typeof canvas.getContext !== 'function') return;
        initializeGraphPositions();
        const ctx = canvas.getContext('2d');
        const colors = getGraphColorsFromCss();
        const palette = [colors.primary, colors.secondary, colors.positive, colors.warning, colors.negative];
        const w = canvas.width;
        const h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = colors.bg;
        ctx.fillRect(0, 0, w, h);

        const { nodes, edges } = getVisibleGraphElements();
        const emptyOverlay = document.getElementById('graph-empty-overlay');
        if (emptyOverlay) emptyOverlay.classList.toggle('hidden', nodes.length > 0);
        if (nodes.length === 0) return;

        ctx.save();
        ctx.translate(w / 2 + graphState.panX, h / 2 + graphState.panY);
        ctx.scale(graphState.zoom, graphState.zoom);
        ctx.translate(-w / 2, -h / 2);

        for (const e of edges) {
          const p1 = graphState.positions.get(e.source);
          const p2 = graphState.positions.get(e.target);
          if (!p1 || !p2) continue;
          const isHighlighted = graphState.selectedId && (e.source === graphState.selectedId || e.target === graphState.selectedId);
          ctx.beginPath();
          ctx.setLineDash(e.confidence === 'INFERRED' ? [5, 4] : []);
          ctx.strokeStyle = isHighlighted ? colors.primary : colors.border;
          ctx.lineWidth = isHighlighted ? 2.2 : 1.1;
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
          ctx.stroke();
        }
        ctx.setLineDash([]);

        ctx.font = '11px sans-serif';
        ctx.textAlign = 'center';
        for (const n of nodes) {
          const p = graphState.positions.get(n.id);
          if (!p) continue;
          const commNum = Number.parseInt(String(n.communityId || '1').replace(/\\D+/g, ''), 10) || 1;
          const fill = palette[(commNum - 1) % palette.length];
          const r = n.isGodNode ? 13 : n.kind === 'file' ? 8 : 6;
          const isSelected = graphState.selectedId === n.id;

          if (n.isGodNode || isSelected) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
            ctx.strokeStyle = isSelected ? colors.text : colors.primary;
            ctx.lineWidth = 2;
            ctx.stroke();
          }

          ctx.beginPath();
          ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = colors.card;
          ctx.lineWidth = 1.5;
          ctx.stroke();

          if (n.isGodNode || isSelected || nodes.length <= 45) {
            ctx.fillStyle = colors.text;
            ctx.fillText(String(n.label || '').slice(0, 22), p.x, p.y - r - 6);
          }
        }
        ctx.restore();
      }

      const graphCanvas = document.getElementById('graph-canvas');
      if (graphCanvas) {
        function canvasToWorld(ev) {
          const rect = graphCanvas.getBoundingClientRect();
          const scaleX = graphCanvas.width / Math.max(1, rect.width);
          const scaleY = graphCanvas.height / Math.max(1, rect.height);
          const sx = (ev.clientX - rect.left) * scaleX;
          const sy = (ev.clientY - rect.top) * scaleY;
          const cx = graphCanvas.width / 2;
          const cy = graphCanvas.height / 2;
          const wx = (sx - cx - graphState.panX) / graphState.zoom + cx;
          const wy = (sy - cy - graphState.panY) / graphState.zoom + cy;
          return { wx, wy, sx, sy };
        }
        graphCanvas.addEventListener('pointerdown', (ev) => {
          const { wx, wy, sx, sy } = canvasToWorld(ev);
          const { nodes } = getVisibleGraphElements();
          let hitNode = null;
          for (let i = nodes.length - 1; i >= 0; i -= 1) {
            const p = graphState.positions.get(nodes[i].id);
            if (!p) continue;
            const dist = Math.hypot(wx - p.x, wy - p.y);
            if (dist <= 16) {
              hitNode = nodes[i];
              break;
            }
          }
          graphState.lastX = sx;
          graphState.lastY = sy;
          if (hitNode) {
            graphState.draggingMode = 'node';
            graphState.dragNode = hitNode;
            populateGraphInspector(hitNode.id);
            renderKnowledgeGraphCanvas();
          } else {
            graphState.draggingMode = 'pan';
          }
        });
        graphCanvas.addEventListener('pointermove', (ev) => {
          if (!graphState.draggingMode) return;
          const { sx, sy } = canvasToWorld(ev);
          const dx = sx - graphState.lastX;
          const dy = sy - graphState.lastY;
          graphState.lastX = sx;
          graphState.lastY = sy;
          if (graphState.draggingMode === 'node' && graphState.dragNode) {
            const p = graphState.positions.get(graphState.dragNode.id);
            if (p) {
              p.x += dx / graphState.zoom;
              p.y += dy / graphState.zoom;
              renderKnowledgeGraphCanvas();
            }
          } else if (graphState.draggingMode === 'pan') {
            graphState.panX += dx;
            graphState.panY += dy;
            renderKnowledgeGraphCanvas();
          }
        });
        window.addEventListener('pointerup', () => {
          graphState.draggingMode = null;
          graphState.dragNode = null;
        });
        graphCanvas.addEventListener('wheel', (ev) => {
          ev.preventDefault();
          graphState.zoom = Math.max(0.35, Math.min(3, graphState.zoom * (ev.deltaY < 0 ? 1.12 : 0.9)));
          renderKnowledgeGraphCanvas();
        }, { passive: false });
      }

      document.getElementById('btn-graph-zoom-in')?.addEventListener('click', () => {
        graphState.zoom = Math.min(3, graphState.zoom * 1.2);
        renderKnowledgeGraphCanvas();
      });
      document.getElementById('btn-graph-zoom-out')?.addEventListener('click', () => {
        graphState.zoom = Math.max(0.35, graphState.zoom * 0.85);
        renderKnowledgeGraphCanvas();
      });
      document.getElementById('btn-graph-reset')?.addEventListener('click', () => {
        graphState.zoom = 1;
        graphState.panX = 0;
        graphState.panY = 0;
        renderKnowledgeGraphCanvas();
      });
      document.getElementById('btn-rebuild-graph')?.addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'rebuildGraph' });
      });
      document.getElementById('btn-graph-open-file')?.addEventListener('click', (ev) => {
        const btn = ev.currentTarget;
        const fp = btn?.getAttribute('data-file-path');
        if (fp && vscode) vscode.postMessage({ type: 'openFileAtNode', filePath: fp, nodeId: graphState.selectedId });
      });
      for (const gfBtn of document.querySelectorAll('.graph-filter-btn')) {
        gfBtn.addEventListener('click', () => {
          graphState.kind = gfBtn.getAttribute('data-graph-kind') || 'all';
          for (const b of document.querySelectorAll('.graph-filter-btn')) {
            b.classList.toggle('active', b.getAttribute('data-graph-kind') === graphState.kind);
          }
          renderKnowledgeGraphCanvas();
        });
      }
      document.getElementById('graph-node-filter')?.addEventListener('input', (ev) => {
        graphState.query = ev.target.value || '';
        renderKnowledgeGraphCanvas();
      });

      // Delegated navigation pills (jump tab, focus node, open file)
      document.addEventListener('click', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement)) return;
        const jumpEl = target.closest('[data-jump-tab]');
        if (jumpEl) {
          const tab = jumpEl.getAttribute('data-jump-tab');
          if (tab) switchTab(tab);
          return;
        }
        const focusEl = target.closest('[data-focus-node]');
        if (focusEl) {
          const nodeId = focusEl.getAttribute('data-focus-node');
          if (nodeId) {
            switchTab('graph');
            populateGraphInspector(nodeId);
            renderKnowledgeGraphCanvas();
          }
          return;
        }
        const openEl = target.closest('[data-open-file]');
        if (openEl) {
          const filePath = openEl.getAttribute('data-open-file');
          if (filePath && vscode) vscode.postMessage({ type: 'openFileAtNode', filePath });
        }
      });

      // Local BM25 / Substring Search (standalone + live Webview mirror)
      let activeSearchType = 'all';
      function runLocalSearch(query, typeFilter) {
        const docs = Array.isArray(hubData.searchDocs) ? hubData.searchDocs : [];
        const cleanQ = String(query || '').trim().toLowerCase();
        const terms = cleanQ.split(/\\s+/).filter(Boolean);
        const matches = [];
        for (const d of docs) {
          if (typeFilter !== 'all' && d.type !== typeFilter) continue;
          if (!cleanQ) {
            matches.push({ ...d, score: 1 });
            continue;
          }
          const hay = ((d.title || '') + ' ' + (d.subtitle || '') + ' ' + (d.snippet || '') + ' ' + (d.filePath || '')).toLowerCase();
          let score = 0;
          if ((d.title || '').toLowerCase().includes(cleanQ)) score += 3;
          if ((d.filePath || '').toLowerCase().includes(cleanQ)) score += 2.5;
          for (const t of terms) {
            if (hay.includes(t)) score += 1;
          }
          if (score > 0) matches.push({ ...d, score });
        }
        matches.sort((a, b) => b.score - a.score);
        return matches.slice(0, 15);
      }

      function renderSearchResultsList(items, totalLabel) {
        const container = document.getElementById('offline-search-results');
        const countEl = document.getElementById('offline-search-count');
        if (countEl && totalLabel !== undefined) countEl.textContent = totalLabel;
        if (!container) return;
        container.textContent = '';
        if (!items || items.length === 0) {
          const p = document.createElement('p');
          p.className = 'muted';
          p.textContent = 'No matching files, symbols, commits, or sessions found.';
          container.appendChild(p);
          return;
        }
        for (const r of items) {
          const card = document.createElement('article');
          card.className = 'search-item';
          const head = document.createElement('div');
          head.className = 'search-item-head';
          const title = document.createElement('strong');
          title.textContent = r.title || r.id || 'Item';
          const badge = document.createElement('span');
          badge.className = 'badge badge-other';
          badge.textContent = r.type || 'match';
          head.appendChild(title);
          head.appendChild(badge);
          card.appendChild(head);

          if (r.subtitle) {
            const sub = document.createElement('div');
            sub.className = 'muted';
            sub.textContent = r.subtitle;
            card.appendChild(sub);
          }
          if (r.snippet) {
            const snip = document.createElement('div');
            snip.textContent = r.snippet;
            card.appendChild(snip);
          }
          const acts = document.createElement('div');
          acts.className = 'actions';
          if (r.nodeId) {
            const gBtn = document.createElement('button');
            gBtn.type = 'button';
            gBtn.className = 'chip-btn';
            gBtn.setAttribute('data-focus-node', r.nodeId);
            gBtn.textContent = 'Show in Graph';
            acts.appendChild(gBtn);
          }
          if (r.filePath && vscode) {
            const oBtn = document.createElement('button');
            oBtn.type = 'button';
            oBtn.className = 'chip-btn';
            oBtn.setAttribute('data-open-file', r.filePath);
            oBtn.textContent = 'Open File';
            acts.appendChild(oBtn);
          }
          if (acts.childNodes.length > 0) card.appendChild(acts);
          container.appendChild(card);
        }
      }

      function triggerSearch() {
        const q = document.getElementById('offline-search-input')?.value || '';
        const local = runLocalSearch(q, activeSearchType);
        renderSearchResultsList(local, local.length + ' match(es)');
        if (vscode && q.trim()) {
          vscode.postMessage({
            type: 'searchQuery',
            query: q,
            types: activeSearchType === 'all' ? [] : [activeSearchType],
          });
        }
      }
      document.getElementById('offline-search-input')?.addEventListener('input', triggerSearch);
      for (const stBtn of document.querySelectorAll('.search-type-btn')) {
        stBtn.addEventListener('click', () => {
          activeSearchType = stBtn.getAttribute('data-search-type') || 'all';
          for (const b of document.querySelectorAll('.search-type-btn')) {
            b.classList.toggle('active', b.getAttribute('data-search-type') === activeSearchType);
          }
          triggerSearch();
        });
      }

      // Offline Chat (VS Code host + standalone browser local engine)
      let lastOfflineChatQuestion = '';
      function appendChatBubble(role, metaText, bodyText, citations, relatedNodeIds) {
        const thread = document.getElementById('offline-chat-thread');
        if (!thread) return;
        const bubble = document.createElement('div');
        bubble.className = 'chat-bubble ' + role;
        const meta = document.createElement('div');
        meta.className = 'chat-bubble-meta';
        meta.textContent = metaText;
        const body = document.createElement('div');
        body.textContent = bodyText;
        bubble.appendChild(meta);
        bubble.appendChild(body);
        if (Array.isArray(relatedNodeIds) && relatedNodeIds.length > 0) {
          const row = document.createElement('div');
          row.className = 'chip-row xray-subhead';
          for (const nid of relatedNodeIds.slice(0, 6)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chip-btn mono';
            btn.setAttribute('data-focus-node', nid);
            btn.textContent = nid.replace(/^(?:file|plugin|session|error|commit):/, '');
            row.appendChild(btn);
          }
          bubble.appendChild(row);
        }
        thread.appendChild(bubble);
        thread.scrollTop = thread.scrollHeight;
      }

      function answerStandaloneChatLocally(question) {
        const q = String(question || '').toLowerCase();
        const xray = hubData.xray;
        const graph = hubData.graph || { nodes: [], edges: [], godNodes: [], communities: [] };
        if (/god\\s+node|explain|architecture|completed\\s+project|tech\\s+stack/.test(q) && xray) {
          const gods = (graph.godNodes || []).slice(0, 5).map((g) => (g.path || g.label) + ' (deg ' + g.degree + ')').join(', ');
          const text = 'Project: ' + (xray.projectName || 'Workspace') + ' (' + (xray.projectType || 'general') + ')\\n'
            + 'Tech Stack: ' + ((xray.techStack || []).join(', ') || 'General') + '\\n'
            + 'Files: ' + (xray.totalFiles || 0) + ' | Commits: ' + (xray.gitHistory?.totalCommitsScanned || 0) + '\\n'
            + 'Top God Nodes: ' + (gods || 'None');
          return {
            replyMarkdown: text,
            relatedNodeIds: (graph.godNodes || []).slice(0, 5).map((g) => g.nodeId),
          };
        }
        if (/blast\\s+radius|what\\s+breaks|depends/.test(q)) {
          const target = (graph.godNodes || [])[0];
          const edges = target ? (graph.edges || []).filter((e) => e.target === target.nodeId) : [];
          return {
            replyMarkdown: target
              ? 'Top hub ' + (target.path || target.label) + ' has ' + edges.length + ' direct incoming dependent(s) in this hub export.'
              : 'No target hub node available.',
            relatedNodeIds: target ? [target.nodeId] : [],
          };
        }
        const hits = runLocalSearch(question, 'all').slice(0, 5);
        return {
          replyMarkdown: hits.length > 0
            ? hits.map((h) => '[' + h.type + '] ' + h.title + ': ' + (h.subtitle || '')).join('\\n')
            : 'No offline match found in standalone hub.',
          relatedNodeIds: hits.map((h) => h.nodeId).filter(Boolean),
        };
      }

      function submitOfflineChat(question) {
        const clean = String(question || '').trim();
        if (!clean) return;
        lastOfflineChatQuestion = clean;
        appendChatBubble('user', 'You', clean, [], []);
        if (vscode) {
          vscode.postMessage({ type: 'offlineChatQuery', question: clean });
        } else {
          const localRes = answerStandaloneChatLocally(clean);
          appendChatBubble('assistant', 'Offline Hub Chat (Local)', localRes.replyMarkdown, [], localRes.relatedNodeIds);
        }
      }

      const chatInput = document.getElementById('offline-chat-input');
      document.getElementById('btn-send-offline-chat')?.addEventListener('click', () => {
        if (!chatInput) return;
        const q = chatInput.value;
        chatInput.value = '';
        submitOfflineChat(q);
      });
      chatInput?.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          const q = chatInput.value;
          chatInput.value = '';
          submitOfflineChat(q);
        }
      });
      for (const chipBtn of document.querySelectorAll('.chat-chip-btn')) {
        chipBtn.addEventListener('click', () => {
          const q = chipBtn.getAttribute('data-chat-prompt');
          if (q) submitOfflineChat(q);
        });
      }
      document.getElementById('btn-enhance-online-chat')?.addEventListener('click', () => {
        const q = lastOfflineChatQuestion || chatInput?.value.trim() || 'Analyze current architecture and session trends';
        if (vscode) {
          vscode.postMessage({ type: 'enhanceChatOnline', question: q });
        }
      });

      window.addEventListener('message', (ev) => {
        const msg = ev.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'setupSaved' && saveSetupStatus) {
          saveSetupStatus.textContent = msg.ok ? 'Saved & applied to User Settings + Autopilot Profile.' : (msg.error || 'Could not save settings.');
        } else if (msg.type === 'aiCoachResult' && aiOutput) {
          aiOutput.classList.remove('hidden');
          aiOutput.textContent = msg.ok
            ? '[Source: ' + (msg.source || 'online_ai') + ']\\n' + (msg.answer || '')
            : 'AI Deep Coach unavailable (' + (msg.reason || 'error') + ').';
        } else if (msg.type === 'onlineEnrichResult') {
          const st = document.getElementById('plugin-enrich-status');
          if (st) st.textContent = msg.message || '';
        } else if (msg.type === 'offlineChatResult') {
          appendChatBubble(
            'assistant',
            msg.mode === 'online_ai' ? 'Online AI Enhanced (Redacted Context)' : 'Offline Chat (Deterministic)',
            msg.replyMarkdown || msg.answer || 'No response.',
            msg.citations || [],
            msg.relatedNodeIds || []
          );
        } else if (msg.type === 'searchResult' && Array.isArray(msg.results)) {
          renderSearchResultsList(msg.results, (msg.totalMatches ?? msg.results.length) + ' match(es)');
        } else if (msg.type === 'graphUpdated' && msg.graph) {
          hubData.graph = msg.graph;
          graphState.positions.clear();
          renderKnowledgeGraphCanvas();
        } else if (msg.type === 'autopilotToggled') {
          const badge = document.getElementById('studio-autopilot-status-badge');
          if (badge) badge.textContent = msg.label || (msg.paused ? 'Paused' : 'Live Autopilot Active');
        } else if (msg.type === 'copyReportResult') {
          const st = document.getElementById('mistake-export-status');
          if (st) st.textContent = msg.ok ? 'Copied ' + (msg.formatLabel || 'report') + ' to clipboard.' : (msg.error || 'Could not copy report.');
        } else if (msg.type === 'importChatResult') {
          const st = document.getElementById('import-chat-status');
          if (st) {
            st.textContent = msg.ok
              ? 'Imported ' + (msg.importedCount || 0) + ' turn(s) (' + (msg.skippedDuplicatesCount || 0) + ' duplicates skipped).'
              : (msg.error || 'Import failed.');
          }
        } else if (msg.type === 'expectedOutcomeSaved') {
          const disp = document.querySelector('[data-expected-display="' + msg.entryId + '"]');
          if (disp && msg.ok) disp.textContent = msg.expectedOutcome || '';
          const ed = document.querySelector('[data-expected-editor="' + msg.entryId + '"]');
          if (ed && msg.ok) ed.classList.add('hidden');
        } else if (msg.type === 'pptxExportResult') {
          const st = document.getElementById('mistake-export-status');
          if (st) st.textContent = msg.ok ? 'Exported .pptx presentation: ' + (msg.outputPath || '') : (msg.error || 'PPTX export failed.');
        } else if (msg.type === 'behaviorSyncResult') {
          const st = document.getElementById('behavior-sync-status');
          if (st) st.textContent = msg.message || '';
        } else if (msg.type === 'onlineModeChanged') {
          const pill = document.getElementById('online-status-pill');
          const lbl = document.getElementById('online-status-label');
          const isOn = Boolean(msg.enabled);
          if (pill) {
            pill.classList.toggle('online', isOn);
            pill.classList.toggle('offline', !isOn);
            pill.setAttribute('aria-pressed', isOn ? 'true' : 'false');
          }
          if (lbl) {
            lbl.textContent = msg.label || (isOn ? 'Mode: Online Enhanced' : 'Mode: Offline (100% Local)');
          }
          if (onlineEnabledBox) onlineEnabledBox.checked = isOn;
          syncOnlineControlStates(isOn);
        } else if (msg.type === 'projectGoalSaved') {
          const gst = document.getElementById('goal-save-status');
          const gText = document.getElementById('journey-goal-text');
          if (gst) gst.textContent = msg.ok ? 'Saved to .vibelog/GOAL.md cleanly.' : (msg.error || 'Could not save goal.');
          if (gText && msg.ok && msg.goalText) gText.textContent = msg.goalText;
          if (msg.ok) document.getElementById('goal-editor-box')?.classList.add('hidden');
        } else if (msg.type === 'reportsFolderUpdated' && msg.visibleDir) {
          const d1 = document.getElementById('reports-visible-dir-label');
          const d2 = document.getElementById('studio-reports-dir-display');
          if (d1) d1.textContent = 'Folder: ' + msg.visibleDir;
          if (d2) d2.textContent = msg.visibleDir;
        }
      });

      // Saved Reports Shelf & Project Journey handlers
      document.getElementById('btn-shelf-export-pptx')?.addEventListener('click', () => {
        if (!vscode) return;
        const st = document.getElementById('reports-shelf-status');
        if (st) st.textContent = 'Exporting PowerPoint (.pptx) to Visible Reports Hub...';
        vscode.postMessage({ type: 'exportPptx' });
      });

      document.getElementById('btn-shelf-export-bundle')?.addEventListener('click', () => {
        const exportBtn = document.getElementById('btn-export-bundle');
        if (exportBtn) exportBtn.click();
      });

      document.getElementById('btn-open-reports-folder')?.addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'openReportsFolder' });
      });

      document.getElementById('btn-choose-reports-folder')?.addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'chooseReportsFolder' });
      });

      document.getElementById('saved-reports-shelf')?.addEventListener('click', (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement) || !vscode) return;
        const openBtn = target.closest('[data-open-report]');
        if (openBtn) {
          const filePath = openBtn.getAttribute('data-open-report');
          if (filePath) vscode.postMessage({ type: 'openReportFile', filePath });
          return;
        }
        const revBtn = target.closest('[data-reveal-report]');
        if (revBtn) {
          const filePath = revBtn.getAttribute('data-reveal-report');
          if (filePath) vscode.postMessage({ type: 'revealReportInExplorer', filePath });
        }
      });

      document.getElementById('btn-toggle-goal-editor')?.addEventListener('click', () => {
        document.getElementById('goal-editor-box')?.classList.toggle('hidden');
      });

      document.getElementById('btn-save-project-goal')?.addEventListener('click', () => {
        if (!vscode) return;
        const ta = document.getElementById('project-goal-textarea');
        const gst = document.getElementById('goal-save-status');
        const goalText = ta ? ta.value.trim() : '';
        if (gst) gst.textContent = 'Redacting and saving to .vibelog/GOAL.md...';
        vscode.postMessage({ type: 'saveProjectGoal', goalText });
      });

      document.getElementById('btn-refresh-journey')?.addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'refreshJourney' });
      });

      // Mistake Lab, Organizer & 1-Click Report handlers
      for (const tFilterBtn of document.querySelectorAll('.thread-filter-btn')) {
        tFilterBtn.addEventListener('click', () => {
          const st = tFilterBtn.getAttribute('data-thread-status') || 'all';
          for (const b of document.querySelectorAll('.thread-filter-btn')) {
            b.classList.toggle('active', b.getAttribute('data-thread-status') === st);
          }
          for (const card of document.querySelectorAll('.thread-card')) {
            const cardSt = card.getAttribute('data-thread-status') || '';
            card.classList.toggle('hidden', st !== 'all' && cardSt !== st);
          }
        });
      }

      document.getElementById('btn-toggle-import-drawer')?.addEventListener('click', () => {
        document.getElementById('import-chat-body')?.classList.toggle('hidden');
      });

      document.getElementById('btn-import-chat-submit')?.addEventListener('click', () => {
        if (!vscode) return;
        const rawText = document.getElementById('import-chat-text')?.value || '';
        const format = document.getElementById('import-chat-format')?.value || 'auto';
        const chatTitle = document.getElementById('import-chat-title')?.value || '';
        const st = document.getElementById('import-chat-status');
        if (!rawText.trim()) {
          if (st) st.textContent = 'Paste a chat transcript first.';
          return;
        }
        if (st) st.textContent = 'Redacting & importing turns...';
        vscode.postMessage({ type: 'importChatTranscript', rawText, format, chatTitle });
      });

      document.getElementById('btn-import-chat-file')?.addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'pickImportChatFile' });
      });

      document.getElementById('btn-export-pptx')?.addEventListener('click', () => {
        if (!vscode) return;
        const st = document.getElementById('mistake-export-status');
        if (st) st.textContent = 'Generating native OOXML .pptx slide deck...';
        vscode.postMessage({ type: 'exportPptx' });
      });

      document.getElementById('btn-sync-behavior-agents')?.addEventListener('click', () => {
        if (!vscode) return;
        const st = document.getElementById('behavior-sync-status');
        if (st) st.textContent = 'Preparing AGENTS.md diff preview...';
        vscode.postMessage({ type: 'syncBehaviorAgents' });
      });

      async function copyTextLocallyOrViaHost(text) {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {
          // fallback via extension host below
        }
        if (vscode) {
          vscode.postMessage({ type: 'copySummary', text });
          return true;
        }
        return false;
      }

      function buildStandaloneFallbackCopy(format) {
        const xray = hubData.xray || {};
        const gaps = hubData.gaps?.gaps || [];
        const threads = hubData.organized?.threads || [];
        if (format === 'pptOutline') {
          return [
            '# Slide 1: ' + (xray.projectName || 'VibeLog Workspace'),
            '- Files Scanned: ' + (xray.totalFiles || 0),
            '# Slide 2: Organized Threads (' + threads.length + ')',
            ...threads.slice(0, 4).map((t) => '- [' + t.status + '] ' + t.title),
            '# Slide 3: Mistake Lab (' + gaps.length + ')',
            ...gaps.slice(0, 4).map((g) => '- ' + g.rootCauseCategory + ': ' + g.rootCause),
          ].join('\\n');
        }
        return [
          'VibeLog Report — ' + (xray.projectName || 'Workspace'),
          'Threads: ' + threads.length + ' | Mistakes: ' + gaps.length,
          ...gaps.slice(0, 4).map((g) => '- [' + g.rootCauseCategory + '] ' + g.rootCause),
        ].join('\\n');
      }

      for (const copyRepBtn of document.querySelectorAll('[data-copy-report]')) {
        copyRepBtn.addEventListener('click', async () => {
          const fmt = copyRepBtn.getAttribute('data-copy-report') || 'markdown';
          const st = document.getElementById('mistake-export-status');
          if (vscode) {
            if (st) st.textContent = 'Preparing redacted ' + fmt + '...';
            vscode.postMessage({ type: 'copyReportFormat', format: fmt });
          } else {
            const ok = await copyTextLocallyOrViaHost(buildStandaloneFallbackCopy(fmt));
            if (st) st.textContent = ok ? 'Copied ' + fmt + ' from standalone hub.' : 'Copy unavailable.';
          }
        });
      }

      document.getElementById('tab-mistakes')?.addEventListener('click', async (ev) => {
        const target = ev.target;
        if (!(target instanceof HTMLElement)) return;

        const copyPromptBtn = target.closest('.copy-corrected-prompt-btn');
        if (copyPromptBtn) {
          const promptText = copyPromptBtn.getAttribute('data-corrected-prompt') || '';
          const ok = await copyTextLocallyOrViaHost(promptText);
          const st = document.getElementById('mistake-export-status');
          if (st) st.textContent = ok ? 'Copied corrected prompt to clipboard.' : 'Copy unavailable.';
          return;
        }

        const editBtn = target.closest('[data-edit-expected]');
        if (editBtn) {
          const entryId = editBtn.getAttribute('data-edit-expected');
          const box = document.querySelector('[data-expected-editor="' + entryId + '"]');
          if (box) box.classList.toggle('hidden');
          return;
        }

        const saveExpBtn = target.closest('[data-save-expected]');
        if (saveExpBtn && vscode) {
          const entryId = saveExpBtn.getAttribute('data-save-expected');
          const inp = document.querySelector('[data-expected-input="' + entryId + '"]');
          vscode.postMessage({
            type: 'updateExpectedOutcome',
            entryId,
            expectedOutcome: inp ? inp.value : '',
          });
        }
      });

      const copySummaryBtn = document.getElementById('btn-copy-summary');
      const summaryPre = document.getElementById('plain-summary-text');
      const copyStatus = document.getElementById('copy-summary-status');
      if (copySummaryBtn && summaryPre) {
        copySummaryBtn.addEventListener('click', async () => {
          const text = summaryPre.textContent || '';
          let copied = false;
          try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
              await navigator.clipboard.writeText(text);
              copied = true;
            }
          } catch {
            copied = false;
          }
          if (!copied && vscode) {
            vscode.postMessage({ type: 'copySummary', text });
            copied = true;
          }
          if (copyStatus) {
            copyStatus.textContent = copied ? 'Copied summary.' : 'Copy unavailable.';
          }
        });
      }

      function svgToImage(svgText) {
        return new Promise((resolve, reject) => {
          const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Failed to render SVG to Image'));
          };
          img.src = url;
        });
      }

      async function rasterizeSvgToPng(svgText, scale = 2) {
        const img = await svgToImage(svgText);
        const w = img.naturalWidth || 800;
        const h = img.naturalHeight || 340;
        const canvas = document.createElement('canvas');
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = chartData.themeBg || '#FAF8F5';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, w, h);
        return { dataUrl: canvas.toDataURL('image/png'), width: w, height: h };
      }

      async function rasterizeCompositeReport(scale = 2) {
        const rendered = [];
        let maxW = 820;
        let totalH = 72;
        const gap = 16;
        for (const item of chartData.charts) {
          const img = await svgToImage(item.svg);
          const w = img.naturalWidth || 800;
          const h = img.naturalHeight || 340;
          maxW = Math.max(maxW, w);
          totalH += h + gap;
          rendered.push({ img, w, h });
        }
        const canvas = document.createElement('canvas');
        canvas.width = maxW * scale;
        canvas.height = totalH * scale;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = chartData.themeBg || '#FAF8F5';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.fillStyle = chartData.themeText || '#1F2421';
        ctx.font = 'bold 20px Georgia, serif';
        ctx.fillText('VibeLog Analytics Report (2x High-DPI)', 24, 38);

        let y = 64;
        for (const r of rendered) {
          const x = Math.round((maxW - r.w) / 2);
          ctx.drawImage(r.img, x, y, r.w, r.h);
          y += r.h + gap;
        }
        return canvas.toDataURL('image/png');
      }

      function normalizeBlobToPngDataUrl(blob) {
        return new Promise((resolve, reject) => {
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = img.naturalWidth || img.width;
              canvas.height = img.naturalHeight || img.height;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0);
              resolve(canvas.toDataURL('image/png'));
            } catch (e) {
              reject(e);
            } finally {
              URL.revokeObjectURL(url);
            }
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Could not decode pasted clipboard image'));
          };
          img.src = url;
        });
      }

      document.addEventListener('paste', async (ev) => {
        const items = ev.clipboardData && ev.clipboardData.items ? Array.from(ev.clipboardData.items) : [];
        const imageItem = items.find((it) => it.type && it.type.startsWith('image/'));
        if (!imageItem) return;
        const entryId = entrySelect.value;
        if (!entryId) {
          pasteStatus.textContent = 'No entry available to attach screenshot.';
          return;
        }
        ev.preventDefault();
        const blob = imageItem.getAsFile();
        if (!blob) return;
        try {
          const pngDataUrl = await normalizeBlobToPngDataUrl(blob);
          const approxBytes = Math.floor((pngDataUrl.split(',')[1] || '').length * 0.75);
          if (approxBytes > 5 * 1024 * 1024) {
            pasteStatus.textContent = 'Pasted PNG exceeds 5 MB limit.';
            return;
          }
          pendingAttachment = { entryId, pngBase64: pngDataUrl };
          previewImg.src = pngDataUrl;
          previewMeta.textContent = 'Entry: ' + entryId + ' | Normalized PNG (~' + Math.round(approxBytes / 1024) + ' KB)';
          modal.classList.add('open');
        } catch (err) {
          pasteStatus.textContent = err.message;
        }
      });

      document.getElementById('btn-cancel-paste').addEventListener('click', () => {
        pendingAttachment = null;
        previewImg.removeAttribute('src');
        modal.classList.remove('open');
      });

      document.getElementById('btn-confirm-paste').addEventListener('click', () => {
        if (!pendingAttachment || !vscode) return;
        vscode.postMessage({
          type: 'confirmAttachment',
          entryId: pendingAttachment.entryId,
          pngBase64: pendingAttachment.pngBase64,
        });
        pendingAttachment = null;
        previewImg.removeAttribute('src');
        modal.classList.remove('open');
      });

      for (const btn of document.querySelectorAll('.btn-save-svg')) {
        btn.addEventListener('click', () => {
          const chartName = btn.getAttribute('data-chart');
          const found = chartData.charts.find((c) => c.key === chartName);
          if (found && vscode) {
            vscode.postMessage({ type: 'saveChartAsset', chartName, format: 'svg', data: found.svg });
          }
        });
      }

      for (const btn of document.querySelectorAll('.btn-save-png')) {
        btn.addEventListener('click', async () => {
          const chartName = btn.getAttribute('data-chart');
          const found = chartData.charts.find((c) => c.key === chartName);
          if (found && vscode) {
            const { dataUrl } = await rasterizeSvgToPng(found.svg, 2);
            vscode.postMessage({ type: 'saveChartAsset', chartName, format: 'png', data: dataUrl });
          }
        });
      }

      document.getElementById('btn-save-composite').addEventListener('click', async () => {
        if (!vscode) return;
        const dataUrl = await rasterizeCompositeReport(2);
        vscode.postMessage({ type: 'saveChartAsset', chartName: 'full-report', format: 'png', data: dataUrl });
      });

      document.getElementById('btn-export-bundle').addEventListener('click', async () => {
        if (!vscode) return;
        const pngAssets = {};
        for (const c of chartData.charts) {
          const { dataUrl } = await rasterizeSvgToPng(c.svg, 2);
          pngAssets[c.key] = dataUrl;
        }
        pngAssets['full-report'] = await rasterizeCompositeReport(2);
        vscode.postMessage({ type: 'exportBundle', pngAssets });
      });

      document.getElementById('btn-refresh').addEventListener('click', () => {
        if (vscode) vscode.postMessage({ type: 'refresh' });
      });
    })();
  `;
}

function buildHtmlDocument({
  cspSource = '',
  nonce = null,
  standalone = false,
  analysis,
  charts,
  themeName = 'light-editorial',
  customAccentHex = '',
  density = 'comfortable',
  isTrusted = false,
  mediaUriMap = {},
  summaryText = null,
  scopeState = null,
  pluginReport = null,
  onlineStatus = null,
  config = null,
  initialTab = 'overview',
  projectXray = null,
  graph = null,
  searchIndex = null,
  autopilotProfile = null,
  autopilotStatus = null,
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  projectJourney = null,
  savedReportsIndex = null,
  visibleReportsDir = '',
}) {
  const effectiveConfig = config || DEFAULT_CONFIG;
  const resolvedTheme = resolveTheme(themeName, {
    customAccentHex: customAccentHex || effectiveConfig?.ui?.customAccentHex || '',
    density: density || effectiveConfig?.ui?.density || 'comfortable',
  });
  const s = analysis.summary;
  const r = analysis.rolling;
  const ba = analysis.beforeAfterLessons;
  const resolvedScope = {
    activeScope: scopeState?.activeScope === 'global' ? 'global' : 'project',
    hasWorkspace: scopeState?.hasWorkspace !== false,
    projectCount:
      typeof scopeState?.projectCount === 'number'
        ? scopeState.projectCount
        : (analysis.entries || []).length,
    globalCount: typeof scopeState?.globalCount === 'number' ? scopeState.globalCount : null,
    fallbackBanner:
      typeof scopeState?.fallbackBanner === 'string' && scopeState.fallbackBanner.trim()
        ? scopeState.fallbackBanner.trim()
        : null,
  };
  const resolvedOnlineStatus = {
    enabled: Boolean(onlineStatus?.enabled ?? effectiveConfig?.online?.enabled),
    allowPluginLookup: Boolean(
      onlineStatus?.allowPluginLookup ?? effectiveConfig?.online?.allowPluginLookup
    ),
    allowAiCoach: Boolean(onlineStatus?.allowAiCoach ?? effectiveConfig?.online?.allowAiCoach),
    hasApiKey: Boolean(onlineStatus?.hasApiKey),
  };

  const activeTab =
    initialTab === 'details' ||
    initialTab === 'plugins' ||
    initialTab === 'setup' ||
    initialTab === 'graph' ||
    initialTab === 'chat' ||
    initialTab === 'mistakes' ||
    initialTab === 'journey'
      ? initialTab
      : 'overview';

  const canWriteWorkspace = isTrusted && resolvedScope.hasWorkspace;
  const resolvedSummaryText =
    typeof summaryText === 'string' && summaryText.length > 0
      ? summaryText
      : generateSummaryText(analysis.entries || [], analysis);

  const entryOptionsHtml =
    analysis.entries.length > 0
      ? [...analysis.entries]
          .reverse()
          .map(
            (e) =>
              `<option value="${escapeHtml(e.entry_id)}">${escapeHtml(e.entry_id)} (${escapeHtml(e.timestamp || '')})</option>`
          )
          .join('\n')
      : '<option value="">No entries</option>';

  const chartDefs = [
    { key: 'daily-score', label: 'Daily Score & 7-Day MA', svg: charts.dailyScore },
    { key: 'before-after', label: 'Before vs. After LESSONS.md', svg: charts.beforeAfter },
    { key: 'waterfall', label: 'Score Driver Waterfall', svg: charts.waterfall },
    { key: 'pareto', label: 'Problem Impact Pareto', svg: charts.pareto },
    { key: 'error-delta-histogram', label: 'Error Delta Histogram', svg: charts.errorDeltaHistogram },
    { key: 'hour-ide-heatmap', label: 'Hour-of-Day x IDE Heatmap', svg: charts.hourIdeHeatmap },
  ];

  // Safely embed SVGs & swatches in a JSON script payload (escaping `<` to `\u003c` so </script> injection is impossible)
  const embeddedChartDataJson = JSON.stringify({
    themeBg: resolvedTheme.bg,
    themeText: resolvedTheme.text,
    swatches: THEME_SWATCHES,
    charts: chartDefs.map((c) => ({ key: c.key, label: c.label, svg: c.svg })),
  }).replace(/</g, '\\u003c');

  const compactGraph = graph
    ? {
        stats: graph.stats,
        nodes: (graph.nodes || []).slice(0, 180),
        edges: (graph.edges || []).slice(0, 420),
        communities: (graph.communities || []).slice(0, 20),
        godNodes: (graph.godNodes || []).slice(0, 10),
      }
    : { stats: { nodeCount: 0, edgeCount: 0, extractedEdgeCount: 0, inferredEdgeCount: 0, communityCount: 0 }, nodes: [], edges: [], communities: [], godNodes: [] };

  const compactXray = projectXray
    ? {
        projectName: projectXray.projectName,
        projectType: projectXray.projectType,
        techStack: projectXray.techStack,
        totalFiles: projectXray.totalFiles,
        totalBytes: projectXray.totalBytes,
        languages: (projectXray.languages || []).slice(0, 10),
        entrypoints: projectXray.entrypoints || [],
        gitHistory: projectXray.gitHistory
          ? {
              available: Boolean(projectXray.gitHistory.available),
              totalCommitsScanned: projectXray.gitHistory.totalCommitsScanned || 0,
              activeDays: projectXray.gitHistory.activeDays || 0,
              hotspots: (projectXray.gitHistory.hotspots || []).slice(0, 10),
              recentCommits: (projectXray.gitHistory.recentCommits || []).slice(0, 15),
            }
          : null,
        diagnosticsSummary: projectXray.diagnosticsSummary || null,
      }
    : null;

  const compactSearchDocs = Array.isArray(searchIndex?.docs)
    ? searchIndex.docs.slice(0, 350).map((d) => ({
        id: d.id,
        type: d.type,
        title: d.title,
        subtitle: d.subtitle,
        snippet: String(d.rawBody || '').slice(0, 180),
        nodeId: d.nodeId || null,
        filePath: d.filePath || null,
      }))
    : [];

  const embeddedHubDataJson = JSON.stringify(
    sanitizePayloadStrings({
      xray: compactXray,
      graph: compactGraph,
      searchDocs: compactSearchDocs,
      autopilot: autopilotStatus || null,
      organized: organizedChats
        ? {
            totalThreads: organizedChats.totalThreads,
            resolvedCount: organizedChats.resolvedCount,
            stuckCount: organizedChats.stuckCount,
            threads: (organizedChats.threads || []).slice(0, 15).map((t) => ({
              threadId: t.threadId,
              title: t.title,
              status: t.status,
              entryCount: t.entryCount,
            })),
          }
        : null,
      gaps: gapReport
        ? {
            totalGaps: gapReport.totalGaps,
            criticalCount: gapReport.criticalCount,
            gaps: (gapReport.gaps || []).slice(0, 15).map((g) => ({
              gapId: g.gapId,
              file: g.file,
              rootCauseCategory: g.rootCauseCategory,
              rootCause: g.rootCause,
            })),
          }
        : null,
      behavior: behaviorProfile
        ? {
            sampleCount: behaviorProfile.sampleCount,
            promptSweetSpot: behaviorProfile.promptSweetSpot,
            recommendations: (behaviorProfile.recommendations || []).slice(0, 5),
          }
        : null,
    })
  ).replace(/</g, '\\u003c');

  const chartCardsHtml = chartDefs
    .map(
      (c) => `<section class="card chart-card">
        <div class="card-head">
          <h2>${escapeHtml(c.label)}</h2>
          <div class="actions">
            <button type="button" class="btn-save-svg" data-chart="${escapeHtml(c.key)}">Save SVG</button>
            <button type="button" class="btn-save-png" data-chart="${escapeHtml(c.key)}">Save PNG (2x)</button>
          </div>
        </div>
        <div class="svg-wrap" data-chart-wrap="${escapeHtml(c.key)}">${c.svg}</div>
      </section>`
    )
    .join('\n');

  const trustBannerHtml = isTrusted
    ? ''
    : '<div class="banner warn">Untrusted workspace: image attachment saves, plugin inspection, and report exports are disabled.</div>';

  const scopeBannerHtml = resolvedScope.fallbackBanner
    ? `<div class="banner info" id="scope-fallback-banner">${escapeHtml(resolvedScope.fallbackBanner)}</div>`
    : '';

  const alertBannerHtml = analysis.regressionAlert.triggered
    ? `<div class="banner alert">Regression Alert: ${escapeHtml(analysis.regressionAlert.reason)}</div>`
    : '';

  const projectScopeLabel = `This Project (${resolvedScope.projectCount})`;
  const globalScopeLabel =
    resolvedScope.globalCount !== null
      ? `All Projects (${resolvedScope.globalCount})`
      : 'All Projects';

  const quickSwatchesHtml = THEME_SWATCHES.filter((sw) => sw.signature)
    .map((sw) => {
      const active = sw.id === resolvedTheme.id;
      return `<button type="button" class="swatch-dot-btn ${active ? 'active' : ''}" data-quick-theme="${escapeHtml(sw.id)}" title="Switch to ${escapeHtml(sw.label)}" aria-label="Switch theme to ${escapeHtml(sw.label)}" style="background:linear-gradient(135deg, ${escapeHtml(sw.bg)} 50%, ${escapeHtml(sw.primary)} 50%);"></button>`;
    })
    .join('');

  const resolvedVisibleDir =
    (typeof visibleReportsDir === 'string' && visibleReportsDir.trim()) ||
    effectiveConfig?.reports?.visibleDir ||
    getDefaultVisibleReportsDir();
  const cachedOnlineMetaCount = pluginReport?.summary?.onlineCachedCount || 0;
  const onlinePillLabel = !resolvedOnlineStatus.enabled
    ? 'Mode: Offline (100% Local)'
    : onlineStatus?.cachedCount > 0 || cachedOnlineMetaCount > 0
      ? 'Mode: Online Enhanced (Cached)'
      : 'Mode: Online Enhanced';

  const savedReportsShelfHtml = renderSavedReportsShelfHtml({
    visibleDir: resolvedVisibleDir,
    savedReportsIndex,
    isTrusted,
    standalone,
  });
  const projectJourneyHtml = renderProjectJourneyTabHtml({
    projectJourney,
    isTrusted,
    standalone,
  });
  const detailedStepsHtml = renderDetailedStepsSectionHtml(analysis.entries || []);
  const projectXrayHtml = renderProjectXRayOverviewHtml({
    projectXray,
    graph,
    pluginReport,
    entriesCount: (analysis.entries || []).length,
    isTrusted,
    autopilotStatus,
  });
  const graphTabHtml = renderKnowledgeGraphTabHtml({
    graph,
    isTrusted,
    standalone,
  });
  const searchAndChatTabHtml = renderSearchAndChatTabHtml({
    projectXray,
    graph,
    searchIndex,
    resolvedOnlineStatus,
    entriesCount: (analysis.entries || []).length,
  });
  const pluginTabHtml = renderPluginIntelligenceTabHtml(pluginReport, resolvedOnlineStatus);
  const mistakeLabHtml = renderMistakeLabTabHtml({
    organizedChats,
    gapReport,
    behaviorProfile,
    isTrusted,
    standalone,
  });
  const setupStudioHtml = renderSetupStudioTabHtml({
    config: effectiveConfig,
    resolvedTheme,
    onlineStatus: resolvedOnlineStatus,
    isTrusted,
    autopilotProfile,
    autopilotStatus,
  });

  const styleBody = renderSharedStyles(resolvedTheme);
  const scriptBody = buildClientScriptBody();

  const csp = standalone
    ? buildStandaloneCsp({
        styleHash: computeSha256CspSource(styleBody),
        scriptHash: computeSha256CspSource(scriptBody),
      })
    : buildDashboardCsp(cspSource, nonce);

  const styleAttr = standalone ? '' : ` nonce="${escapeHtml(nonce)}"`;
  const scriptAttr = standalone ? '' : ` nonce="${escapeHtml(nonce)}"`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VibeLog Dashboard</title>
  <style${styleAttr}>${styleBody}</style>
</head>
<body>
  <header>
    <div>
      <h1>VibeLog Analytics</h1>
      <div class="header-meta">
        <span class="muted">Theme: ${escapeHtml(resolvedTheme.label)} (${escapeHtml(resolvedTheme.id)})</span>
        <button type="button" id="online-status-pill" class="status-pill clickable ${resolvedOnlineStatus.enabled ? 'online' : 'offline'}" aria-pressed="${resolvedOnlineStatus.enabled ? 'true' : 'false'}" title="Click to toggle Offline / Online Hybrid Mode" ${standalone ? 'disabled' : ''}>
          <span class="status-dot"></span>
          <span id="online-status-label">${escapeHtml(onlinePillLabel)}</span>
        </button>
        <span id="quick-theme-swatches" class="quick-swatches" role="group" aria-label="Quick Theme Switcher">
          ${quickSwatchesHtml}
        </span>
      </div>
    </div>
    <div class="toolbar">
      <button type="button" id="btn-export-bundle" class="primary" ${canWriteWorkspace ? '' : 'disabled'}>Export Report Bundle (SVGs + 2x PNGs)</button>
      <button type="button" id="btn-save-composite" ${canWriteWorkspace ? '' : 'disabled'}>Save Full Report PNG (2x)</button>
      <button type="button" id="btn-refresh">Refresh</button>
    </div>
  </header>

  <div class="nav-strip">
    <nav class="tab-bar" role="tablist" aria-label="VibeLog Dashboard Sections">
      <button type="button" id="tab-btn-overview" class="tab-btn ${activeTab === 'overview' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'overview' ? 'true' : 'false'}" data-tab="overview">Overview &amp; Charts</button>
      <button type="button" id="tab-btn-journey" class="tab-btn ${activeTab === 'journey' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'journey' ? 'true' : 'false'}" data-tab="journey">Project Focus &amp; Journey</button>
      <button type="button" id="tab-btn-graph" class="tab-btn ${activeTab === 'graph' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'graph' ? 'true' : 'false'}" data-tab="graph">Knowledge Graph</button>
      <button type="button" id="tab-btn-chat" class="tab-btn ${activeTab === 'chat' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'chat' ? 'true' : 'false'}" data-tab="chat">Search &amp; Offline Chat</button>
      <button type="button" id="tab-btn-mistakes" class="tab-btn ${activeTab === 'mistakes' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'mistakes' ? 'true' : 'false'}" data-tab="mistakes">Mistake Lab &amp; Organizer</button>
      <button type="button" id="tab-btn-details" class="tab-btn ${activeTab === 'details' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'details' ? 'true' : 'false'}" data-tab="details">Summary &amp; Detailed Steps</button>
      <button type="button" id="tab-btn-plugins" class="tab-btn ${activeTab === 'plugins' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'plugins' ? 'true' : 'false'}" data-tab="plugins">Plugin Intelligence</button>
      <button type="button" id="tab-btn-setup" class="tab-btn ${activeTab === 'setup' ? 'active' : ''}" role="tab" aria-selected="${activeTab === 'setup' ? 'true' : 'false'}" data-tab="setup">Setup Studio</button>
    </nav>
    <div class="scope-switcher" role="group" aria-label="Telemetry Scope">
      <span class="scope-label">Scope:</span>
      <button type="button" id="scope-btn-project" class="scope-btn ${resolvedScope.activeScope === 'project' ? 'active' : ''}" data-scope="project" ${resolvedScope.hasWorkspace ? '' : 'disabled'}>${escapeHtml(projectScopeLabel)}</button>
      <button type="button" id="scope-btn-global" class="scope-btn ${resolvedScope.activeScope === 'global' ? 'active' : ''}" data-scope="global">${escapeHtml(globalScopeLabel)}</button>
    </div>
  </div>

  ${scopeBannerHtml}
  ${trustBannerHtml}
  ${alertBannerHtml}
  ${savedReportsShelfHtml}

  <div id="tab-overview" class="tab-panel ${activeTab === 'overview' ? 'active' : ''}" role="tabpanel">
    ${projectXrayHtml}

    <section class="kpi-grid">
      <div class="card"><div class="kpi-label">Entries (Scored)</div><div class="kpi-value">${s.totalEntries} (${s.scoredEntries})</div></div>
      <div class="card"><div class="kpi-label">Mean Score</div><div class="kpi-value">${s.overallMeanScore !== null ? s.overallMeanScore.toFixed(1) : 'n/a'}</div></div>
      <div class="card"><div class="kpi-label">7-Day Delta</div><div class="kpi-value">${r.delta !== null ? `${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(1)}` : 'n/a'}</div></div>
      <div class="card"><div class="kpi-label">LESSONS.md (Correlational)</div><div class="kpi-value">${ba.eligible ? `${ba.delta >= 0 ? '+' : ''}${ba.delta.toFixed(1)}` : 'Insufficient'}</div></div>
      <div class="card"><div class="kpi-label">Errors Fixed / Added</div><div class="kpi-value">${s.totalErrorsFixed} / ${s.totalErrorsAdded}</div></div>
    </section>

    <section class="paste-zone" tabindex="0" id="paste-zone">
      <strong>Attach Screenshot via Clipboard Paste</strong>
      <div class="muted">Select a target entry and press Ctrl+V anywhere in this view. A preview confirmation modal opens before anything is saved.</div>
      <div class="paste-controls">
        <label for="attach-entry-select">Target Entry:</label>
        <select id="attach-entry-select">${entryOptionsHtml}</select>
        <span id="paste-status" class="muted"></span>
      </div>
    </section>

    <main class="charts-grid">
      ${chartCardsHtml}
    </main>

    <section class="card">
      <h2>Recent Telemetry Entries</h2>
      <table>
        <thead>
          <tr>
            <th>Entry ID</th><th>Timestamp</th><th>IDE</th><th>Rating / Score</th><th>Flags</th><th>Codes / Tags</th><th>Prompt &amp; Media</th>
          </tr>
        </thead>
        <tbody>
          ${renderEntryRowsHtml(analysis.entries, mediaUriMap)}
        </tbody>
      </table>
    </section>
  </div>

  <div id="tab-journey" class="tab-panel ${activeTab === 'journey' ? 'active' : ''}" role="tabpanel">
    ${projectJourneyHtml}
  </div>

  <div id="tab-graph" class="tab-panel ${activeTab === 'graph' ? 'active' : ''}" role="tabpanel">
    ${graphTabHtml}
  </div>

  <div id="tab-chat" class="tab-panel ${activeTab === 'chat' ? 'active' : ''}" role="tabpanel">
    ${searchAndChatTabHtml}
  </div>

  <div id="tab-mistakes" class="tab-panel ${activeTab === 'mistakes' ? 'active' : ''}" role="tabpanel">
    ${mistakeLabHtml}
  </div>

  <div id="tab-details" class="tab-panel ${activeTab === 'details' ? 'active' : ''}" role="tabpanel">
    <section class="card" id="plain-summary-card">
      <div class="card-head">
        <h2>Plain-English Summary</h2>
        <div class="actions">
          <span id="copy-summary-status" class="muted"></span>
          <button type="button" id="btn-copy-summary" class="primary">Copy Summary</button>
        </div>
      </div>
      <pre id="plain-summary-text" class="summary-pre">${cleanHtml(resolvedSummaryText)}</pre>
    </section>

    <section class="card" id="detailed-steps-card">
      <div class="card-head">
        <h2>Detailed Steps Taken (Issues Solved &amp; Upgrades)</h2>
      </div>
      ${detailedStepsHtml}
    </section>
  </div>

  <div id="tab-plugins" class="tab-panel ${activeTab === 'plugins' ? 'active' : ''}" role="tabpanel">
    ${pluginTabHtml}
  </div>

  <div id="tab-setup" class="tab-panel ${activeTab === 'setup' ? 'active' : ''}" role="tabpanel">
    ${setupStudioHtml}
  </div>

  <div class="modal-backdrop" id="preview-modal" role="dialog" aria-modal="true" aria-labelledby="preview-title">
    <div class="modal">
      <h2 id="preview-title">Confirm Pasted Screenshot Attachment</h2>
      <div id="preview-meta" class="muted"></div>
      <img id="preview-img" alt="Pasted clipboard preview" />
      <div class="modal-actions">
        <button type="button" id="btn-cancel-paste">Cancel</button>
        <button type="button" id="btn-confirm-paste" class="primary" ${isTrusted ? '' : 'disabled'}>Confirm &amp; Save PNG</button>
      </div>
    </div>
  </div>

  <script${scriptAttr} id="vibelog-chart-data" type="application/json">${embeddedChartDataJson}</script>
  <script${scriptAttr} id="vibelog-hub-data" type="application/json">${embeddedHubDataJson}</script>
  <script${scriptAttr}>${scriptBody}</script>
</body>
</html>`;
}

/**
 * Builds the strict nonce-CSP HTML document for the VS Code Webview Dashboard.
 * Pure string generation (no `vscode` dependency) for deterministic unit testing.
 */
function buildDashboardHtml(params) {
  return buildHtmlDocument({ ...params, standalone: false });
}

/**
 * Builds a strict SHA-256 CSP standalone HTML document (zero nonces, zero unsafe-inline).
 */
function buildStandaloneDashboardHtml(params) {
  return buildHtmlDocument({ ...params, standalone: true });
}

module.exports = {
  AUTOPILOT_STAGE_META,
  buildDashboardCsp,
  buildDashboardHtml,
  buildStandaloneCsp,
  buildStandaloneDashboardHtml,
  classifyEntryCategory,
  computeSha256CspSource,
  escapeHtml,
  renderDetailedStepsSectionHtml,
  renderEntryRowsHtml,
  renderKnowledgeGraphTabHtml,
  renderMistakeLabTabHtml,
  renderPluginIntelligenceTabHtml,
  renderProjectJourneyTabHtml,
  renderProjectXRayOverviewHtml,
  renderSavedReportsShelfHtml,
  renderSearchAndChatTabHtml,
  renderSetupStudioTabHtml,
  stripRawUrlSchemes,
};
