import { describe, expect, it } from 'vitest';
import {
  createTranscriptParseState,
  extractOpenDocPaths,
  extractPromptPreview,
  feedTranscriptBuffer,
  parseTranscriptText,
} from '../src/transcriptParser.js';

describe('extractPromptPreview & extractOpenDocPaths', () => {
  it('extracts user request body and open document paths from USER_INPUT metadata', () => {
    const content = [
      '<USER_REQUEST>',
      '  Fix the status bar alignment',
      '  across themes  ',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'Active Document: /Users/lmj/repos/home/AGENTS.md (lines 1-10)',
      'Other open documents:',
      '- /Users/lmj/repos/home/docs/working-rules.md',
      '- /Users/lmj/repos/ftp-master/README.md',
      '</ADDITIONAL_METADATA>',
    ].join('\n');

    expect(extractPromptPreview(content)).toBe('Fix the status bar alignment across themes');
    expect(extractOpenDocPaths(content)).toEqual([
      '/Users/lmj/repos/home/AGENTS.md',
      '/Users/lmj/repos/home/docs/working-rules.md',
      '/Users/lmj/repos/ftp-master/README.md',
    ]);
  });

  it('truncates long prompts cleanly', () => {
    const longPrompt = `<USER_REQUEST>${'a'.repeat(120)}</USER_REQUEST>`;
    const preview = extractPromptPreview(longPrompt);
    expect(preview.length).toBeLessThanOrEqual(72);
    expect(preview.endsWith('…')).toBe(true);
  });
});

describe('parseTranscriptText & feedTranscriptBuffer', () => {
  it('classifies subagent transcripts as non-top-level immediately', () => {
    const subagentJsonl = [
      JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'You are a researcher' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 15_000,
        cache_read_tokens: 0,
        output_tokens: 300,
      }),
    ].join('\n');

    const state = parseTranscriptText(subagentJsonl);
    expect(state.isTopLevel).toBe(false);
    expect(state.latestUsage).toBeNull();
  });

  it('computes additive context fill, extracts quoted tool paths, and handles CHECKPOINT lifecycle', () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-27T04:21:07Z',
        content: '<USER_REQUEST>\nInspect project\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:21:08Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 17_718,
        cache_read_tokens: 0,
        output_tokens: 474,
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"/Users/lmj/repos/home/AGENTS.md"' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T04:21:15Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_364,
        cache_read_tokens: 17_719,
        output_tokens: 584,
      }),
      JSON.stringify({
        step_index: 20,
        type: 'CHECKPOINT',
        created_at: '2026-11-27T04:25:00Z',
        input_tokens: 10_000,
        cache_read_tokens: 504_000,
        output_tokens: 4_100,
      }),
    ];

    const state = createTranscriptParseState();
    feedTranscriptBuffer(state, Buffer.from(`${lines.join('\n')}\n`, 'utf8'));

    expect(state.isTopLevel).toBe(true);
    expect(state.firstPromptPreview).toBe('Inspect project');
    expect(Array.from(state.toolCallPaths)).toEqual(['/Users/lmj/repos/home/AGENTS.md']);
    expect(state.turnCount).toBe(2);
    expect(state.compactionCount).toBe(1);
    // Must stay compacted and NOT overwrite latestUsage with CHECKPOINT's 514k pre-compaction count
    expect(state.compactedAfterLatestUsage).toBe(true);
    expect(state.latestUsage?.totalContextTokens).toBe(23_083);

    // Next PLANNER_RESPONSE clears compacted flag and reports post-compaction usage
    const nextTurn = `${JSON.stringify({
      step_index: 21,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-27T04:25:10Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 21_400,
      cache_read_tokens: 0,
      output_tokens: 600,
    })}\n`;
    feedTranscriptBuffer(state, Buffer.from(nextTurn, 'utf8'));

    expect(state.compactedAfterLatestUsage).toBe(false);
    expect(state.turnCount).toBe(3);
    expect(state.latestUsage?.totalContextTokens).toBe(21_400);
    expect(state.latestUsage?.cacheReadTokens).toBe(0);
  });

  it('handles partial trailing writes across incremental chunks without losing data', () => {
    const line1 = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-11-27T04:21:07Z',
      content: '<USER_REQUEST>Hello</USER_REQUEST>',
    });
    const line2 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-27T04:21:09Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 12_000,
      cache_read_tokens: 25_500,
      output_tokens: 200,
    });

    const fullPayload = Buffer.from(`${line1}\n${line2}\n`, 'utf8');
    const splitPoint = Buffer.byteLength(`${line1}\n`, 'utf8') + 25;

    const state = createTranscriptParseState();
    const consumed1 = feedTranscriptBuffer(state, fullPayload.subarray(0, splitPoint));
    expect(consumed1).toBe(Buffer.byteLength(`${line1}\n`, 'utf8'));
    expect(state.turnCount).toBe(0);

    const consumed2 = feedTranscriptBuffer(state, fullPayload.subarray(consumed1));
    expect(consumed1 + consumed2).toBe(fullPayload.length);
    expect(state.turnCount).toBe(1);
    expect(state.latestUsage?.totalContextTokens).toBe(37_500);
  });
});
