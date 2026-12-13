'use strict';

/**
 * Modular pure HTML renderer for the Mistake Lab, Multi-Chat Organizer,
 * Behavior Learner, and 1-Click Report/PPTX Export tab (`src/core/ui/mistakeLabTab.js`).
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

function renderMistakeLabTabHtml({
  organizedChats = null,
  gapReport = null,
  behaviorProfile = null,
  isTrusted = false,
  standalone = false,
} = {}) {
  const org = organizedChats || {
    totalSessions: 0,
    totalThreads: 0,
    resolvedCount: 0,
    partialCount: 0,
    stuckCount: 0,
    threads: [],
  };
  const gapsObj = gapReport || {
    totalGaps: 0,
    criticalCount: 0,
    topCulpritFiles: [],
    gaps: [],
  };
  const beh = behaviorProfile || {
    sampleCount: 0,
    sufficientData: false,
    promptSweetSpot: { optimalMinChars: 120, optimalMaxChars: 400, avgScoreInSweetSpot: null },
    peakProductivity: { bestIde: null, bestHourLocal: null, meanScore: null },
    frictionHabits: [],
    recommendations: [],
  };

  const canModifyWorkspace = isTrusted && !standalone;

  const threadsHtml =
    Array.isArray(org.threads) && org.threads.length > 0
      ? org.threads
          .slice(0, 20)
          .map((t) => {
            const badgeCls =
              t.status === 'resolved'
                ? 'badge-active'
                : t.status === 'stuck'
                  ? 'badge-issue'
                  : 'badge-upgrade';
            const fileChips = (t.filesTouched || [])
              .slice(0, 4)
              .map(
                (f) =>
                  `<button type="button" class="chip-btn mono" data-focus-node="file:${escapeHtml(f)}">${cleanDisplay(f)}</button>`
              )
              .join(' ');
            const bullets = (t.summaryBullets || [])
              .slice(0, 4)
              .map((b) => `<li>${cleanDisplay(b)}</li>`)
              .join('');

            return `<article class="thread-card" data-thread-status="${escapeHtml(t.status)}">
              <div class="card-head">
                <div>
                  <strong>${cleanDisplay(t.title)}</strong>
                  <div class="muted mono">${cleanDisplay(t.threadId)} · ${t.entryCount} session(s) · avg score ${t.meanScore ?? 'n/a'} · err (+/-) +${t.totalErrorsAdded}/-${t.totalErrorsFixed}</div>
                </div>
                <span class="badge ${badgeCls}">${escapeHtml(String(t.status || 'partial').toUpperCase())}</span>
              </div>
              ${fileChips ? `<div class="chip-row">${fileChips}</div>` : ''}
              ${bullets ? `<ul class="xray-list">${bullets}</ul>` : ''}
            </article>`;
          })
          .join('\n')
      : '<p class="muted">No chat threads organized yet. Record sessions or paste/import multi-chat transcripts above.</p>';

  const culpritHtml =
    Array.isArray(gapsObj.topCulpritFiles) && gapsObj.topCulpritFiles.length > 0
      ? gapsObj.topCulpritFiles
          .slice(0, 6)
          .map(
            (c) =>
              `<button type="button" class="chip-btn mono" data-focus-node="file:${escapeHtml(c.path)}">${cleanDisplay(c.path)} (${c.gapCount} gap, -${c.totalPointsLost} pts)</button>`
          )
          .join(' ')
      : '<span class="muted">No recurring culprit files isolated yet.</span>';

  const gapsHtml =
    Array.isArray(gapsObj.gaps) && gapsObj.gaps.length > 0
      ? gapsObj.gaps
          .slice(0, 15)
          .map((g, idx) => {
            const sevCls =
              g.severity === 'high'
                ? 'badge-issue'
                : g.severity === 'medium'
                  ? 'badge-upgrade'
                  : 'badge-other';
            const expectedTag =
              g.expectedSource === 'user' ? 'User-Edited Expected' : 'Inferred Goal';
            const editControls =
              g.entryId && canModifyWorkspace
                ? `<div class="expected-edit-box hidden" data-expected-editor="${escapeHtml(g.entryId)}">
                     <input type="text" class="studio-input" data-expected-input="${escapeHtml(g.entryId)}" value="${cleanDisplay(g.expected)}" aria-label="Edit expected outcome" />
                     <button type="button" class="primary" data-save-expected="${escapeHtml(g.entryId)}">Save Expected</button>
                   </div>
                   <button type="button" class="chip-btn" data-edit-expected="${escapeHtml(g.entryId)}">Edit Expected</button>`
                : '';

            return `<article class="card mistake-card" data-gap-id="${escapeHtml(g.gapId)}" data-gap-index="${idx}">
              <div class="card-head">
                <div class="actions">
                  <strong>${cleanDisplay(g.rootCauseCategory)}</strong>
                  ${g.file ? `<span class="chip mono">${cleanDisplay(g.file)}</span>` : ''}
                  ${g.isGodNode ? '<span class="badge badge-role">God Node</span>' : ''}
                </div>
                <span class="badge ${sevCls}">${escapeHtml(String(g.severity || 'medium').toUpperCase())} · -${escapeHtml(String(g.pointsLost || 0))} pts</span>
              </div>

              <div class="gap-columns">
                <div class="gap-col">
                  <div class="detail-heading">1. Given (Context &amp; Prompt)</div>
                  <div class="gap-body">${cleanDisplay(g.given)}</div>
                </div>
                <div class="gap-col">
                  <div class="detail-heading">2. Expected (${escapeHtml(expectedTag)})</div>
                  <div class="gap-body" data-expected-display="${escapeHtml(g.entryId || g.gapId)}">${cleanDisplay(g.expected)}</div>
                  ${editControls}
                </div>
                <div class="gap-col">
                  <div class="detail-heading">3. Got (Observed Outcome)</div>
                  <div class="gap-body">${cleanDisplay(g.got)}</div>
                </div>
              </div>

              <div class="gap-pinpoint">
                <div><strong>Pinpointed Root Cause:</strong> ${cleanDisplay(g.rootCause)}</div>
                <div><strong>Fix Recipe:</strong> ${cleanDisplay(g.fixRecipe)}</div>
              </div>

              <div class="actions xray-subhead">
                <button type="button" class="primary copy-corrected-prompt-btn" data-corrected-prompt="${cleanDisplay(g.correctedPrompt || '')}">Copy Corrected Prompt</button>
                ${g.nodeId ? `<button type="button" class="chip-btn" data-focus-node="${escapeHtml(g.nodeId)}">Show in Graph</button>` : ''}
                ${g.file ? `<button type="button" class="chip-btn" data-open-file="${escapeHtml(g.file)}">Open File</button>` : ''}
              </div>
            </article>`;
          })
          .join('\n')
      : '<section class="card"><p class="muted">Zero failed sessions, context drops, or live diagnostics found. Great work!</p></section>';

  const recsHtml = (beh.recommendations || [])
    .map((r) => `<li>${cleanDisplay(r)}</li>`)
    .join('');
  const habitsHtml =
    Array.isArray(beh.frictionHabits) && beh.frictionHabits.length > 0
      ? beh.frictionHabits
          .map(
            (h) =>
              `<div class="habit-row">
                 <strong>${cleanDisplay(h.label)}</strong>
                 <span class="chip">${h.frequency}x · ${h.avgScoreImpact} pts impact</span>
               </div>`
          )
          .join('')
      : '<div class="muted">No friction anti-patterns flagged across current sessions.</div>';

  const peakText =
    beh.peakProductivity?.bestHourLocal !== null && beh.peakProductivity?.bestHourLocal !== undefined
      ? `${String(beh.peakProductivity.bestHourLocal).padStart(2, '0')}:00 local${beh.peakProductivity.bestIde ? ` (${beh.peakProductivity.bestIde})` : ''} · avg ${beh.peakProductivity.meanScore}`
      : 'Collect 3+ scored sessions to identify peak hour & IDE';

  return `
    <section class="card" id="mistake-export-bar">
      <div class="card-head">
        <div>
          <h2>Mistake Lab, Multi-Chat Organizer &amp; Report Exports</h2>
          <div class="muted">Organizes scattered chats into threads, pinpoints Given vs. Expected vs. Got root causes, learns your prompting habits offline, and exports 1-click reports &amp; native .pptx decks.</div>
        </div>
        <div class="actions">
          <button type="button" id="btn-copy-report-md" class="primary" data-copy-report="markdown">Copy Full Report (MD)</button>
          <button type="button" id="btn-copy-report-ppt" data-copy-report="pptOutline">Copy PPT Outline (8 Slides)</button>
          <button type="button" id="btn-copy-report-plain" data-copy-report="plainText">Copy Plain / Slack</button>
          <button type="button" id="btn-export-pptx" ${canModifyWorkspace ? '' : 'disabled'}>Export PowerPoint (.pptx)</button>
        </div>
      </div>
      <div id="mistake-export-status" class="muted"></div>
    </section>

    <section class="card" id="import-chat-drawer">
      <div class="card-head">
        <div>
          <h3>Paste / Import Multi-Chat Transcripts (SpecStory, Markdown, JSON/JSONL)</h3>
          <div class="muted">Scrubbed fail-closed by VibeLog Redactor and deduplicated via SHA-256 content hash before saving locally.</div>
        </div>
        <div class="actions">
          <button type="button" id="btn-toggle-import-drawer">Toggle Import Drawer</button>
          <button type="button" id="btn-import-chat-file" ${canModifyWorkspace ? '' : 'disabled'}>Pick Transcript File...</button>
        </div>
      </div>
      <div id="import-chat-body" class="hidden xray-subhead">
        <div class="studio-row">
          <label class="studio-field">
            <span>Chat Thread Title (Optional)</span>
            <input type="text" id="import-chat-title" class="studio-input" placeholder="e.g. Auth Middleware Debug Session" />
          </label>
          <label class="studio-field">
            <span>Transcript Format</span>
            <select id="import-chat-format">
              <option value="auto">Auto-Detect (SpecStory / User:Assistant / JSON / JSONL)</option>
              <option value="specstory">SpecStory / Markdown Headings</option>
              <option value="turns">Plain User: / Assistant: Turns</option>
              <option value="json">JSON Export</option>
              <option value="jsonl">JSONL Turns</option>
            </select>
          </label>
        </div>
        <div class="studio-field xray-subhead">
          <label for="import-chat-text"><span>Paste Transcript (1 MB max)</span></label>
          <textarea id="import-chat-text" class="studio-input mono import-textarea" rows="5" placeholder="User: Fix auth.js CSP header\nAssistant: Updated CSP cleanly..."></textarea>
        </div>
        <div class="actions xray-subhead">
          <button type="button" id="btn-import-chat-submit" class="primary" ${canModifyWorkspace ? '' : 'disabled'}>Import &amp; Deduplicate Transcript</button>
          <span id="import-chat-status" class="muted"></span>
        </div>
      </div>
    </section>

    <section class="kpi-grid">
      <div class="card"><div class="kpi-label">Organized Threads</div><div class="kpi-value">${org.totalThreads}</div></div>
      <div class="card"><div class="kpi-label">Resolved / Stuck</div><div class="kpi-value">${org.resolvedCount} / ${org.stuckCount}</div></div>
      <div class="card"><div class="kpi-label">Pinpointed Mistakes</div><div class="kpi-value">${gapsObj.totalGaps} (${gapsObj.criticalCount} high)</div></div>
      <div class="card"><div class="kpi-label">Prompt Sweet Spot</div><div class="kpi-value">${beh.promptSweetSpot?.optimalMinChars ?? 120}–${beh.promptSweetSpot?.optimalMaxChars ?? 400} ch</div></div>
    </section>

    <section class="card" id="organized-threads-section">
      <div class="card-head">
        <h3>Organized Multi-Chat Threads (${org.totalSessions} turn(s) across ${org.totalThreads} thread(s))</h3>
        <div class="filter-bar">
          <button type="button" class="filter-btn thread-filter-btn active" data-thread-status="all">All</button>
          <button type="button" class="filter-btn thread-filter-btn" data-thread-status="resolved">Resolved</button>
          <button type="button" class="filter-btn thread-filter-btn" data-thread-status="partial">Partial</button>
          <button type="button" class="filter-btn thread-filter-btn" data-thread-status="stuck">Stuck</button>
        </div>
      </div>
      <div id="organized-threads-list" class="steps-cards">${threadsHtml}</div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>Given / Expected / Got Mistake Pinpointer</h3>
        <div class="chip-row"><strong>Top Culprits:</strong> ${culpritHtml}</div>
      </div>
    </section>
    <div id="mistake-cards-list">${gapsHtml}</div>

    <section class="card" id="behavior-learner-card">
      <div class="card-head">
        <div>
          <h3>AI User Behavior Learner &amp; Prompt Fingerprint</h3>
          <div class="muted">Peak Window: ${cleanDisplay(peakText)} · Analyzed ${beh.sampleCount || 0} session(s) locally</div>
        </div>
        <button type="button" id="btn-sync-behavior-agents" class="primary" ${canModifyWorkspace ? '' : 'disabled'}>Sync Behavior to AGENTS.md (Diff Preview)</button>
      </div>
      <div class="xray-grid">
        <div>
          <div class="detail-heading">Personalized Recommendations</div>
          <ul class="xray-list">${recsHtml}</ul>
        </div>
        <div>
          <div class="detail-heading">Detected Friction Habits</div>
          <div class="studio-stack">${habitsHtml}</div>
        </div>
      </div>
      <div id="behavior-sync-status" class="muted xray-subhead"></div>
    </section>
  `;
}

module.exports = {
  renderMistakeLabTabHtml,
};
