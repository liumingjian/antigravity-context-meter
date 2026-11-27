import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_STATE_KEY,
  parseAntigravityStateJson,
  resolveWorkspaceStateDbPath,
  WorkspaceStateReader,
} from '../src/workspaceState.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-ws-state-'));
  tempDirs.push(dir);
  return dir;
}

async function writeStateDb(dbPath: string, entries: Record<string, string>): Promise<void> {
  const modName = 'node:sqlite';
  const { DatabaseSync } = (await import(modName)) as {
    DatabaseSync: new (file: string) => {
      exec(sql: string): void;
      prepare(sql: string): { run(...params: unknown[]): void };
      close(): void;
    };
  };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);');
    const stmt = db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(entries)) {
      stmt.run(key, value);
    }
  } finally {
    db.close();
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('workspaceState helpers', () => {
  it('resolves workspace state.vscdb next to extension storageUri', () => {
    expect(resolveWorkspaceStateDbPath(undefined)).toBeNull();
    expect(resolveWorkspaceStateDbPath('')).toBeNull();
    expect(
      resolveWorkspaceStateDbPath(
        '/Users/test/Library/Application Support/Antigravity IDE/User/workspaceStorage/abc123/liumingjian.antigravity-context-meter',
      ),
    ).toBe(
      '/Users/test/Library/Application Support/Antigravity IDE/User/workspaceStorage/abc123/state.vscdb',
    );
  });

  it('parses google.google-antigravity state payloads cleanly', () => {
    expect(parseAntigravityStateJson('{"lastConversationId":"conv-123"}')).toEqual({
      conversationId: 'conv-123',
      hasLastConversationField: true,
    });
    expect(parseAntigravityStateJson('{"lastConversationId":""}')).toEqual({
      conversationId: null,
      hasLastConversationField: true,
    });
    expect(parseAntigravityStateJson('{"lastConversationId":null}')).toEqual({
      conversationId: null,
      hasLastConversationField: true,
    });
    expect(parseAntigravityStateJson('{}')).toEqual({
      conversationId: null,
      hasLastConversationField: false,
    });
    expect(parseAntigravityStateJson('not-json')).toBeNull();
  });
});

describe('WorkspaceStateReader', () => {
  it('tracks active conversation switches and explicit clears in state.vscdb', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'state.vscdb');

    const reader = new WorkspaceStateReader(dbPath);
    expect(await reader.read()).toEqual({ kind: 'unavailable' });

    // Initial empty object (never had a conversation yet)
    await writeStateDb(dbPath, {
      [ANTIGRAVITY_STATE_KEY]: JSON.stringify({}),
    });
    const initial = await reader.read();
    expect(initial.kind).toBe('available');
    if (initial.kind === 'available') {
      expect(initial.conversationId).toBeNull();
      expect(initial.explicitEmpty).toBe(false);
    }

    // Switch to conversation A
    await writeStateDb(dbPath, {
      [ANTIGRAVITY_STATE_KEY]: JSON.stringify({ lastConversationId: 'convo-aaa' }),
    });
    // Advance mtime explicitly so fast filesystem tests do not collide within the same tick
    const t1 = new Date(Date.now() + 2_000);
    await fs.utimes(dbPath, t1, t1);

    const stateA = await reader.read();
    expect(stateA.kind).toBe('available');
    if (stateA.kind === 'available') {
      expect(stateA.conversationId).toBe('convo-aaa');
      expect(stateA.explicitEmpty).toBe(false);
    }

    // Switch to conversation B
    await writeStateDb(dbPath, {
      [ANTIGRAVITY_STATE_KEY]: JSON.stringify({ lastConversationId: 'convo-bbb' }),
    });
    const t2 = new Date(Date.now() + 4_000);
    await fs.utimes(dbPath, t2, t2);

    const stateB = await reader.read();
    expect(stateB.kind).toBe('available');
    if (stateB.kind === 'available') {
      expect(stateB.conversationId).toBe('convo-bbb');
      expect(stateB.explicitEmpty).toBe(false);
    }

    // Clearing lastConversationId after previously observing one signals explicitEmpty
    await writeStateDb(dbPath, {
      [ANTIGRAVITY_STATE_KEY]: JSON.stringify({}),
    });
    const t3 = new Date(Date.now() + 6_000);
    await fs.utimes(dbPath, t3, t3);

    const cleared = await reader.read();
    expect(cleared.kind).toBe('available');
    if (cleared.kind === 'available') {
      expect(cleared.conversationId).toBeNull();
      expect(cleared.explicitEmpty).toBe(true);
    }
  });

  it('returns error instead of throwing on a corrupted database file', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'state.vscdb');
    await fs.writeFile(dbPath, 'not a valid sqlite database', 'utf8');

    const reader = new WorkspaceStateReader(dbPath);
    expect(await reader.read()).toEqual({ kind: 'error' });
  });
});
