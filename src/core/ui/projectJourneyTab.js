'use strict';

/**
 * Modular pure HTML renderer for the Project Focus & Journey tab and
 * Visible Saved Reports Shelf (`src/core/ui/projectJourneyTab.js`).
 * Contains ZERO `vscode` imports and emits zero inline event handlers.
 */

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

function cleanDisplay(value) {
  return escapeHtml(stripRawUrlSchemes(value));
}

/**
 * Renders the top Saved Reports Shelf displaying saved `.pptx`, `.md`, `.html`,
 * and Notepad exports in the user's Visible Reports Hub folder.
 */
function renderSavedReportsShelfHtml({
  visibleDir = '',
  savedReportsIndex = null,
  isTrusted = false,
  standalone = false,
} = {}) {
  const reports = Array.isArray(savedReportsIndex?.reports) ? savedReportsIndex.reports : [];
  const canExport = isTrusted && !standalone;
  const canHostOpen = !standalone;
  const displayDir = visibleDir ? cleanDisplay(visibleDir) : '~/Desktop/VibeLog-Reports';

  const cardsHtml =
    reports.length > 0
      ? reports
          .slice(0, 6)
          .map((rep) => {
            const typeUpper = String(rep.type || 'report').toUpperCase();
            const badgeCls =
              rep.type === 'pptx'
                ? 'badge-role'
                : rep.type === 'html'
                  ? 'badge-online'
                  : 'badge-upgrade';
            const kb = Math.max(1, Math.round((Number(rep.bytes) || 0) / 1024));
            const dateStr = rep.createdAt ? String(rep.createdAt).slice(0, 16).replace('T', ' ') : '';
            const safePath = cleanDisplay(rep.filePath || '');
            return `<div class="report-shelf-item">
              <div class="report-shelf-meta">
                <span class="badge ${badgeCls}">${escapeHtml(typeUpper)}</span>
                <strong class="mono">${cleanDisplay(rep.fileName || 'Report')}</strong>
              </div>
              <div class="muted">${cleanDisplay(rep.projectName || 'Workspace')} · ${kb} KB${dateStr ? ` · ${escapeHtml(dateStr)}` : ''}</div>
              <div class="actions">
                <button type="button" class="btn-open-report" data-open-report="${safePath}" ${canHostOpen ? '' : 'disabled'}>Open File</button>
                <button type="button" class="btn-reveal-report" data-reveal-report="${safePath}" ${canHostOpen ? '' : 'disabled'}>Show in Explorer</button>
              </div>
            </div>`;
          })
          .join('\n')
      : '<div class="muted">No saved reports in your Visible Reports Folder yet. Click <strong>Export PowerPoint (.pptx)</strong> or <strong>Export Full Report</strong> to save human-readable copies here.</div>';

  return `
    <section class="card reports-shelf-card" id="saved-reports-shelf">
      <div class="card-head">
        <div>
          <div class="actions">
            <h2>Saved Reports Hub</h2>
            <span class="badge badge-other">${reports.length} Saved</span>
          </div>
          <div class="muted mono" id="reports-visible-dir-label">Folder: ${displayDir}</div>
        </div>
        <div class="actions">
          <button type="button" id="btn-shelf-export-pptx" class="primary" ${canExport ? '' : 'disabled'}>Export PowerPoint (.pptx)</button>
          <button type="button" id="btn-shelf-export-bundle" ${canExport ? '' : 'disabled'}>Export Full Report</button>
          <button type="button" id="btn-open-reports-folder" ${canHostOpen ? '' : 'disabled'}>Open Reports Folder</button>
          <button type="button" id="btn-choose-reports-folder" ${canHostOpen ? '' : 'disabled'}>Change Reports Folder</button>
        </div>
      </div>
      <div id="reports-shelf-status" class="muted"></div>
      <div class="reports-shelf-grid">${cardsHtml}</div>
    </section>
  `;
}

/**
 * Renders the Project Focus & Journey tab covering:
 *  - Final End-Product Goal Banner + inline editor
 *  - How It Started -> How It Is Going timeline
 *  - Git Branches & Sync Health table
 *  - Unnecessary Things & Diversion Audit
 *  - How All It Can Be Used guide
 */
