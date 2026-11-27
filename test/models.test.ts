import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTEXT_WINDOW, resolveContextWindow } from '../src/models.js';

describe('resolveContextWindow', () => {
  it('resolves built-in Gemini, Claude, and OpenAI models by prefix', () => {
    expect(resolveContextWindow('gemini-4-neon-xhigh')).toBe(1_000_000);
    expect(resolveContextWindow('gemini-4-neon-high')).toBe(1_000_000);
    expect(resolveContextWindow('gemini-1.5-pro-latest')).toBe(2_000_000);
    expect(resolveContextWindow('gemini-1.5-flash')).toBe(1_000_000);
    expect(resolveContextWindow('claude-sonnet-4-6')).toBe(200_000);
    expect(resolveContextWindow('gpt-4o-mini')).toBe(128_000);
    expect(resolveContextWindow('gpt-4.1')).toBe(1_000_000);
  });

  it('prefers exact and longest-prefix user overrides over built-in defaults', () => {
    const overrides = {
      'gemini-4': 500_000,
      'gemini-4-neon-xhigh': 1_500_000,
      'claude-': 1_000_000,
    };

    expect(resolveContextWindow('gemini-4-neon-xhigh', overrides)).toBe(1_500_000);
    expect(resolveContextWindow('gemini-4-neon-high', overrides)).toBe(500_000);
    expect(resolveContextWindow('CLAUDE-OPUS-4', overrides)).toBe(1_000_000);
  });

  it('ignores invalid overrides and falls back to defaultContextWindow', () => {
    const overrides = {
      'custom-model': 0,
      'bad-model': -500,
      'nan-model': Number.NaN,
    };

    expect(resolveContextWindow('custom-model', overrides, 256_000)).toBe(256_000);
    expect(resolveContextWindow('unknown-model', overrides, 0)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(resolveContextWindow('', overrides, 512_000)).toBe(512_000);
  });
});
