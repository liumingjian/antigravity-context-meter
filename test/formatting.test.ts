import { describe, expect, it } from 'vitest';
import {
  buildStatusBarViewModel,
  computeSeverity,
  escapeMarkdown,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatWindowCompact,
} from '../src/formatting.js';
import type { ConversationRecord, MeterConfig, SelectionResult } from '../src/types.js';

const BASE_CONFIG: MeterConfig = {
  brainDir: '~/.gemini/antigravity/brain',
  defaultContextWindow: 1_000_000,
  modelContextWindows: {},
  warningThreshold: 60,
  dangerThreshold: 80,
  fallbackToLatest: true,
  showIcon: false,
};

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'd33cb3bd-8b7d-4c74-b6e2-0f5719a8180d',
    dirPath: '/tmp/brain/d33cb3bd',
    transcriptPath: '/tmp/brain/d33cb3bd/.system_generated/logs/transcript.jsonl',
    isTopLevel: true,
    firstPromptPreview: 'Build a VS Code extension [v1]',
    explicitWorkspaces: [],
    activeDocPaths: [],
    openDocPaths: [],
    toolCallPaths: [],
    latestUsage: {
      model: 'gemini-4-neon-xhigh',
      inputTokens: 5_200,
      cacheReadTokens: 32_300,
      outputTokens: 1_746,
      totalContextTokens: 37_500,
      timestampMs: 1_700_000_000_000,
      stepIndex: 12,
    },
    compactedAfterLatestUsage: false,
    lastCheckpointAtMs: null,
    turnCount: 3,
    compactionCount: 0,
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('formatting utilities', () => {
  it('formats token counts cleanly in 1000-based units without 1000.0k rollover glitches', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(-10)).toBe('0');
    expect(formatTokens(850)).toBe('850');
    expect(formatTokens(1_000)).toBe('1.0k');
    expect(formatTokens(37_500)).toBe('37.5k');
    expect(formatTokens(999_949)).toBe('999.9k');
    expect(formatTokens(999_950)).toBe('1.00M');
    expect(formatTokens(1_050_000)).toBe('1.05M');
  });

  it('formats window sizes and percentages cleanly', () => {
    expect(formatWindowCompact(1_000_000)).toBe('1M');
    expect(formatWindowCompact(200_000)).toBe('200k');
    expect(formatWindowCompact(1_500_000)).toBe('1.5M');
    expect(formatPercent(3.75)).toBe('3.8%');
    expect(formatPercent(0)).toBe('0.0%');
  });

  it('formats relative timestamps across ranges', () => {
    const now = 1_700_000_100_000;
    expect(formatRelativeTime(now - 2_000, now)).toBe('just now');
    expect(formatRelativeTime(now - 12_000, now)).toBe('12s ago');
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe('3h ago');
    expect(formatRelativeTime(now - 2 * 86400_000, now)).toBe('2d ago');
  });

  it('evaluates warning and danger thresholds', () => {
    expect(computeSeverity(59.9, 60, 80)).toBe('normal');
    expect(computeSeverity(60, 60, 80)).toBe('warning');
    expect(computeSeverity(79.9, 60, 80)).toBe('warning');
    expect(computeSeverity(80, 60, 80)).toBe('danger');
  });

  it('escapes markdown characters safely', () => {
    expect(escapeMarkdown('Fix *bold* [link](url)\nline2')).toBe(
      'Fix \\*bold\\* \\[link\\]\\(url\\) line2',
    );
  });
});

