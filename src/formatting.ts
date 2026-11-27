import { resolveContextWindow } from './models.js';
import type {
  ConversationRecord,
  MeterConfig,
  SelectionResult,
  Severity,
  StatusBarViewModel,
  TrackingMode,
} from './types.js';

export function formatTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (safe < 1_000) {
    return `${Math.round(safe)}`;
  }
  if (safe < 999_950) {
    return `${(safe / 1_000).toFixed(1)}k`;
  }
  return `${(safe / 1_000_000).toFixed(2)}M`;
}

export function formatWindowCompact(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (safe >= 1_000_000) {
    const millions = safe / 1_000_000;
    return Number.isInteger(millions) ? `${millions}M` : `${Number(millions.toFixed(2))}M`;
  }
  if (safe >= 1_000) {
    const thousands = safe / 1_000;
    return Number.isInteger(thousands) ? `${thousands}k` : `${Number(thousands.toFixed(1))}k`;
  }
  return `${Math.round(safe)}`;
}

export function formatPercent(percent: number): string {
  const safe = Number.isFinite(percent) && percent > 0 ? percent : 0;
  return `${safe.toFixed(1)}%`;
}

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (deltaSec < 5) {
    return 'just now';
  }
  if (deltaSec < 60) {
    return `${deltaSec}s ago`;
  }
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) {
    return `${deltaMin}m ago`;
  }
  const deltaHours = Math.floor(deltaMin / 60);
  if (deltaHours < 24) {
    return `${deltaHours}h ago`;
  }
  const deltaDays = Math.floor(deltaHours / 24);
  return `${deltaDays}d ago`;
}

export function computeSeverity(
  percent: number,
  warningThreshold: number,
  dangerThreshold: number,
): Severity {
  if (percent >= dangerThreshold) {
    return 'danger';
  }
  if (percent >= warningThreshold) {
    return 'warning';
  }
  return 'normal';
}

export function formatTrackingModeLabel(mode: TrackingMode): string {
  switch (mode) {
    case 'pinned':
      return 'Pinned';
    case 'auto-active':
      return 'Auto · Active';
    case 'auto-workspace':
      return 'Auto · Workspace';
    case 'auto-latest':
      return 'Auto · Latest';
    case 'none':
      return 'No Active Session';
  }
}

export function escapeMarkdown(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([`*_{}[\]()#+\-.!|>])/g, '\\$1')
    .replace(/\r?\n/g, ' ');
}

function formatInlineCode(text: string): string {
  const safe = text.replace(/[`\r\n|]/g, ' ').trim();
  return `\`${safe || 'unknown'}\``;
}

export function formatConversationUsageBrief(
  convo: ConversationRecord,
  config: Pick<MeterConfig, 'defaultContextWindow' | 'modelContextWindows'>,
): string {
  if (convo.compactedAfterLatestUsage) {
    return 'Compacted';
  }
  if (!convo.latestUsage) {
    return '-- (0.0%)';
  }
  const limit = resolveContextWindow(
    convo.latestUsage.model,
    config.modelContextWindows,
    config.defaultContextWindow,
  );
  const pct = (convo.latestUsage.totalContextTokens / limit) * 100;
  return `${formatTokens(convo.latestUsage.totalContextTokens)} (${formatPercent(pct)})`;
}

function getStatusPrefix(mode: TrackingMode, showIcon: boolean): string {
  if (mode === 'pinned') {
    return '$(pin) ';
  }
  if (showIcon) {
    return '$(pulse) ';
  }
  return '';
}

