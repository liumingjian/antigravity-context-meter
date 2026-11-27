import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTranscriptParseState,
  feedTranscriptBuffer,
  type TranscriptParseState,
} from './transcriptParser.js';
import type { ConversationRecord, SelectionResult } from './types.js';
import type { WorkspaceActiveSessionState } from './workspaceState.js';

const DEFAULT_MAX_CONVERSATIONS = 150;
const PROBE_READ_BYTES = 16 * 1024;
const PENDING_SESSION_FRESHNESS_TOLERANCE_MS = 10_000;

interface CachedConversation {
  id: string;
  dirPath: string;
  transcriptPath: string;
  byteOffset: number;
  fileSize: number;
  mtimeMs: number;
  subagentsDirMtimeMs: number | null;
  explicitWorkspaces: string[];
  parseState: TranscriptParseState;
}

export interface ScanOptions {
  pinnedConversationId: string | null;
  activeWorkspaceSession?: WorkspaceActiveSessionState;
  fallbackToLatest: boolean;
  maxConversations?: number;
}

export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    return path.join(homeDir, '.gemini', 'antigravity', 'brain');
  }
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function uriToFsPath(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function normalizeForComparison(filePath: string, caseInsensitive: boolean): string {
  let normalized = path.resolve(filePath);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && normalized.endsWith(path.sep)) {
    normalized = normalized.slice(0, -1);
  }
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

export function isPathWithinDirectory(
  candidatePath: string,
  directoryPath: string,
  caseInsensitive: boolean = process.platform === 'darwin' || process.platform === 'win32',
): boolean {
  const normCandidate = normalizeForComparison(candidatePath, caseInsensitive);
  const normDir = normalizeForComparison(directoryPath, caseInsensitive);

  if (normCandidate === normDir) {
    return true;
  }
  const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Returns workspace match confidence tier:
 *   4 = explicit subagent workspaceUris match (authoritative)
 *   3 = active document match from <ADDITIONAL_METADATA>
 *   2 = other open document match from <ADDITIONAL_METADATA>
 *   1 = tool call path match (weakest; skipped if explicitWorkspaces already pin another workspace)
 *   0 = no match
 */
export function getWorkspaceMatchTier(
  record: ConversationRecord,
  workspaceFolders: string[],
  caseInsensitive: boolean = process.platform === 'darwin' || process.platform === 'win32',
): number {
  if (workspaceFolders.length === 0) {
    return 0;
  }

  // Subagent metadata records authoritative workspaceUris for the parent conversation.
  if (record.explicitWorkspaces.length > 0) {
    const matchesExplicit = record.explicitWorkspaces.some((workspacePath) =>
      workspaceFolders.some(
        (folder) =>
          isPathWithinDirectory(workspacePath, folder, caseInsensitive) ||
          isPathWithinDirectory(folder, workspacePath, caseInsensitive),
      ),
    );
    return matchesExplicit ? 4 : 0;
  }

  for (const activeDocPath of record.activeDocPaths) {
    if (
      workspaceFolders.some((folder) => isPathWithinDirectory(activeDocPath, folder, caseInsensitive))
    ) {
      return 3;
    }
  }

  for (const docPath of record.openDocPaths) {
    if (workspaceFolders.some((folder) => isPathWithinDirectory(docPath, folder, caseInsensitive))) {
      return 2;
    }
  }

  for (const toolPath of record.toolCallPaths) {
    if (workspaceFolders.some((folder) => isPathWithinDirectory(toolPath, folder, caseInsensitive))) {
      return 1;
    }
  }

  return 0;
}

export function matchConversationToWorkspaces(
  record: ConversationRecord,
  workspaceFolders: string[],
  caseInsensitive: boolean = process.platform === 'darwin' || process.platform === 'win32',
): boolean {
  return getWorkspaceMatchTier(record, workspaceFolders, caseInsensitive) > 0;
}

function createPendingConversationRecord(
  conversationId: string,
  brainDir: string | undefined,
  updatedAtMs: number,
): ConversationRecord {
  const dirPath = brainDir ? path.join(brainDir, conversationId) : conversationId;
  return {
    id: conversationId,
    dirPath,
    transcriptPath: path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl'),
    isTopLevel: true,
    firstPromptPreview: '',
    explicitWorkspaces: [],
    activeDocPaths: [],
    openDocPaths: [],
    toolCallPaths: [],
    latestUsage: null,
    compactedAfterLatestUsage: false,
    lastCheckpointAtMs: null,
    turnCount: 0,
    compactionCount: 0,
    lastActivityAtMs: updatedAtMs,
  };
}

export function selectActiveConversation(
  topLevelConversations: ConversationRecord[],
  workspaceFolders: string[],
  options: Pick<ScanOptions, 'pinnedConversationId' | 'activeWorkspaceSession' | 'fallbackToLatest'>,
  caseInsensitive: boolean = process.platform === 'darwin' || process.platform === 'win32',
  brainDir?: string,
): SelectionResult {
  const sorted = [...topLevelConversations].sort((a, b) => {
    if (b.lastActivityAtMs !== a.lastActivityAtMs) {
      return b.lastActivityAtMs - a.lastActivityAtMs;
    }
    return a.id.localeCompare(b.id);
  });

  const matchedIds = new Set<string>();
  let bestWorkspaceMatch: ConversationRecord | null = null;
  let bestWorkspaceTier = 0;

  for (const convo of sorted) {
    const tier = getWorkspaceMatchTier(convo, workspaceFolders, caseInsensitive);
    if (tier > 0) {
      // Avoid showing a misleading Workspace badge when a conversation's active doc belongs
      // to another workspace and it only touched this workspace via a cross-repo tool call.
      if (tier >= 2 || convo.activeDocPaths.length === 0) {
        matchedIds.add(convo.id);
      }
      if (tier > bestWorkspaceTier) {
        bestWorkspaceTier = tier;
        bestWorkspaceMatch = convo;
      }
    }
  }

  if (options.pinnedConversationId) {
    const pinned = sorted.find((c) => c.id === options.pinnedConversationId) ?? null;
    if (pinned) {
      return {
        mode: 'pinned',
        active: pinned,
        recentTopLevel: sorted,
        matchedIds,
      };
    }
  }

  const activeSession = options.activeWorkspaceSession;
  if (activeSession && activeSession.kind === 'available') {
    if (activeSession.conversationId) {
      const ideActive = sorted.find((c) => c.id === activeSession.conversationId) ?? null;
      if (ideActive) {
        return {
          mode: 'auto-active',
          active: ideActive,
          recentTopLevel: sorted,
          matchedIds,
        };
      }

      // If the IDE just created or switched to a fresh conversation with no transcript yet,
      // render a pending placeholder instead of showing an unrelated older session's usage.
      const newestActivityMs = sorted[0]?.lastActivityAtMs ?? 0;
      if (
        sorted.length === 0 ||
        activeSession.updatedAtMs >= newestActivityMs - PENDING_SESSION_FRESHNESS_TOLERANCE_MS
      ) {
        return {
          mode: 'auto-active',
          active: createPendingConversationRecord(
            activeSession.conversationId,
            brainDir,
            activeSession.updatedAtMs,
          ),
          recentTopLevel: sorted,
          matchedIds,
        };
      }
    } else if (activeSession.explicitEmpty) {
      return {
        mode: 'none',
        active: null,
        recentTopLevel: sorted,
        matchedIds,
      };
    }
  }

  if (bestWorkspaceMatch) {
    return {
      mode: 'auto-workspace',
      active: bestWorkspaceMatch,
      recentTopLevel: sorted,
      matchedIds,
    };
  }

  if (options.fallbackToLatest && sorted.length > 0) {
    return {
      mode: 'auto-latest',
      active: sorted[0],
      recentTopLevel: sorted,
      matchedIds,
    };
  }

  return {
    mode: 'none',
    active: null,
    recentTopLevel: sorted,
    matchedIds,
  };
}

function isSubagentTranscript(state: TranscriptParseState): boolean {
  return state.isTopLevel === false;
}

async function readSlice(filePath: string, start: number, length: number): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        length - totalRead,
        start + totalRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    return totalRead === length ? buffer : buffer.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

async function loadSubagentWorkspaces(subagentsDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(subagentsDir);
  } catch {
    return [];
  }

  const workspaces = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    try {
      const raw = await fs.readFile(path.join(subagentsDir, name), 'utf8');
      const parsed = JSON.parse(raw) as { workspaceUris?: unknown };
      if (Array.isArray(parsed.workspaceUris)) {
        for (const uri of parsed.workspaceUris) {
          if (typeof uri === 'string') {
            const fsPath = uriToFsPath(uri);
            if (fsPath) {
              workspaces.add(fsPath);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable or non-JSON subagent descriptor files
    }
  }

  return Array.from(workspaces);
}

export class BrainScanner {
  private readonly cache = new Map<string, CachedConversation>();
  private brainDir: string;

  constructor(brainDir: string) {
    this.brainDir = expandHomePath(brainDir);
  }

  setBrainDir(brainDir: string): void {
    const resolved = expandHomePath(brainDir);
    if (resolved !== this.brainDir) {
      this.brainDir = resolved;
      this.cache.clear();
    }
  }

  getBrainDir(): string {
    return this.brainDir;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async scan(workspaceFolders: string[], options: ScanOptions): Promise<SelectionResult> {
    const maxConversations = options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;

    let dirEntries;
    try {
      dirEntries = await fs.readdir(this.brainDir, { withFileTypes: true });
    } catch {
      this.cache.clear();
      return {
        mode: 'none',
        active: null,
        recentTopLevel: [],
        matchedIds: new Set<string>(),
      };
    }

    const candidates: Array<{
      id: string;
      dirPath: string;
      transcriptPath: string;
      size: number;
      mtimeMs: number;
    }> = [];

    const existingIds = new Set<string>();

    await Promise.all(
      dirEntries.map(async (entry) => {
        if (!entry.isDirectory()) {
          return;
        }
        const id = entry.name;
        const dirPath = path.join(this.brainDir, id);
        const transcriptPath = path.join(dirPath, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const stat = await fs.stat(transcriptPath);
          if (!stat.isFile()) {
            return;
          }
          existingIds.add(id);
          candidates.push({
            id,
            dirPath,
            transcriptPath,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // Directory is not a conversation with a transcript (e.g. tempmediaStorage)
        }
      }),
    );

    // Prune cache entries for deleted conversations
    for (const cachedId of this.cache.keys()) {
      if (!existingIds.has(cachedId)) {
        this.cache.delete(cachedId);
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const selectedCandidates = candidates.slice(0, maxConversations);
    const activeSessionId =
      options.activeWorkspaceSession?.kind === 'available'
        ? options.activeWorkspaceSession.conversationId
        : null;

    for (const priorityId of [options.pinnedConversationId, activeSessionId]) {
      if (priorityId && !selectedCandidates.some((c) => c.id === priorityId)) {
        const priorityCandidate = candidates.find((c) => c.id === priorityId);
        if (priorityCandidate) {
          selectedCandidates.push(priorityCandidate);
        }
      }
    }

    await Promise.all(selectedCandidates.map((candidate) => this.syncCandidate(candidate)));

    const topLevelRecords: ConversationRecord[] = [];
    for (const candidate of selectedCandidates) {
      const cached = this.cache.get(candidate.id);
      if (!cached || cached.parseState.isTopLevel !== true) {
        continue;
      }
      topLevelRecords.push(this.toConversationRecord(cached));
    }

    return selectActiveConversation(
      topLevelRecords,
      workspaceFolders,
      options,
      process.platform === 'darwin' || process.platform === 'win32',
      this.brainDir,
    );
  }

  private async syncCandidate(candidate: {
    id: string;
    dirPath: string;
    transcriptPath: string;
    size: number;
    mtimeMs: number;
  }): Promise<void> {
    let cached = this.cache.get(candidate.id);
    if (!cached || candidate.size < cached.byteOffset) {
      cached = {
        id: candidate.id,
        dirPath: candidate.dirPath,
        transcriptPath: candidate.transcriptPath,
        byteOffset: 0,
        fileSize: 0,
        mtimeMs: 0,
        subagentsDirMtimeMs: null,
        explicitWorkspaces: [],
        parseState: createTranscriptParseState(),
      };
      this.cache.set(candidate.id, cached);
    }

    // Fast skip for known subagent transcripts unless truncated
    if (isSubagentTranscript(cached.parseState)) {
      cached.fileSize = candidate.size;
      cached.mtimeMs = candidate.mtimeMs;
      return;
    }

    if (candidate.size > cached.byteOffset) {
      // On first read of a large file, probe line 0 first to reject subagents without reading megabytes
      if (cached.byteOffset === 0 && candidate.size > PROBE_READ_BYTES) {
        const probeBuf = await readSlice(candidate.transcriptPath, 0, PROBE_READ_BYTES);
        const consumed = feedTranscriptBuffer(cached.parseState, probeBuf);
        cached.byteOffset = consumed;
        if (isSubagentTranscript(cached.parseState)) {
          cached.fileSize = candidate.size;
          cached.mtimeMs = candidate.mtimeMs;
          return;
        }
      }

      if (candidate.size > cached.byteOffset) {
        const deltaBuf = await readSlice(
          candidate.transcriptPath,
          cached.byteOffset,
          candidate.size - cached.byteOffset,
        );
        const consumed = feedTranscriptBuffer(cached.parseState, deltaBuf);
        cached.byteOffset += consumed;
      }
    }

    cached.fileSize = candidate.size;
    cached.mtimeMs = candidate.mtimeMs;

    if (cached.parseState.isTopLevel === true) {
      const subagentsDir = path.join(candidate.dirPath, '.system_generated', 'subagents');
      try {
        const subStat = await fs.stat(subagentsDir);
        if (subStat.isDirectory() && cached.subagentsDirMtimeMs !== subStat.mtimeMs) {
          cached.explicitWorkspaces = await loadSubagentWorkspaces(subagentsDir);
          cached.subagentsDirMtimeMs = subStat.mtimeMs;
        }
      } catch {
        // Most conversations have no subagents directory
      }
    }
  }

  private toConversationRecord(cached: CachedConversation): ConversationRecord {
    const ps = cached.parseState;
    const lastActivityAtMs = ps.lastEventAtMs ?? cached.mtimeMs;
    return {
      id: cached.id,
      dirPath: cached.dirPath,
      transcriptPath: cached.transcriptPath,
      isTopLevel: ps.isTopLevel === true,
      firstPromptPreview: ps.firstPromptPreview,
      explicitWorkspaces: [...cached.explicitWorkspaces],
      activeDocPaths: Array.from(ps.activeDocPaths),
      openDocPaths: Array.from(ps.openDocPaths),
      toolCallPaths: Array.from(ps.toolCallPaths),
      latestUsage: ps.latestUsage,
      compactedAfterLatestUsage: ps.compactedAfterLatestUsage,
      lastCheckpointAtMs: ps.lastCheckpointAtMs,
      turnCount: ps.turnCount,
      compactionCount: ps.compactionCount,
      lastActivityAtMs,
    };
  }
}
