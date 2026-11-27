import type { PlannerUsage } from './types.js';

export interface TranscriptParseState {
  linesProcessed: number;
  isTopLevel: boolean | null;
  firstPromptPreview: string;
  activeDocPaths: Set<string>;
  openDocPaths: Set<string>;
  toolCallPaths: Set<string>;
  latestUsage: PlannerUsage | null;
  compactedAfterLatestUsage: boolean;
  lastCheckpointAtMs: number | null;
  turnCount: number;
  compactionCount: number;
  lastEventAtMs: number | null;
}

const MAX_PROMPT_PREVIEW_LENGTH = 72;

const TOOL_PATH_ARG_KEYS = new Set([
  'path',
  'targetfile',
  'absolutepath',
  'directorypath',
  'searchpath',
  'cwd',
  'filepath',
  'scriptpath',
  'workdir',
]);

export function createTranscriptParseState(): TranscriptParseState {
  return {
    linesProcessed: 0,
    isTopLevel: null,
    firstPromptPreview: '',
    activeDocPaths: new Set<string>(),
    openDocPaths: new Set<string>(),
    toolCallPaths: new Set<string>(),
    latestUsage: null,
    compactedAfterLatestUsage: false,
    lastCheckpointAtMs: null,
    turnCount: 0,
    compactionCount: 0,
    lastEventAtMs: null,
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function readNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return null;
}

function normalizeCandidatePath(raw: string): string | null {
  let cleaned = raw.trim();
  // Antigravity tool call args often wrap path strings in extra quotes, e.g. "\"/Users/...\""
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned) {
    return null;
  }

  // Strip trailing line/column hints if present (e.g. "/path/file.ts (lines 1-20)")
  const annotationIdx = cleaned.indexOf(' (');
  if (annotationIdx > 0) {
    cleaned = cleaned.slice(0, annotationIdx).trim();
  }

  if (cleaned.startsWith('file://')) {
    try {
      const url = new URL(cleaned);
      cleaned = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(cleaned)) {
        cleaned = cleaned.slice(1);
      }
    } catch {
      return null;
    }
  }

  if (cleaned.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function extractPromptPreview(content: string): string {
  if (!content) {
    return '';
  }
  let text = content;
  const userRequestMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  if (userRequestMatch) {
    text = userRequestMatch[1];
  } else {
    const metadataIdx = content.indexOf('<ADDITIONAL_METADATA>');
    if (metadataIdx >= 0) {
      text = content.slice(0, metadataIdx);
    }
  }

  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return '';
  }
  if (collapsed.length <= MAX_PROMPT_PREVIEW_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_PROMPT_PREVIEW_LENGTH - 1).trimEnd()}…`;
}

export interface ExtractedDocPaths {
  activeDocs: string[];
  allDocs: string[];
}

export function extractDocPaths(content: string): ExtractedDocPaths {
  if (!content) {
    return { activeDocs: [], allDocs: [] };
  }

  const metadataMatch = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i.exec(content);
  const section = metadataMatch ? metadataMatch[1] : content;
  const activeDocs: string[] = [];
  const allDocs: string[] = [];
  const lines = section.split(/\r?\n/);

  let inOpenDocsList = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      inOpenDocsList = false;
      continue;
    }

    const activeDocMatch = /^Active Document:\s*(.+)$/i.exec(line);
    if (activeDocMatch) {
      const candidate = normalizeCandidatePath(activeDocMatch[1]);
      if (candidate) {
        activeDocs.push(candidate);
        allDocs.push(candidate);
      }
      inOpenDocsList = false;
      continue;
    }

    if (/^Other open documents:/i.test(line)) {
      inOpenDocsList = true;
      continue;
    }

    if (inOpenDocsList) {
      const bulletMatch = /^[-*]\s+(.+)$/.exec(line);
      if (bulletMatch) {
        const candidate = normalizeCandidatePath(bulletMatch[1]);
        if (candidate) {
          allDocs.push(candidate);
        }
      } else {
        inOpenDocsList = false;
      }
    }
  }

  return { activeDocs, allDocs };
}

export function extractOpenDocPaths(content: string): string[] {
  return extractDocPaths(content).allDocs;
}

function extractToolCallPaths(toolCalls: unknown, target: Set<string>): void {
  if (!Array.isArray(toolCalls)) {
    return;
  }

  for (const call of toolCalls) {
    if (!call || typeof call !== 'object') {
      continue;
    }
    const args = (call as { args?: unknown }).args;
    if (!args || typeof args !== 'object') {
      continue;
    }
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        continue;
      }
      if (!TOOL_PATH_ARG_KEYS.has(key.toLowerCase())) {
        continue;
      }
      const candidate = normalizeCandidatePath(value);
      if (candidate) {
        target.add(candidate);
      }
    }
  }
}

export function applyTranscriptRecord(
  state: TranscriptParseState,
  record: Record<string, unknown>,
): void {
  const type = typeof record.type === 'string' ? record.type : '';

  if (state.linesProcessed === 0) {
    state.isTopLevel = type === 'USER_INPUT';
  }
  state.linesProcessed += 1;

  if (state.isTopLevel === false) {
    return;
  }

  const timestampMs = parseTimestampMs(record.created_at);
  if (timestampMs !== null && (state.lastEventAtMs === null || timestampMs > state.lastEventAtMs)) {
    state.lastEventAtMs = timestampMs;
  }

  if (type === 'USER_INPUT') {
    const content = typeof record.content === 'string' ? record.content : '';
    if (!state.firstPromptPreview && content) {
      state.firstPromptPreview = extractPromptPreview(content);
    }
    const { activeDocs, allDocs } = extractDocPaths(content);
    for (const docPath of activeDocs) {
      state.activeDocPaths.add(docPath);
    }
    for (const docPath of allDocs) {
      state.openDocPaths.add(docPath);
    }
    return;
  }

  if (type === 'PLANNER_RESPONSE') {
    const inputTokens = readNonNegativeNumber(record.input_tokens);
    const cacheReadTokens = readNonNegativeNumber(record.cache_read_tokens);
    const outputTokens = readNonNegativeNumber(record.output_tokens);

    extractToolCallPaths(record.tool_calls, state.toolCallPaths);

    if (inputTokens !== null || cacheReadTokens !== null) {
      const safeInput = inputTokens ?? 0;
      const safeCache = cacheReadTokens ?? 0;
      const safeOutput = outputTokens ?? 0;
      const model =
        typeof record.model === 'string' && record.model.trim() ? record.model.trim() : 'unknown';
      const stepIndex = readNonNegativeNumber(record.step_index);

      state.turnCount += 1;
      state.latestUsage = {
        model,
        inputTokens: safeInput,
        cacheReadTokens: safeCache,
        outputTokens: safeOutput,
        totalContextTokens: safeInput + safeCache,
        timestampMs,
        stepIndex,
      };
      state.compactedAfterLatestUsage = false;
    }
    return;
  }

  if (type === 'CHECKPOINT') {
    state.compactionCount += 1;
    state.compactedAfterLatestUsage = true;
    state.lastCheckpointAtMs = timestampMs;
  }
}

/**
 * Feeds newly appended UTF-8 bytes from a JSONL transcript into `state`.
 * Returns the exact number of bytes consumed so the caller can advance its file offset
 * without dropping or corrupting partially-written trailing lines.
 */
export function feedTranscriptBuffer(state: TranscriptParseState, chunk: Buffer): number {
  let consumedBytes = 0;
  let lineStart = 0;

  while (lineStart < chunk.length) {
    const newlineIdx = chunk.indexOf(0x0a, lineStart);

    if (newlineIdx !== -1) {
      const lineStr = chunk.subarray(lineStart, newlineIdx).toString('utf8').trim();
      if (lineStr) {
        try {
          const parsed = JSON.parse(lineStr) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            applyTranscriptRecord(state, parsed as Record<string, unknown>);
          }
        } catch {
          // Skip malformed complete lines gracefully
        }
      }
      lineStart = newlineIdx + 1;
      consumedBytes = lineStart;

      if (state.isTopLevel === false) {
        return chunk.length;
      }
      continue;
    }

    // Trailing segment without a trailing newline: consume only if it is already valid JSON.
    const tailStr = chunk.subarray(lineStart).toString('utf8').trim();
    if (!tailStr) {
      consumedBytes = chunk.length;
    } else {
      try {
        const parsed = JSON.parse(tailStr) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          applyTranscriptRecord(state, parsed as Record<string, unknown>);
          consumedBytes = chunk.length;
        }
      } catch {
        // Likely a line currently being written; keep consumedBytes before lineStart
      }
    }
    break;
  }

  return consumedBytes;
}

export function parseTranscriptText(text: string): TranscriptParseState {
  const state = createTranscriptParseState();
  feedTranscriptBuffer(state, Buffer.from(text, 'utf8'));
  return state;
}