export function buildStatusBarViewModel(
  selection: SelectionResult,
  config: MeterConfig,
  nowMs: number = Date.now(),
): StatusBarViewModel {
  const prefix = getStatusPrefix(selection.mode, config.showIcon);
  const modeLabel = formatTrackingModeLabel(selection.mode);
  const convo = selection.active;

  if (!convo) {
    const hint = config.fallbackToLatest
      ? 'No Antigravity conversations detected yet.'
      : 'No conversation matched this workspace (fallbackToLatest is disabled).';
    return {
      text: `${prefix}-- (0.0%)`,
      severity: 'normal',
      tooltipMarkdown: [
        `**Antigravity Context** · \`${modeLabel}\``,
        '',
        hint,
        '',
        '*Click to select a conversation or refresh*',
      ].join('\n'),
      copySummary: null,
    };
  }

  const shortId = convo.id.slice(0, 8);
  const previewLine = convo.firstPromptPreview
    ? `> ${escapeMarkdown(convo.firstPromptPreview)}`
    : `> Conversation \`${shortId}\``;
  const updatedText = formatRelativeTime(convo.lastActivityAtMs, nowMs);

  if (convo.compactedAfterLatestUsage) {
    const lastModel = convo.latestUsage?.model ?? 'unknown';
    const windowLimit = resolveContextWindow(
      lastModel,
      config.modelContextWindows,
      config.defaultContextWindow,
    );
    const windowText = formatWindowCompact(windowLimit);
    return {
      text: `${prefix}Compacted`,
      severity: 'normal',
      tooltipMarkdown: [
        `**Antigravity Context** · \`${modeLabel}\``,
        '',
        previewLine,
        '',
        '| Metric | Value |',
        '| --- | --- |',
        `| Status | Compacted (awaiting next model turn) |`,
        `| Model | ${formatInlineCode(lastModel)} (${windowText}) |`,
        `| Session | ${convo.turnCount} turns · ${convo.compactionCount} compactions |`,
        `| Updated | ${updatedText} |`,
        '',
        '*Click to switch or pin conversation*',
      ].join('\n'),
      copySummary: `Antigravity Context: Compacted | Model: ${lastModel} (${windowText}) | Mode: ${modeLabel} | Conversation: ${convo.id}`,
    };
  }

  if (!convo.latestUsage) {
    return {
      text: `${prefix}-- (0.0%)`,
      severity: 'normal',
      tooltipMarkdown: [
        `**Antigravity Context** · \`${modeLabel}\``,
        '',
        previewLine,
        '',
        'Waiting for first model response…',
        '',
        `Updated ${updatedText} · *Click to switch or pin conversation*`,
      ].join('\n'),
      copySummary: `Antigravity Context: -- (0.0%) | Mode: ${modeLabel} | Conversation: ${convo.id}`,
    };
  }

  const usage = convo.latestUsage;
  const windowLimit = resolveContextWindow(
    usage.model,
    config.modelContextWindows,
    config.defaultContextWindow,
  );
  const percent = (usage.totalContextTokens / windowLimit) * 100;
  const cacheHitRate =
    usage.totalContextTokens > 0 ? (usage.cacheReadTokens / usage.totalContextTokens) * 100 : 0;

  const formattedTotal = formatTokens(usage.totalContextTokens);
  const formattedPct = formatPercent(percent);
  const windowText = formatWindowCompact(windowLimit);
  const severity = computeSeverity(percent, config.warningThreshold, config.dangerThreshold);

  const tooltipMarkdown = [
    `**Antigravity Context** · \`${modeLabel}\``,
    '',
    previewLine,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Model | ${formatInlineCode(usage.model)} (${windowText}) |`,
    `| Context | **${formattedTotal}** / ${windowText} (**${formattedPct}**) |`,
    `| Uncached Input | ${formatTokens(usage.inputTokens)} |`,
    `| Cache Read | ${formatTokens(usage.cacheReadTokens)} (${formatPercent(cacheHitRate)} hit) |`,
    `| Last Output | ${formatTokens(usage.outputTokens)} |`,
    `| Session | ${convo.turnCount} turns · ${convo.compactionCount} compactions |`,
    `| Updated | ${updatedText} |`,
    '',
    '*Click to switch or pin conversation*',
  ].join('\n');

  const copySummary = [
    `${formattedTotal} (${formattedPct}) of ${windowText}`,
    `model=${usage.model}`,
    `input=${usage.inputTokens}`,
    `cache_read=${usage.cacheReadTokens}`,
    `output=${usage.outputTokens}`,
    `turns=${convo.turnCount}`,
    `compactions=${convo.compactionCount}`,
    `conversation=${convo.id}`,
  ].join(' | ');

  return {
    text: `${prefix}${formattedTotal} (${formattedPct})`,
    severity,
    tooltipMarkdown,
    copySummary,
  };
}
