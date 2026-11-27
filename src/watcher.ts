import * as fs from 'node:fs';
import * as path from 'node:path';

export interface BrainWatcherOptions {
  debounceMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

function isRelevantFilename(filename: string | Buffer | null): boolean {
  if (!filename) {
    return true;
  }
  const normalized = filename.toString().replace(/\\/g, '/');
  if (
    normalized.includes('tempmediaStorage') ||
    normalized.endsWith('.png') ||
    normalized.endsWith('.jpg') ||
    normalized.endsWith('.jpeg') ||
    normalized.endsWith('.webp') ||
    normalized.endsWith('.mp4')
  ) {
    return false;
  }
  return true;
}

function isRelevantStateDbFilename(filename: string | Buffer | null, dbBasename: string): boolean {
  if (!filename) {
    return true;
  }
  const base = path.basename(filename.toString());
  return (
    base === dbBasename ||
    base === `${dbBasename}-wal` ||
    base === `${dbBasename}-journal` ||
    base === `${dbBasename}-shm`
  );
}

export class BrainWatcher {
  private brainDir: string;
  private readonly onChange: () => void;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;

  private rootWatcher: fs.FSWatcher | null = null;
  private activeLogWatcher: fs.FSWatcher | null = null;
  private activeLogDir: string | null = null;
  private stateDbWatcher: fs.FSWatcher | null = null;
  private stateDbPath: string | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(brainDir: string, onChange: () => void, options: BrainWatcherOptions = {}) {
    this.brainDir = brainDir;
    this.onChange = onChange;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  start(): void {
    if (this.disposed) {
      return;
    }
    this.attachRootWatcher();
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.disposed) {
          return;
        }
        if (!this.rootWatcher) {
          this.attachRootWatcher();
        }
        if (this.stateDbPath && !this.stateDbWatcher) {
          this.attachStateDbWatcher();
        }
        this.onChange();
      }, this.pollIntervalMs);
    }
  }

  updateBrainDir(newBrainDir: string): void {
    if (newBrainDir === this.brainDir) {
      return;
    }
    this.brainDir = newBrainDir;
    this.closeRootWatcher();
    this.closeActiveLogWatcher();
    if (!this.disposed) {
      this.attachRootWatcher();
    }
  }

  watchActiveTranscript(transcriptPath: string | null): void {
    if (this.disposed) {
      return;
    }
    const targetDir = transcriptPath ? path.dirname(transcriptPath) : null;
    if (targetDir === this.activeLogDir && this.activeLogWatcher) {
      return;
    }
    this.closeActiveLogWatcher();
    this.activeLogDir = targetDir;
    if (!targetDir) {
      return;
    }
    try {
      this.activeLogWatcher = fs.watch(targetDir, (_eventType, filename) => {
        if (isRelevantFilename(filename)) {
          this.scheduleChange();
        }
      });
      this.activeLogWatcher.on('error', () => {
        this.closeActiveLogWatcher();
      });
    } catch {
      this.activeLogWatcher = null;
    }
  }

  watchWorkspaceState(stateDbPath: string | null): void {
    if (this.disposed) {
      return;
    }
    if (stateDbPath === this.stateDbPath && this.stateDbWatcher) {
      return;
    }
    this.closeStateDbWatcher();
    this.stateDbPath = stateDbPath;
    if (stateDbPath) {
      this.attachStateDbWatcher();
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeRootWatcher();
    this.closeActiveLogWatcher();
    this.closeStateDbWatcher();
  }

  private scheduleChange(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.disposed) {
        this.onChange();
      }
    }, this.debounceMs);
  }

  private attachRootWatcher(): void {
    this.closeRootWatcher();
    if (!fs.existsSync(this.brainDir)) {
      return;
    }
    const useRecursive = process.platform === 'darwin' || process.platform === 'win32';
    try {
      this.rootWatcher = fs.watch(
        this.brainDir,
        { recursive: useRecursive },
        (_eventType, filename) => {
          if (isRelevantFilename(filename)) {
            this.scheduleChange();
          }
        },
      );
      this.rootWatcher.on('error', () => {
        this.closeRootWatcher();
      });
    } catch {
      if (useRecursive) {
        try {
          this.rootWatcher = fs.watch(this.brainDir, (_eventType, filename) => {
            if (isRelevantFilename(filename)) {
              this.scheduleChange();
            }
          });
          this.rootWatcher.on('error', () => {
            this.closeRootWatcher();
          });
        } catch {
          this.rootWatcher = null;
        }
      } else {
        this.rootWatcher = null;
      }
    }
  }

  private closeRootWatcher(): void {
    if (this.rootWatcher) {
      try {
        this.rootWatcher.close();
      } catch {
        // Ignore watcher close errors
      }
      this.rootWatcher = null;
    }
  }

  private closeActiveLogWatcher(): void {
    if (this.activeLogWatcher) {
      try {
        this.activeLogWatcher.close();
      } catch {
        // Ignore watcher close errors
      }
      this.activeLogWatcher = null;
    }
    this.activeLogDir = null;
  }

  private attachStateDbWatcher(): void {
    this.closeStateDbWatcher();
    if (!this.stateDbPath) {
      return;
    }
    const targetDir = path.dirname(this.stateDbPath);
    const dbBasename = path.basename(this.stateDbPath);
    if (!fs.existsSync(targetDir)) {
      return;
    }
    try {
      this.stateDbWatcher = fs.watch(targetDir, (_eventType, filename) => {
        if (isRelevantStateDbFilename(filename, dbBasename)) {
          this.scheduleChange();
        }
      });
      this.stateDbWatcher.on('error', () => {
        this.closeStateDbWatcher();
      });
    } catch {
      this.stateDbWatcher = null;
    }
  }

  private closeStateDbWatcher(): void {
    if (this.stateDbWatcher) {
      try {
        this.stateDbWatcher.close();
      } catch {
        // Ignore watcher close errors
      }
      this.stateDbWatcher = null;
    }
  }
}
