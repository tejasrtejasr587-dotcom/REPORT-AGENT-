'use strict';

const path = require('node:path');
const { readReportsIndex, resolveVisibleReportsDir } = require('../core/reportsHub');

/**
 * Activity Bar TreeDataProvider for VibeLog:
 *  1) Quick Actions (Dashboard, Online/Offline switch, PowerPoint, Report Bundle, Reports Folder, Notepad)
 *  2) Project Focus & Branches (Active Branch + Sync alerts, Focus Verdict, Pin Goal)
 *  3) Saved Reports (Click any `.pptx` / `.md` / `.html` report in Visible Reports Hub to open)
 */
function createSidebarProvider({
  vscodeApi = null,
  getConfig,
  getIsTrusted,
  getWorkspaceRoot,
  getHubContext = null,
  getVisibleReportsDir = null,
} = {}) {
  const vsc = vscodeApi || require('vscode');
  const CollapsibleState = vsc.TreeItemCollapsibleState || {
    None: 0,
    Collapsed: 1,
    Expanded: 2,
  };

  class SafeTreeItem {
    constructor(label, collapsibleState = CollapsibleState.None) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }
  const TreeItemCtor = typeof vsc.TreeItem === 'function' ? vsc.TreeItem : SafeTreeItem;

  const listeners = new Set();
  const emitter =
    typeof vsc.EventEmitter === 'function'
      ? new vsc.EventEmitter()
      : {
          event: (fn) => {
            listeners.add(fn);
            return { dispose: () => listeners.delete(fn) };
          },
          fire: (val) => {
            for (const fn of listeners) {
              try {
                fn(val);
              } catch {
                // ignore listener failure
              }
            }
          },
          dispose: () => listeners.clear(),
        };

  function makeActionItem({ label, description = '', command = null, icon = null, tooltip = '' }) {
    const item = new TreeItemCtor(label, CollapsibleState.None);
    if (description) item.description = description;
    if (tooltip) item.tooltip = tooltip;
    if (icon && typeof vsc.ThemeIcon === 'function') {
      item.iconPath = new vsc.ThemeIcon(icon);
    }
    if (command) {
      item.command = typeof command === 'string' ? { command, title: label } : command;
    }
    return item;
  }

  function makeSectionItem(sectionId, label, description = '') {
    const item = new TreeItemCtor(label, CollapsibleState.Expanded);
    item.sectionId = sectionId;
    if (description) item.description = description;
    item.contextValue = `vibelog-section-${sectionId}`;
    return item;
  }

  async function getSavedReportNodes(visibleDir) {
    try {
      const idx = await readReportsIndex(visibleDir);
      const list = Array.isArray(idx.reports) ? idx.reports : [];
      if (list.length === 0) {
        return [
          makeActionItem({
            label: 'No saved reports yet',
            description: 'Click Export PowerPoint (.pptx)',
            command: 'vibelog.exportPptx',
            icon: 'file-add',
          }),
        ];
      }
      return list.slice(0, 15).map((rep) => {
        const kb = Math.max(1, Math.round((Number(rep.bytes) || 0) / 1024));
        const icon =
          rep.type === 'pptx'
            ? 'file-media'
            : rep.type === 'html'
              ? 'globe'
              : 'markdown';
        return makeActionItem({
          label: rep.fileName || path.basename(rep.filePath || 'report'),
          description: `${String(rep.type || 'report').toUpperCase()} · ${kb} KB`,
          tooltip: rep.filePath,
          icon,
          command: {
            command: 'vibelog.openSavedReport',
            title: 'Open Saved Report',
            arguments: [rep.filePath],
          },
        });
      });
    } catch {
      return [
        makeActionItem({
          label: 'Reports Hub ready',
          description: 'Open Visible Folder',
          command: 'vibelog.openReportsFolder',
          icon: 'folder-opened',
        }),
      ];
    }
  }

  const provider = {
    onDidChangeTreeData: emitter.event,
    refresh() {
      emitter.fire(undefined);
    },
    getTreeItem(element) {
      return element;
    },
    async getChildren(element) {
      const config = typeof getConfig === 'function' ? getConfig() : {};
      const visibleDir =
        typeof getVisibleReportsDir === 'function'
          ? getVisibleReportsDir()
          : resolveVisibleReportsDir(config);

      if (!element) {
        const onlineOn = Boolean(config?.online?.enabled);
        const hub = typeof getHubContext === 'function' ? getHubContext() : null;
        const verdict = hub?.projectJourney?.focusAudit?.verdict || '';
        return [
          makeSectionItem('actions', 'Quick Actions', onlineOn ? 'Online' : 'Offline'),
          makeSectionItem('journey', 'Project Focus & Branches', verdict),
          makeSectionItem('reports', 'Saved Reports', path.basename(visibleDir)),
        ];
      }

      if (element.sectionId === 'actions') {
        const onlineOn = Boolean(config?.online?.enabled);
        const isTrusted = typeof getIsTrusted === 'function' ? getIsTrusted() === true : false;
        return [
          makeActionItem({
            label: 'Start / Open VibeLog Hub',
            description: 'Ctrl+Alt+V',
            command: 'vibelog.start',
            icon: 'rocket',
          }),
          makeActionItem({
            label: 'Open Analytics Dashboard',
            command: 'vibelog.openDashboard',
            icon: 'graph',
          }),
          makeActionItem({
            label: onlineOn ? 'Mode: Online Enhanced (Click to Switch)' : 'Mode: Offline Local (Click to Switch)',
            command: 'vibelog.toggleOnlineMode',
            icon: onlineOn ? 'cloud' : 'shield',
          }),
          makeActionItem({
            label: 'Export PowerPoint (.pptx)',
            description: isTrusted ? 'Visible Hub' : 'Requires Trust',
            command: 'vibelog.exportPptx',
            icon: 'file-media',
          }),
          makeActionItem({
            label: 'Export Full Report Bundle',
            description: isTrusted ? '17 files + Hub' : 'Requires Trust',
            command: 'vibelog.exportBundle',
            icon: 'export',
          }),
          makeActionItem({
            label: 'Open Visible Reports Folder',
            description: visibleDir,
            command: 'vibelog.openReportsFolder',
            icon: 'folder-opened',
          }),
          makeActionItem({
            label: 'Open Desktop Notepad',
            command: 'vibelog.openNotepadFile',
            icon: 'note',
          }),
        ];
      }

      if (element.sectionId === 'journey') {
        const wsRoot = typeof getWorkspaceRoot === 'function' ? getWorkspaceRoot() : null;
        const isTrusted = typeof getIsTrusted === 'function' ? getIsTrusted() === true : false;
        const hub = typeof getHubContext === 'function' ? getHubContext() : null;
        const journey = hub?.projectJourney;
        if (!wsRoot || !isTrusted) {
          return [
            makeActionItem({
              label: !wsRoot ? 'Open a project folder' : 'Workspace untrusted (read-only)',
              command: 'vibelog.openProjectJourney',
              icon: 'info',
            }),
          ];
        }
        if (!journey) {
          return [
            makeActionItem({
              label: 'Inspect Project Focus & Branches',
              description: 'Click to analyze repo',
              command: 'vibelog.openProjectJourney',
              icon: 'git-branch',
            }),
          ];
        }
        const br = journey.branches?.currentBranch || 'no-git';
        const warns = journey.branches?.syncWarnings?.length || 0;
        const verdict = journey.focusAudit?.verdict || 'ON TRACK';
        return [
          makeActionItem({
            label: `Branch: ${br}`,
            description: warns > 0 ? `${warns} sync alert(s)` : `${journey.branches?.items?.length || 0} branch(es)`,
            command: 'vibelog.openProjectJourney',
            icon: 'git-branch',
          }),
          makeActionItem({
            label: `Focus Verdict: ${verdict}`,
            description: journey.focusAudit?.topActions?.[0] || '',
            command: 'vibelog.openProjectJourney',
            icon: verdict === 'ON TRACK' ? 'check' : 'warning',
          }),
          makeActionItem({
            label: journey.goal?.source === 'goal_md' ? 'Goal Pinned (.vibelog/GOAL.md)' : 'Pin End-Product Goal',
            description: (journey.goal?.text || '').slice(0, 60),
            command: 'vibelog.openProjectJourney',
            icon: 'target',
          }),
        ];
      }

      if (element.sectionId === 'reports') {
        return getSavedReportNodes(visibleDir);
      }

      return [];
    },
    dispose() {
      if (typeof emitter.dispose === 'function') {
        emitter.dispose();
      }
    },
  };

  return provider;
}

module.exports = {
  createSidebarProvider,
};