function renderProjectJourneyTabHtml({
  projectJourney = null,
  isTrusted = false,
  standalone = false,
} = {}) {
  const journey = projectJourney || {
    generatedAt: null,
    goal: {
      text: 'No explicit End-Product Goal pinned yet. Pin a short goal in .vibelog/GOAL.md to keep sessions focused on shipping.',
      source: 'none',
      goalFilePath: '.vibelog/GOAL.md',
    },
    branches: { available: false, currentBranch: null, items: [], syncWarnings: [] },
    originToNow: {
      started: { genesisDate: null, genesisMessage: null, initialCoreFiles: [], purpose: '' },
      goingNow: {
        version: null,
        activeBranch: null,
        totalCommits: 0,
        totalSessions: 0,
        overallMeanScore: null,
        recent7DayDelta: null,
        topActiveAreas: [],
        blockers: [],
      },
    },
    focusAudit: {
      verdict: 'ON TRACK',
      summary: 'Run VibeLog: Start in a workspace to inspect branches, clutter, and alignment.',
      artifactClutter: [],
      orphanSourceFiles: [],
      staleBranches: [],
      scopeDiversionSignals: [],
      topActions: [],
    },
    howToUse: {
      commands: [],
      scripts: [],
      cliAndMcpEntrypoints: [],
      webOutputs: [],
      quickStartSteps: [],
    },
  };

  const canModify = isTrusted && !standalone;
  const goal = journey.goal || { text: '', source: 'none' };
  const goalSourceLabel =
    goal.source === 'goal_md'
      ? 'Pinned (.vibelog/GOAL.md)'
      : goal.source === 'readme'
        ? 'Derived from README'
        : goal.source === 'package_description'
          ? 'Derived from package.json'
          : 'Not Pinned Yet';

  const started = journey.originToNow?.started || {};
  const goingNow = journey.originToNow?.goingNow || {};
  const branches = journey.branches || { available: false, items: [], syncWarnings: [] };
  const focus = journey.focusAudit || { verdict: 'ON TRACK', summary: '', topActions: [] };
  const how = journey.howToUse || { quickStartSteps: [], commands: [], scripts: [], cliAndMcpEntrypoints: [], webOutputs: [] };

  const verdictCls =
    focus.verdict === 'DIVERSION DETECTED'
      ? 'badge-issue'
      : focus.verdict === 'MILD DRIFT'
        ? 'badge-upgrade'
        : 'badge-active';

  const coreFileChips = (started.initialCoreFiles || [])
    .map(
      (f) =>
        `<button type="button" class="chip-btn mono" data-focus-node="file:${escapeHtml(f)}">${cleanDisplay(f)}</button>`
    )
    .join(' ');

  const blockersHtml =
    Array.isArray(goingNow.blockers) && goingNow.blockers.length > 0
      ? goingNow.blockers.map((b) => `<li>${cleanDisplay(b)}</li>`).join('')
      : '<li class="muted">No active blockers or unpushed alerts flagged.</li>';

  const syncWarningsHtml =
    Array.isArray(branches.syncWarnings) && branches.syncWarnings.length > 0
      ? branches.syncWarnings
          .map((w) => `<div class="banner warn">${cleanDisplay(w)}</div>`)
          .join('\n')
      : '';

  const branchRowsHtml =
    branches.available && Array.isArray(branches.items) && branches.items.length > 0
      ? `<table>
          <thead>
            <tr>
              <th>Branch</th><th>State</th><th>Sync</th><th>Sessions (Mean)</th><th>Last Commit</th>
            </tr>
          </thead>
          <tbody>
            ${branches.items
              .map((br) => {
                const stateBadges = [
                  br.isCurrent ? '<span class="badge badge-active">Active</span>' : '<span class="badge badge-other">Branch</span>',
                  br.isStale ? `<span class="badge badge-issue">Stale (${br.staleDays}d)</span>` : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                const syncText = br.upstream
                  ? `+${br.ahead} ahead / -${br.behind} behind (${cleanDisplay(br.upstream)})`
                  : br.ahead > 0
                    ? `+${br.ahead} unpushed (no upstream)`
                    : 'Local branch';
                return `<tr>
                  <td><strong class="mono">${cleanDisplay(br.name)}</strong></td>
                  <td>${stateBadges}</td>
                  <td>${br.ahead > 0 ? `<span class="badge badge-upgrade">${cleanDisplay(syncText)}</span>` : cleanDisplay(syncText)}</td>
                  <td>${br.sessionsCount || 0} (${br.meanScore !== null && br.meanScore !== undefined ? br.meanScore : 'n/a'})</td>
                  <td>${cleanDisplay(br.lastCommitSubject || br.lastCommitDate || 'n/a')}</td>
                </tr>`;
              })
              .join('\n')}
          </tbody>
        </table>`
      : '<div class="muted">No Git branches detected (works cleanly on non-git folders or unborn repositories).</div>';

  const clutterHtml =
    Array.isArray(focus.artifactClutter) && focus.artifactClutter.length > 0
      ? focus.artifactClutter
          .map(
            (a) =>
              `<li><strong class="mono">${cleanDisplay(a.path)}</strong> <span class="muted">(${Math.max(1, Math.round((a.bytes || 0) / 1024))} KB) — ${cleanDisplay(a.reason)}</span></li>`
          )
          .join('')
      : '<li class="muted">Zero stray root `.vsix`, `.zip`, or backup artifacts found.</li>';

  const orphanHtml =
    Array.isArray(focus.orphanSourceFiles) && focus.orphanSourceFiles.length > 0
      ? focus.orphanSourceFiles
          .map(
            (o) =>
              `<li><button type="button" class="link-pill mono" data-focus-node="file:${escapeHtml(o.path)}">${cleanDisplay(o.path)}</button> <span class="muted">— ${cleanDisplay(o.reason)}</span></li>`
          )
          .join('')
      : '<li class="muted">All scanned source files are referenced by modules, tests, or scripts.</li>';

  const diversionHtml =
    (Array.isArray(focus.staleBranches) && focus.staleBranches.length > 0) ||
    (Array.isArray(focus.scopeDiversionSignals) && focus.scopeDiversionSignals.length > 0)
      ? [
          ...(focus.staleBranches || []).map(
            (b) => `<li>Stale branch <code class="mono">${cleanDisplay(b.name)}</code> (${b.staleDays} days old)</li>`
          ),
          ...(focus.scopeDiversionSignals || []).map(
            (s) => `<li><strong>${cleanDisplay(s.kind)}:</strong> ${cleanDisplay(s.summary)}</li>`
          ),
        ].join('')
      : '<li class="muted">No stale branches or rework/goal-drift diversions detected.</li>';

  const actionsHtml = (focus.topActions || [])
    .map((act) => `<li>${cleanDisplay(act)}</li>`)
    .join('');

  const quickStepsHtml = (how.quickStartSteps || [])
    .map((st) => `<li>${cleanDisplay(st)}</li>`)
    .join('');
  const commandsChipsHtml = (how.commands || [])
    .slice(0, 12)
    .map((c) => `<span class="chip mono" title="${cleanDisplay(c.command)}">${cleanDisplay(c.title)} (${cleanDisplay(c.command)})</span>`)
    .join(' ');
  const scriptsChipsHtml = (how.scripts || [])
    .slice(0, 8)
    .map((s) => `<span class="chip mono">npm run ${cleanDisplay(s.name)}</span>`)
    .join(' ');
  const entryChipsHtml = (how.cliAndMcpEntrypoints || [])
    .map((ep) => `<button type="button" class="chip-btn mono" data-focus-node="file:${escapeHtml(ep)}">${cleanDisplay(ep)}</button>`)
    .join(' ');
  const outputsHtml = (how.webOutputs || [])
    .map((o) => `<li>${cleanDisplay(o)}</li>`)
    .join('');

  return `
    <div class="studio-layout">
      <section class="card xray-hero" id="journey-goal-card">
        <div class="card-head">
          <div>
            <div class="actions">
              <h2>Final End-Product Goal</h2>
              <span class="badge badge-role">${escapeHtml(goalSourceLabel)}</span>
            </div>
            <p class="plugin-copy" id="journey-goal-text">${cleanDisplay(goal.text || '')}</p>
          </div>
          <div class="actions">
            <button type="button" id="btn-toggle-goal-editor" ${canModify ? '' : 'disabled'}>Edit / Pin End-Product Goal</button>
            <button type="button" id="btn-refresh-journey" ${standalone ? 'disabled' : ''}>Refresh Journey</button>
          </div>
        </div>
        <div id="goal-editor-box" class="hidden">
          <label for="project-goal-textarea"><strong>Pin 1-paragraph Final End-Product Goal (saved cleanly to .vibelog/GOAL.md after redaction)</strong></label>
          <textarea id="project-goal-textarea" class="studio-input import-textarea" rows="3" placeholder="Describe the single final end product this project should ship...">${goal.source === 'goal_md' ? cleanDisplay(goal.text || '') : ''}</textarea>
          <div class="actions">
            <button type="button" id="btn-save-project-goal" class="primary" ${canModify ? '' : 'disabled'}>Save End-Product Goal</button>
            <span id="goal-save-status" class="muted"></span>
          </div>
        </div>
      </section>

      <section class="studio-two-col" id="journey-origin-now">
        <section class="card">
          <div class="card-head">
            <h2>How It Started</h2>
            <span class="badge badge-other">${cleanDisplay(started.genesisDate ? String(started.genesisDate).slice(0, 10) : 'Initial')}</span>
          </div>
          <ul class="xray-list">
            <li><strong>Genesis Milestone:</strong> ${cleanDisplay(started.genesisMessage || 'Initialized repository')}</li>
            <li><strong>Original Direction:</strong> ${cleanDisplay(started.purpose || '')}</li>
          </ul>
          <div class="detail-heading xray-subhead">Initial Core Files</div>
          <div class="chip-row">${coreFileChips || '<span class="muted">No root entry files indexed yet.</span>'}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>How It Is Going Now</h2>
            <span class="badge badge-role">${goingNow.version ? `v${cleanDisplay(goingNow.version)}` : 'Active'}</span>
          </div>
          <div class="muted">Branch: <strong class="mono">${cleanDisplay(goingNow.activeBranch || 'none')}</strong> · ${goingNow.totalCommits || 0} commits · ${goingNow.totalSessions || 0} VibeLog session(s) · Mean Score ${typeof goingNow.overallMeanScore === 'number' && Number.isFinite(goingNow.overallMeanScore) ? goingNow.overallMeanScore.toFixed(1) : 'n/a'}</div>
          <div class="detail-heading xray-subhead">Top Active Areas</div>
          <div class="chip-row">${(goingNow.topActiveAreas || []).map((a) => `<span class="chip mono">${cleanDisplay(a)}</span>`).join(' ') || '<span class="muted">No hotspots recorded yet.</span>'}</div>
          <div class="detail-heading xray-subhead">Current Blockers &amp; Risks</div>
          <ul class="xray-list">${blockersHtml}</ul>
        </section>
      </section>

      <section class="card" id="journey-branches-card">
        <div class="card-head">
          <h2>Git Branches &amp; Sync Health</h2>
          <span class="badge badge-other">${branches.items?.length || 0} Branch(es)</span>
        </div>
        ${syncWarningsHtml}
        ${branchRowsHtml}
      </section>

      <section class="card" id="journey-focus-card">
        <div class="card-head">
          <div>
            <div class="actions">
              <h2>Unnecessary Things &amp; Diversion Detector</h2>
              <span class="badge ${verdictCls}">${escapeHtml(focus.verdict || 'ON TRACK')}</span>
            </div>
            <div class="muted">${cleanDisplay(focus.summary || '')}</div>
          </div>
        </div>
        <div class="detail-heading">Top Focus &amp; Cleanup Actions</div>
        <ul class="xray-list">${actionsHtml}</ul>
        <div class="xray-grid">
          <div class="xray-block">
            <div class="detail-heading">Stray Artifacts &amp; Backups</div>
            <ul class="xray-list">${clutterHtml}</ul>
          </div>
          <div class="xray-block">
            <div class="detail-heading">Unreferenced Source Candidates</div>
            <ul class="xray-list">${orphanHtml}</ul>
          </div>
          <div class="xray-block">
            <div class="detail-heading">Stale Branches &amp; Drift Signals</div>
            <ul class="xray-list">${diversionHtml}</ul>
          </div>
        </div>
      </section>

      <section class="card" id="journey-how-to-use-card">
        <div class="card-head">
          <h2>How All It Can Be Used</h2>
          <span class="badge badge-other">${how.commands?.length || 0} Command(s) · ${how.scripts?.length || 0} Script(s)</span>
        </div>
        <div class="xray-grid">
          <div class="xray-block">
            <div class="detail-heading">Quick Start &amp; Workflows</div>
            <ul class="xray-list">${quickStepsHtml || '<li class="muted">Inspect package entrypoints to get started.</li>'}</ul>
            <div class="detail-heading xray-subhead">Generated End-Product Outputs</div>
            <ul class="xray-list">${outputsHtml}</ul>
          </div>
          <div class="xray-block">
            <div class="detail-heading">Available Commands &amp; Scripts</div>
            <div class="chip-row">${commandsChipsHtml || scriptsChipsHtml || '<span class="muted">No contributed commands or scripts detected.</span>'}</div>
            ${commandsChipsHtml && scriptsChipsHtml ? `<div class="detail-heading xray-subhead">NPM / Build Scripts</div><div class="chip-row">${scriptsChipsHtml}</div>` : ''}
            <div class="detail-heading xray-subhead">CLI / MCP Entrypoints</div>
            <div class="chip-row">${entryChipsHtml || '<span class="muted">None detected.</span>'}</div>
          </div>
        </div>
      </section>
    </div>
  `;
}

module.exports = {
  renderProjectJourneyTabHtml,
  renderSavedReportsShelfHtml,
};