describe('buildStatusBarViewModel', () => {
  it('renders clean screenshot-style status bar text with breakdown tooltip', () => {
    const convo = makeConversation();
    const selection: SelectionResult = {
      mode: 'auto-workspace',
      active: convo,
      recentTopLevel: [convo],
      matchedIds: new Set([convo.id]),
    };

    const vm = buildStatusBarViewModel(selection, BASE_CONFIG, 1_700_000_012_000);
    expect(vm.text).toBe('37.5k (3.8%)');
    expect(vm.severity).toBe('normal');
    expect(vm.tooltipMarkdown).toContain('Auto · Workspace');
    expect(vm.tooltipMarkdown).toContain('gemini-4-neon-xhigh');
    expect(vm.tooltipMarkdown).toContain('86.1% hit');
    expect(vm.tooltipMarkdown).toContain('12s ago');
    expect(vm.copySummary).toContain('37.5k (3.8%) of 1M');

    const activeVm = buildStatusBarViewModel(
      { ...selection, mode: 'auto-active' },
      BASE_CONFIG,
      1_700_000_012_000,
    );
    expect(activeVm.text).toBe('37.5k (3.8%)');
    expect(activeVm.tooltipMarkdown).toContain('Auto · Active');
  });

  it('prefixes $(pin) when pinned and $(pulse) when showIcon is enabled', () => {
    const convo = makeConversation();
    const pinnedVm = buildStatusBarViewModel(
      { mode: 'pinned', active: convo, recentTopLevel: [convo], matchedIds: new Set() },
      BASE_CONFIG,
      1_700_000_010_000,
    );
    expect(pinnedVm.text).toBe('$(pin) 37.5k (3.8%)');

    const iconVm = buildStatusBarViewModel(
      { mode: 'auto-latest', active: convo, recentTopLevel: [convo], matchedIds: new Set() },
      { ...BASE_CONFIG, showIcon: true },
      1_700_000_010_000,
    );
    expect(iconVm.text).toBe('$(pulse) 37.5k (3.8%)');
  });

  it('applies warning and danger severities based on percentage thresholds', () => {
    const warningConvo = makeConversation({
      latestUsage: {
        model: 'claude-sonnet-4-6',
        inputTokens: 10_000,
        cacheReadTokens: 120_000,
        outputTokens: 1_000,
        totalContextTokens: 130_000, // 65% of 200k
        timestampMs: 1_700_000_000_000,
        stepIndex: 5,
      },
    });
    const warnVm = buildStatusBarViewModel(
      {
        mode: 'auto-workspace',
        active: warningConvo,
        recentTopLevel: [warningConvo],
        matchedIds: new Set([warningConvo.id]),
      },
      BASE_CONFIG,
    );
    expect(warnVm.text).toBe('130.0k (65.0%)');
    expect(warnVm.severity).toBe('warning');

    const dangerConvo = makeConversation({
      latestUsage: {
        model: 'claude-sonnet-4-6',
        inputTokens: 20_000,
        cacheReadTokens: 150_000,
        outputTokens: 1_000,
        totalContextTokens: 170_000, // 85% of 200k
        timestampMs: 1_700_000_000_000,
        stepIndex: 8,
      },
    });
    const dangerVm = buildStatusBarViewModel(
      {
        mode: 'auto-workspace',
        active: dangerConvo,
        recentTopLevel: [dangerConvo],
        matchedIds: new Set([dangerConvo.id]),
      },
      BASE_CONFIG,
    );
    expect(dangerVm.text).toBe('170.0k (85.0%)');
    expect(dangerVm.severity).toBe('danger');
  });

  it('renders Compacted state honestly after CHECKPOINT', () => {
    const convo = makeConversation({
      compactedAfterLatestUsage: true,
      compactionCount: 1,
    });
    const vm = buildStatusBarViewModel(
      { mode: 'auto-workspace', active: convo, recentTopLevel: [convo], matchedIds: new Set() },
      BASE_CONFIG,
    );
    expect(vm.text).toBe('Compacted');
    expect(vm.severity).toBe('normal');
    expect(vm.tooltipMarkdown).toContain('Compacted (awaiting next model turn)');
  });

  it('renders empty placeholders when no session or no planner response exists', () => {
    const emptyVm = buildStatusBarViewModel(
      { mode: 'none', active: null, recentTopLevel: [], matchedIds: new Set() },
      { ...BASE_CONFIG, fallbackToLatest: false },
    );
    expect(emptyVm.text).toBe('-- (0.0%)');
    expect(emptyVm.copySummary).toBeNull();
    expect(emptyVm.tooltipMarkdown).toContain('fallbackToLatest is disabled');

    const pendingConvo = makeConversation({ latestUsage: null, turnCount: 0 });
    const pendingVm = buildStatusBarViewModel(
      {
        mode: 'auto-latest',
        active: pendingConvo,
        recentTopLevel: [pendingConvo],
        matchedIds: new Set(),
      },
      BASE_CONFIG,
    );
    expect(pendingVm.text).toBe('-- (0.0%)');
    expect(pendingVm.tooltipMarkdown).toContain('Waiting for first model response');
  });
});
