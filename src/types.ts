export interface PlannerUsage {
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalContextTokens: number;
  timestampMs: number | null;
  stepIndex: number | null;
}

export interface ConversationRecord {
  id: string;
  dirPath: string;
  transcriptPath: string;
  isTopLevel: boolean;
  firstPromptPreview: string;
  explicitWorkspaces: string[];
  activeDocPaths: string[];
  openDocPaths: string[];
  toolCallPaths: string[];
  latestUsage: PlannerUsage | null;
  compactedAfterLatestUsage: boolean;
  lastCheckpointAtMs: number | null;
  turnCount: number;
  compactionCount: number;
  lastActivityAtMs: number;
}

export type TrackingMode = 'pinned' | 'auto-active' | 'auto-workspace' | 'auto-latest' | 'none';

export interface SelectionResult {
  mode: TrackingMode;
  active: ConversationRecord | null;
  recentTopLevel: ConversationRecord[];
  matchedIds: Set<string>;
}

export interface MeterConfig {
  brainDir: string;
  defaultContextWindow: number;
  modelContextWindows: Record<string, number>;
  warningThreshold: number;
  dangerThreshold: number;
  fallbackToLatest: boolean;
  showIcon: boolean;
}

export type Severity = 'normal' | 'warning' | 'danger';

export interface StatusBarViewModel {
  text: string;
  severity: Severity;
  tooltipMarkdown: string;
  copySummary: string | null;
}
