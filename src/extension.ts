import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import { BrainScanner } from './brainScanner.js';
import {
  buildStatusBarViewModel,
  formatConversationUsageBrief,
  formatRelativeTime,
  formatTrackingModeLabel,
} from './formatting.js';
import { DEFAULT_CONTEXT_WINDOW } from './models.js';
import type { MeterConfig, SelectionResult, StatusBarViewModel } from './types.js';
import { BrainWatcher } from './watcher.js';
import {
  resolveWorkspaceStateDbPath,
  WorkspaceStateReader,
  type WorkspaceActiveSessionState,
} from './workspaceState.js';

const CONFIG_SECTION = 'antigravityContextMeter';
const STATUS_BAR_ID = 'antigravityContextMeter.status';
const MAX_QUICK_PICK_CONVERSATIONS = 15;
const STATE_RETRY_DELAY_MS = 300;
const MAX_STATE_RETRIES = 3;

interface MenuQuickPickItem extends vscode.QuickPickItem {
  action?:
    | { kind: 'auto' }
    | { kind: 'pin'; conversationId: string }
    | { kind: 'refresh' }
    | { kind: 'openTranscript' }
    | { kind: 'copySummary' };
}

function readConfig(): MeterConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const brainDir = cfg.get<string>('brainDir', '~/.gemini/antigravity/brain');
  const defaultContextWindow = cfg.get<number>('defaultContextWindow', DEFAULT_CONTEXT_WINDOW);
  const modelContextWindows = cfg.get<Record<string, number>>('modelContextWindows', {});
  const rawWarning = cfg.get<number>('warningThreshold', 60);
  const rawDanger = cfg.get<number>('dangerThreshold', 80);
  const dangerThreshold = Math.min(100, Math.max(1, rawDanger));
  const warningThreshold = Math.min(dangerThreshold, Math.max(1, rawWarning));
  const fallbackToLatest = cfg.get<boolean>('fallbackToLatest', true);
  const showIcon = cfg.get<boolean>('showIcon', false);

  return {
    brainDir,
    defaultContextWindow,
    modelContextWindows,
    warningThreshold,
    dangerThreshold,
    fallbackToLatest,
    showIcon,
  };
}

function getWorkspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
}

function applyViewModel(item: vscode.StatusBarItem, viewModel: StatusBarViewModel): void {
  item.text = viewModel.text;

  const tooltip = new vscode.MarkdownString(viewModel.tooltipMarkdown);
  tooltip.isTrusted = false;
  item.tooltip = tooltip;

  if (viewModel.severity === 'danger') {
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    item.color = new vscode.ThemeColor('statusBarItem.errorForeground');
  } else if (viewModel.severity === 'warning') {
    item.backgroundColor = undefined;
    item.color = new vscode.ThemeColor('editorWarning.foreground');
  } else {
    item.backgroundColor = undefined;
    item.color = undefined;
  }

  item.show();
}

