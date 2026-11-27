export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

export const BUILTIN_MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  'gemini-4': 1_000_000,
  'gemini-3': 1_000_000,
  'gemini-2.5': 1_000_000,
  'gemini-2.0': 1_000_000,
  'gemini-1.5-pro': 2_000_000,
  'gemini-1.5': 1_000_000,
  'gemini-': 1_000_000,
  'claude-opus-4': 200_000,
  'claude-sonnet-4': 200_000,
  'claude-haiku-4': 200_000,
  'claude-3': 200_000,
  'claude-': 200_000,
  'gpt-5': 400_000,
  'gpt-4.1': 1_000_000,
  'gpt-4o': 128_000,
  'o3': 200_000,
  'o4': 200_000,
};

function isValidTokenLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1_000;
}

function lookupInMap(modelLower: string, table: Record<string, number>): number | null {
  let bestPrefixLength = -1;
  let bestPrefixValue: number | null = null;

  for (const [rawKey, rawValue] of Object.entries(table)) {
    if (!isValidTokenLimit(rawValue)) {
      continue;
    }
    const keyLower = rawKey.trim().toLowerCase();
    if (!keyLower) {
      continue;
    }
    if (modelLower === keyLower) {
      return rawValue;
    }
    if (modelLower.startsWith(keyLower) && keyLower.length > bestPrefixLength) {
      bestPrefixLength = keyLower.length;
      bestPrefixValue = rawValue;
    }
  }

  return bestPrefixValue;
}

export function resolveContextWindow(
  model: string,
  overrides: Record<string, number> = {},
  fallbackDefault: number = DEFAULT_CONTEXT_WINDOW,
): number {
  const modelLower = model.trim().toLowerCase();
  if (modelLower) {
    const overrideMatch = lookupInMap(modelLower, overrides);
    if (overrideMatch !== null) {
      return overrideMatch;
    }

    const builtinMatch = lookupInMap(modelLower, BUILTIN_MODEL_CONTEXT_WINDOWS);
    if (builtinMatch !== null) {
      return builtinMatch;
    }
  }

  return isValidTokenLimit(fallbackDefault) ? fallbackDefault : DEFAULT_CONTEXT_WINDOW;
}
