import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_STATE_KEY = 'google.google-antigravity';

export type WorkspaceActiveSessionState =
  | {
      kind: 'available';
      conversationId: string | null;
      explicitEmpty: boolean;
      updatedAtMs: number;
    }
  | { kind: 'unavailable' }
  | { kind: 'error' };

export interface ParsedAntigravityState {
  conversationId: string | null;
  hasLastConversationField: boolean;
}

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabaseLike;
}

type SqliteReadResult =
  | { status: 'ok'; value: string | null }
  | { status: 'unavailable' }
  | { status: 'error' };

let cachedNodeSqlite: NodeSqliteModuleLike | null | undefined;

async function loadNodeSqlite(): Promise<NodeSqliteModuleLike | null> {
  if (cachedNodeSqlite !== undefined) {
    return cachedNodeSqlite;
  }
  try {
    // Dynamic specifier avoids bundling issues and keeps compilation independent of sqlite typings.
    const moduleName = 'node:sqlite';
    const loaded = (await import(moduleName)) as Partial<NodeSqliteModuleLike>;
    cachedNodeSqlite =
      typeof loaded.DatabaseSync === 'function' ? (loaded as NodeSqliteModuleLike) : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

export function resolveWorkspaceStateDbPath(storageFsPath: string | undefined): string | null {
  if (!storageFsPath || !storageFsPath.trim()) {
    return null;
  }
  const resolved = path.resolve(storageFsPath);
  const parentDir = path.dirname(resolved);
  if (!parentDir || parentDir === resolved) {
    return null;
  }
  return path.join(parentDir, 'state.vscdb');
}

export function parseAntigravityStateJson(raw: string): ParsedAntigravityState | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const hasLastConversationField = Object.prototype.hasOwnProperty.call(
      obj,
      'lastConversationId',
    );
    const rawId = obj.lastConversationId;
    const conversationId =
      typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;
    return {
      conversationId,
      hasLastConversationField,
    };
  } catch {
    return null;
  }
}

function decodeSqliteValue(value: unknown): string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8');
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('utf8');
  }
  return null;
}

async function readViaNodeSqlite(
  sqlite: NodeSqliteModuleLike,
  dbPath: string,
  key: string,
): Promise<SqliteReadResult> {
  let db: SqliteDatabaseLike | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 200;');
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ? LIMIT 1').get(key);
    if (!row || row.value === undefined || row.value === null) {
      return { status: 'ok', value: null };
    }
    return { status: 'ok', value: decodeSqliteValue(row.value) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('no such table')) {
      return { status: 'unavailable' };
    }
    return { status: 'error' };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only handle
      }
    }
  }
}

async function readViaSqliteCli(dbPath: string, key: string): Promise<SqliteReadResult> {
  const escapedKey = key.replace(/'/g, "''");
  const sql = `SELECT CAST(value AS TEXT) FROM ItemTable WHERE key = '${escapedKey}' LIMIT 1;`;
  try {
    const { stdout } = await execFileAsync(
      'sqlite3',
      ['-readonly', '-cmd', '.timeout 200', dbPath, sql],
      {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: 2_000,
      },
    );
    const trimmed = stdout.trim();
    return { status: 'ok', value: trimmed ? trimmed : null };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') {
      return { status: 'unavailable' };
    }
    if (typeof err.stderr === 'string' && err.stderr.includes('no such table')) {
      return { status: 'unavailable' };
    }
    return { status: 'error' };
  }
}

export async function readItemTableValue(dbPath: string, key: string): Promise<SqliteReadResult> {
  const sqlite = await loadNodeSqlite();
  if (sqlite) {
    return readViaNodeSqlite(sqlite, dbPath, key);
  }
  return readViaSqliteCli(dbPath, key);
}

interface StatFingerprint {
  key: string;
  updatedAtMs: number;
}

async function computeDbFingerprint(dbPath: string): Promise<StatFingerprint | null> {
  let dbStat;
  try {
    dbStat = await fs.stat(dbPath);
    if (!dbStat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  let walKey = 'none';
  let updatedAtMs = dbStat.mtimeMs;
  try {
    const walStat = await fs.stat(`${dbPath}-wal`);
    if (walStat.isFile()) {
      walKey = `${walStat.mtimeMs}:${walStat.size}`;
      updatedAtMs = Math.max(updatedAtMs, walStat.mtimeMs);
    }
  } catch {
    // Most VS Code state.vscdb files use rollback journal mode and have no -wal file
  }

  return {
    key: `${dbStat.mtimeMs}:${dbStat.ctimeMs}:${dbStat.size}|${walKey}`,
    updatedAtMs,
  };
}

export class WorkspaceStateReader {
  private readonly dbPath: string | null;
  private lastFingerprint: string | null = null;
  private lastResult: WorkspaceActiveSessionState = { kind: 'unavailable' };
  private hadConversationId = false;

  constructor(dbPath: string | null) {
    this.dbPath = dbPath;
  }

  getDbPath(): string | null {
    return this.dbPath;
  }

  clearCache(): void {
    this.lastFingerprint = null;
  }

  async read(): Promise<WorkspaceActiveSessionState> {
    if (!this.dbPath) {
      return { kind: 'unavailable' };
    }

    const fingerprint = await computeDbFingerprint(this.dbPath);
    if (!fingerprint) {
      this.lastFingerprint = null;
      this.lastResult = { kind: 'unavailable' };
      return this.lastResult;
    }

    if (this.lastFingerprint === fingerprint.key && this.lastResult.kind !== 'error') {
      return this.lastResult;
    }

    const queryResult = await readItemTableValue(this.dbPath, ANTIGRAVITY_STATE_KEY);
    if (queryResult.status === 'error') {
      return { kind: 'error' };
    }
    if (queryResult.status === 'unavailable' || queryResult.value === null) {
      this.lastFingerprint = fingerprint.key;
      this.lastResult = { kind: 'unavailable' };
      return this.lastResult;
    }

    const parsed = parseAntigravityStateJson(queryResult.value);
    if (!parsed) {
      this.lastFingerprint = fingerprint.key;
      this.lastResult = { kind: 'unavailable' };
      return this.lastResult;
    }

    if (parsed.conversationId) {
      this.hadConversationId = true;
    }

    const explicitEmpty =
      parsed.conversationId === null && (parsed.hasLastConversationField || this.hadConversationId);

    this.lastFingerprint = fingerprint.key;
    this.lastResult = {
      kind: 'available',
      conversationId: parsed.conversationId,
      explicitEmpty,
      updatedAtMs: fingerprint.updatedAtMs,
    };
    return this.lastResult;
  }
}