export function activate(context: vscode.ExtensionContext): void {
  let config = readConfig();
  let pinnedConversationId: string | null = null;
  let lastSelection: SelectionResult = {
    mode: 'none',
    active: null,
    recentTopLevel: [],
    matchedIds: new Set<string>(),
  };
  let lastViewModel: StatusBarViewModel = buildStatusBarViewModel(lastSelection, config);

  let disposed = false;
  let refreshInFlight = false;
  let refreshQueued = false;
  let lastGoodWorkspaceSession: WorkspaceActiveSessionState = { kind: 'unavailable' };
  let stateRetryTimer: NodeJS.Timeout | null = null;
  let stateRetryCount = 0;

  const scanner = new BrainScanner(config.brainDir);
  const stateReader = new WorkspaceStateReader(
    resolveWorkspaceStateDbPath(context.storageUri?.fsPath),
  );

  const statusBarItem = vscode.window.createStatusBarItem(
    STATUS_BAR_ID,
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBarItem.name = 'Antigravity Context Meter';
  statusBarItem.command = `${CONFIG_SECTION}.openMenu`;
  applyViewModel(statusBarItem, lastViewModel);

  const watcher = new BrainWatcher(scanner.getBrainDir(), () => {
    void refresh();
  });
  watcher.watchWorkspaceState(stateReader.getDbPath());

  function clearStateRetry(): void {
    if (stateRetryTimer) {
      clearTimeout(stateRetryTimer);
      stateRetryTimer = null;
    }
  }

  function scheduleStateRetry(): void {
    if (disposed || stateRetryTimer || stateRetryCount >= MAX_STATE_RETRIES) {
      return;
    }
    stateRetryCount += 1;
    stateRetryTimer = setTimeout(() => {
      stateRetryTimer = null;
      if (!disposed) {
        void refresh();
      }
    }, STATE_RETRY_DELAY_MS);
  }

  async function refresh(forceFullRescan = false): Promise<void> {
    if (disposed) {
      return;
    }
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }

    refreshInFlight = true;
    try {
      if (forceFullRescan) {
        scanner.clearCache();
        stateReader.clearCache();
      }

      const sessionState = await stateReader.read();
      if (sessionState.kind === 'error') {
        scheduleStateRetry();
      } else {
        clearStateRetry();
        stateRetryCount = 0;
        lastGoodWorkspaceSession = sessionState;
      }

      const selection = await scanner.scan(getWorkspaceFolders(), {
        pinnedConversationId,
        activeWorkspaceSession: lastGoodWorkspaceSession,
        fallbackToLatest: config.fallbackToLatest,
      });

      if (disposed) {
        return;
      }

      if (pinnedConversationId && selection.mode !== 'pinned') {
        pinnedConversationId = null;
      }

      lastSelection = selection;
      lastViewModel = buildStatusBarViewModel(selection, config);
      applyViewModel(statusBarItem, lastViewModel);
      watcher.watchActiveTranscript(selection.active?.transcriptPath ?? null);
    } finally {
      refreshInFlight = false;
      if (refreshQueued && !disposed) {
        refreshQueued = false;
        void refresh();
      }
    }
  }

  async function openActiveTranscript(): Promise<void> {
    const transcriptPath = lastSelection.active?.transcriptPath;
    if (!transcriptPath) {
      void vscode.window.showInformationMessage('No active Antigravity transcript to open.');
      return;
    }
    try {
      await fs.access(transcriptPath);
    } catch {
      void vscode.window.showInformationMessage(
        'Transcript file has not been written yet for this conversation.',
      );
      return;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(transcriptPath));
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  async function copyContextSummary(): Promise<void> {
    if (!lastViewModel.copySummary) {
      void vscode.window.showInformationMessage('No active Antigravity context usage to copy.');
      return;
    }
    await vscode.env.clipboard.writeText(lastViewModel.copySummary);
    void vscode.window.setStatusBarMessage('Copied Antigravity context summary', 2_500);
  }

  async function openMenu(): Promise<void> {
    await refresh();

    const items: MenuQuickPickItem[] = [
      {
        label: `${pinnedConversationId === null ? '$(check) ' : '$(sync) '}Auto-detect (Current Window)`,
        description:
          pinnedConversationId === null
            ? formatTrackingModeLabel(lastSelection.mode)
            : 'Return to automatic tracking',
        action: { kind: 'auto' },
      },
    ];

    const recent = lastSelection.recentTopLevel.slice(0, MAX_QUICK_PICK_CONVERSATIONS);
    if (recent.length > 0) {
      items.push({
        label: 'Recent Conversations',
        kind: vscode.QuickPickItemKind.Separator,
      });

      const nowMs = Date.now();
      for (const convo of recent) {
        const isPinned = convo.id === pinnedConversationId;
        const isActive = lastSelection.active?.id === convo.id;
        const isMatched = lastSelection.matchedIds.has(convo.id);
        const iconPrefix = isPinned ? '$(pin) ' : isActive ? '$(check) ' : '';
        const title = convo.firstPromptPreview || convo.id.slice(0, 8);
        const usageBrief = formatConversationUsageBrief(convo, config);
        const updated = formatRelativeTime(convo.lastActivityAtMs, nowMs);
        const badges = [usageBrief, updated];
        if (isMatched) {
          badges.push('Workspace');
        }
        const modelLabel = convo.latestUsage?.model ?? 'pending';

        items.push({
          label: `${iconPrefix}${title}`,
          description: badges.join(' · '),
          detail: `${modelLabel} · ${convo.id.slice(0, 8)}`,
          action: { kind: 'pin', conversationId: convo.id },
        });
      }
    }

    items.push({
      label: 'Actions',
      kind: vscode.QuickPickItemKind.Separator,
    });
    items.push({
      label: '$(refresh) Refresh Now',
      action: { kind: 'refresh' },
    });

    if (lastSelection.active) {
      items.push({
        label: '$(go-to-file) Open transcript.jsonl',
        action: { kind: 'openTranscript' },
      });
      items.push({
        label: '$(copy) Copy Context Summary',
        action: { kind: 'copySummary' },
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Antigravity Context Meter',
      placeHolder: 'Select a conversation to pin for this window, or run an action',
      matchOnDescription: true,
      matchOnDetail: true,
    });

    if (!picked?.action) {
      return;
    }

    switch (picked.action.kind) {
      case 'auto':
        pinnedConversationId = null;
        await refresh();
        break;
      case 'pin':
        pinnedConversationId = picked.action.conversationId;
        await refresh();
        break;
      case 'refresh':
        await refresh(true);
        break;
      case 'openTranscript':
        await openActiveTranscript();
        break;
      case 'copySummary':
        await copyContextSummary();
        break;
    }
  }

  context.subscriptions.push(
    statusBarItem,
    {
      dispose: () => {
        disposed = true;
        clearStateRetry();
        watcher.dispose();
      },
    },
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openMenu`, () => openMenu()),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.refresh`, () => refresh(true)),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.resetAuto`, async () => {
      pinnedConversationId = null;
      await refresh();
    }),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.openTranscript`, () =>
      openActiveTranscript(),
    ),
    vscode.commands.registerCommand(`${CONFIG_SECTION}.copySummary`, () => copyContextSummary()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration(CONFIG_SECTION)) {
        return;
      }
      config = readConfig();
      scanner.setBrainDir(config.brainDir);
      watcher.updateBrainDir(scanner.getBrainDir());
      void refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void refresh();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        void refresh();
      }
    }),
  );

  watcher.start();
  void refresh();
}

export function deactivate(): void {
  // All resources are cleaned up via context.subscriptions
}
