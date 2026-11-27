# Antigravity Context Meter

VS Code / Antigravity IDE extension that displays live Antigravity conversation context usage (e.g. `37.5k (4.0%)`) in the status bar by reading local Antigravity conversation transcripts.

## Architecture

- `src/types.ts`: Domain types for parsed transcripts, conversations, tracking state, and configuration.
- `src/models.ts`: Built-in model context window lookup table and user override resolution (exact match, then longest prefix, then fallback default).
- `src/transcriptParser.ts`: Pure incremental JSONL parser for `transcript.jsonl`, top-level conversation detection (`lines[0].type === "USER_INPUT"`), prompt preview extraction, workspace path hint extraction, and `CHECKPOINT` compaction state handling.
- `src/brainScanner.ts`: Filesystem scanner with incremental per-conversation byte-offset caching, subagent `workspaceUris` loading, active-session selection (IDE workspace state first, tiered workspace heuristic fallback), and recent conversation indexing.
- `src/workspaceState.ts`: Read-only reader for the current window's VS Code `workspaceStorage/<hash>/state.vscdb` (`google.google-antigravity` -> `lastConversationId`) using built-in `node:sqlite` with `sqlite3` CLI fallback.
- `src/formatting.ts`: Token/percentage/relative-time formatting, status bar view-model generation, Markdown hover tooltip builder, and clipboard summary formatting.
- `src/watcher.ts`: Recursive/targeted `fs.watch` coordinator for brain transcripts and workspace `state.vscdb`, with debounce and lightweight fallback polling.
- `src/extension.ts`: VS Code extension entry point, `StatusBarItem` rendering, QuickPick conversation switcher/pinner, commands, and configuration listeners.

## Key Invariants

- **Additive token semantics**: In Antigravity `PLANNER_RESPONSE` entries, `input_tokens` is uncached input only. Real context window fill is `input_tokens + cache_read_tokens`.
- **Compaction honesty**: `CHECKPOINT` entries record the pre-compaction context fed into the summarizer. Never display `CHECKPOINT` token counts as current fill; show `Compacted` until a subsequent `PLANNER_RESPONSE` arrives.
- **Top-level only**: Only track conversations whose first transcript line is `type: "USER_INPUT"` (excludes subagent conversations starting with `SYSTEM_MESSAGE` or `EPHEMERAL_MESSAGE`).
- **Zero-intrusion data access**: Read local files only (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`, sibling `.system_generated/subagents/*.json`, and read-only access to the current window's VS Code `workspaceStorage/<hash>/state.vscdb` for `google.google-antigravity.lastConversationId`). Do not modify `~/.gemini/config/hooks.json` or probe internal IDE services.

## Commands

- Install dependencies: `pnpm install`
- Full verification: `pnpm run check` (`typecheck` + `vitest` + `esbuild`)
- Package `.vsix`: `pnpm run package`
- Build & install locally into Antigravity IDE: `./scripts/install-local.sh` (pass `--vscode` to install into VS Code instead)

## Workflow Notes

- Keep `main` clean and do feature work in a git worktree under `.claude/worktrees/<slug>`.
- Keep `engines.vscode` compatible with Antigravity IDE (`^1.100.0`).
