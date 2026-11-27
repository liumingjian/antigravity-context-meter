import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BrainScanner,
  expandHomePath,
  isPathWithinDirectory,
  uriToFsPath,
} from '../src/brainScanner.js';

const tempDirs: string[] = [];

async function makeTempBrain(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-context-meter-'));
  tempDirs.push(dir);
  return dir;
}

async function writeTranscript(
  brainDir: string,
  convoId: string,
  lines: Array<Record<string, unknown>>,
): Promise<string> {
  const logDir = path.join(brainDir, convoId, '.system_generated', 'logs');
  await fs.mkdir(logDir, { recursive: true });
  const filePath = path.join(logDir, 'transcript.jsonl');
  await fs.writeFile(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return filePath;
}

async function writeSubagentDescriptor(
  brainDir: string,
  convoId: string,
  childId: string,
  workspaceUris: string[],
): Promise<void> {
  const subDir = path.join(brainDir, convoId, '.system_generated', 'subagents');
  await fs.mkdir(subDir, { recursive: true });
  await fs.writeFile(
    path.join(subDir, `${childId}.json`),
    JSON.stringify({ conversationId: childId, workspaceUris }),
    'utf8',
  );
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('path helpers', () => {
  it('expands leading ~ and file:// URIs safely', () => {
    expect(expandHomePath('~/.gemini/antigravity/brain', '/Users/test')).toBe(
      path.join('/Users/test', '.gemini', 'antigravity', 'brain'),
    );
    expect(uriToFsPath('file:///Users/lmj/repos/home')).toBe('/Users/lmj/repos/home');
    expect(uriToFsPath('not-a-path')).toBeNull();
  });

  it('respects directory boundaries so sibling prefixes never falsely match', () => {
    expect(isPathWithinDirectory('/Users/lmj/repos/home/AGENTS.md', '/Users/lmj/repos/home')).toBe(
      true,
    );
    expect(isPathWithinDirectory('/Users/lmj/repos/home', '/Users/lmj/repos/home')).toBe(true);
    expect(
      isPathWithinDirectory('/Users/lmj/repos/home-extra/AGENTS.md', '/Users/lmj/repos/home'),
    ).toBe(false);
  });
});

describe('BrainScanner', () => {
  it('filters out subagents, matches authoritative workspaceUris, and handles fallback/pinning', async () => {
    const brainDir = await makeTempBrain();
    await fs.mkdir(path.join(brainDir, 'tempmediaStorage'), { recursive: true });

    // Subagent conversation (newest mtime, must be excluded)
    await writeTranscript(brainDir, 'subagent-001', [
      { step_index: 0, type: 'SYSTEM_MESSAGE', created_at: '2026-11-27T05:00:00Z', content: 'sub' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T05:00:05Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 99_000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
    ]);

    // Top-level convo owned by /Users/lmj/repos/home that also reads /Users/lmj/repos/ftp-master
    await writeTranscript(brainDir, 'convo-home', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:10:00Z',
        content: '<USER_REQUEST>Work from home</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:10:05Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10_000,
        cache_read_tokens: 20_000,
        output_tokens: 500,
        tool_calls: [{ name: 'read_file', args: { Path: '"/Users/lmj/repos/ftp-master/README.md"' } }],
      },
    ]);
    await writeSubagentDescriptor(brainDir, 'convo-home', 'child-1', [
      'file:///Users/lmj/repos/home',
    ]);

    // Older top-level convo belonging to /Users/lmj/repos/ftp-master via open doc
    await writeTranscript(brainDir, 'convo-ftp', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:00:00Z',
        content: [
          '<USER_REQUEST>Fix ftp-master upload</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'Active Document: /Users/lmj/repos/ftp-master/Makefile',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:01:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4_000,
        cache_read_tokens: 33_500,
        output_tokens: 250,
      },
    ]);

    const scanner = new BrainScanner(brainDir);

    // For ftp-master workspace: explicit workspaceUris on convo-home prevents stealing focus
    const ftpResult = await scanner.scan(['/Users/lmj/repos/ftp-master'], {
      pinnedConversationId: null,
      fallbackToLatest: true,
    });
    expect(ftpResult.recentTopLevel.map((c) => c.id)).toEqual(['convo-home', 'convo-ftp']);
    expect(ftpResult.mode).toBe('auto-workspace');
    expect(ftpResult.active?.id).toBe('convo-ftp');
    expect(ftpResult.active?.latestUsage?.totalContextTokens).toBe(37_500);

    // For unmatched workspace: falls back to latest top-level when enabled, or returns none
    const fallbackResult = await scanner.scan(['/Users/lmj/repos/unrelated'], {
      pinnedConversationId: null,
      fallbackToLatest: true,
    });
    expect(fallbackResult.mode).toBe('auto-latest');
    expect(fallbackResult.active?.id).toBe('convo-home');

    const strictResult = await scanner.scan(['/Users/lmj/repos/unrelated'], {
      pinnedConversationId: null,
      fallbackToLatest: false,
    });
    expect(strictResult.mode).toBe('none');
    expect(strictResult.active).toBeNull();

    // Pinning overrides workspace match
    const pinnedResult = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: 'convo-ftp',
      fallbackToLatest: true,
    });
    expect(pinnedResult.mode).toBe('pinned');
    expect(pinnedResult.active?.id).toBe('convo-ftp');
  });

  it('incrementally picks up newly appended turns and recovers on file truncation', async () => {
    const brainDir = await makeTempBrain();
    const transcriptPath = await writeTranscript(brainDir, 'convo-live', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:00:00Z',
        content: '<USER_REQUEST>Live thread</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:00:05Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 15_000,
        cache_read_tokens: 0,
        output_tokens: 200,
      },
    ]);

    const scanner = new BrainScanner(brainDir);
    const first = await scanner.scan([], { pinnedConversationId: null, fallbackToLatest: true });
    expect(first.active?.latestUsage?.totalContextTokens).toBe(15_000);
    expect(first.active?.turnCount).toBe(1);

    await fs.appendFile(
      transcriptPath,
      `${JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:00:20Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 6_000,
        cache_read_tokens: 15_000,
        output_tokens: 400,
      })}\n`,
      'utf8',
    );

    const second = await scanner.scan([], { pinnedConversationId: null, fallbackToLatest: true });
    expect(second.active?.latestUsage?.totalContextTokens).toBe(21_000);
    expect(second.active?.turnCount).toBe(2);

    // Rewrite/truncate file to smaller content
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:01:00Z',
        content: '<USER_REQUEST>Rewritten</USER_REQUEST>',
      })}\n`,
      'utf8',
    );

    const third = await scanner.scan([], { pinnedConversationId: null, fallbackToLatest: true });
    expect(third.active?.firstPromptPreview).toBe('Rewritten');
    expect(third.active?.latestUsage).toBeNull();
  });

  it('prefers direct active/open document matches over cross-repo toolCallPaths matches', async () => {
    const brainDir = await makeTempBrain();

    // Newer conversation from home repo that read a file in ora2dws (no subagent metadata)
    await writeTranscript(brainDir, 'convo-home-cross-read', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T05:00:00Z',
        content: [
          '<USER_REQUEST>Compare repos from home</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'Active Document: /Users/lmj/repos/home/AGENTS.md',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T05:00:10Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 10_000,
        cache_read_tokens: 250_000,
        output_tokens: 300,
        tool_calls: [
          { name: 'read_file', args: { Path: '"/Users/lmj/repos/ora2dws/build.gradle"' } },
        ],
      },
    ]);

    // Older conversation genuinely owned by ora2dws (active doc inside ora2dws)
    await writeTranscript(brainDir, 'convo-ora2dws-real', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:00:00Z',
        content: [
          '<USER_REQUEST>Fix ora2dws job</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'Active Document: /Users/lmj/repos/ora2dws/build.gradle',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:00:10Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000,
        cache_read_tokens: 40_000,
        output_tokens: 200,
      },
    ]);

    const scanner = new BrainScanner(brainDir);
    const result = await scanner.scan(['/Users/lmj/repos/ora2dws'], {
      pinnedConversationId: null,
      fallbackToLatest: true,
    });
    expect(result.mode).toBe('auto-workspace');
    expect(result.active?.id).toBe('convo-ora2dws-real');
    expect(result.active?.latestUsage?.totalContextTokens).toBe(45_000);
    expect(result.matchedIds.has('convo-ora2dws-real')).toBe(true);
    expect(result.matchedIds.has('convo-home-cross-read')).toBe(false);
  });

  it('follows active IDE workspace session across conversation switches, new sessions, and stale IDs', async () => {
    const brainDir = await makeTempBrain();

    await writeTranscript(brainDir, 'convo-older', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:00:00Z',
        content: [
          '<USER_REQUEST>Older session</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'Active Document: /Users/lmj/repos/home/AGENTS.md',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:00:10Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000,
        cache_read_tokens: 20_000,
        output_tokens: 200,
      },
    ]);

    await writeTranscript(brainDir, 'convo-newer', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T05:00:00Z',
        content: [
          '<USER_REQUEST>Newer session</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'Active Document: /Users/lmj/repos/home/AGENTS.md',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T05:00:10Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 15_000,
        cache_read_tokens: 70_000,
        output_tokens: 400,
      },
    ]);

    const scanner = new BrainScanner(brainDir);

    // Switching in IDE to older conversation updates active session even when maxConversations=1
    const viewingOlder = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: null,
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: 'convo-older',
        explicitEmpty: false,
        updatedAtMs: Date.parse('2026-11-27T05:05:00Z'),
      },
      fallbackToLatest: true,
      maxConversations: 1,
    });
    expect(viewingOlder.mode).toBe('auto-active');
    expect(viewingOlder.active?.id).toBe('convo-older');
    expect(viewingOlder.active?.latestUsage?.totalContextTokens).toBe(25_000);

    // Switching in IDE to newer conversation switches usage immediately
    const viewingNewer = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: null,
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: 'convo-newer',
        explicitEmpty: false,
        updatedAtMs: Date.parse('2026-11-27T05:06:00Z'),
      },
      fallbackToLatest: true,
    });
    expect(viewingNewer.mode).toBe('auto-active');
    expect(viewingNewer.active?.id).toBe('convo-newer');
    expect(viewingNewer.active?.latestUsage?.totalContextTokens).toBe(85_000);

    // Brand-new unsent conversation ID shows pending (-- (0.0%)) instead of stale tokens
    const freshPending = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: null,
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: 'convo-brand-new',
        explicitEmpty: false,
        updatedAtMs: Date.parse('2026-11-27T05:10:00Z'),
      },
      fallbackToLatest: true,
    });
    expect(freshPending.mode).toBe('auto-active');
    expect(freshPending.active?.id).toBe('convo-brand-new');
    expect(freshPending.active?.latestUsage).toBeNull();

    // Explicitly cleared active session shows no active session (-- (0.0%))
    const clearedSession = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: null,
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: null,
        explicitEmpty: true,
        updatedAtMs: Date.parse('2026-11-27T05:11:00Z'),
      },
      fallbackToLatest: true,
    });
    expect(clearedSession.mode).toBe('none');
    expect(clearedSession.active).toBeNull();

    // Stale deleted ID from an older state.vscdb falls back cleanly to workspace heuristic
    const staleDeleted = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: null,
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: 'convo-deleted-long-ago',
        explicitEmpty: false,
        updatedAtMs: Date.parse('2026-11-27T03:00:00Z'),
      },
      fallbackToLatest: true,
    });
    expect(staleDeleted.mode).toBe('auto-workspace');
    expect(staleDeleted.active?.id).toBe('convo-newer');

    // Manual pin still takes precedence over active IDE session
    const manualPin = await scanner.scan(['/Users/lmj/repos/home'], {
      pinnedConversationId: 'convo-older',
      activeWorkspaceSession: {
        kind: 'available',
        conversationId: 'convo-newer',
        explicitEmpty: false,
        updatedAtMs: Date.parse('2026-11-27T05:12:00Z'),
      },
      fallbackToLatest: true,
    });
    expect(manualPin.mode).toBe('pinned');
    expect(manualPin.active?.id).toBe('convo-older');
  });
});
