# Antigravity Context Meter

A lightweight VS Code / Antigravity IDE extension that displays live Antigravity conversation context usage directly in the status bar — e.g. `37.5k (4.0%)`.

## Features

- **Clean status bar readout**: Displays latest context window fill and percentage (`37.5k (4.0%)`) on the right side of the status bar with dynamic threshold styling (`<60%` default theme color, `60%–80%` warning yellow, `≥80%` high-contrast error red).
- **Accurate token accounting**: Reads local Antigravity `transcript.jsonl` files incrementally, computing real context fill (`input_tokens + cache_read_tokens`), excluding subagent threads, and showing `Compacted` right after a `CHECKPOINT` until the next model turn.
- **Zero-intrusion auto-tracking**: Reads the current window's active Antigravity session directly from VS Code workspace state (`state.vscdb`, read-only) so switching conversations in the sidebar updates the status bar immediately — with tiered workspace-path matching and global-latest fallback when running outside Antigravity IDE.
- **Rich tooltip & QuickPick controls**:
  - Hover to inspect tracking mode (`Auto · Active` / `Auto · Workspace` / `Auto · Latest` / `Pinned`), model & window limit, uncached vs. cached tokens and cache hit rate, last output tokens, turn/compaction counts, and last update time.
  - Click to pin a specific conversation for the current window session, return to `Auto`, refresh, open `transcript.jsonl`, or copy a compact summary.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `antigravityContextMeter.brainDir` | `~/.gemini/antigravity/brain` | Root directory containing Antigravity conversation folders |
| `antigravityContextMeter.defaultContextWindow` | `1000000` | Fallback context window size (tokens) for unrecognized models |
| `antigravityContextMeter.modelContextWindows` | `{}` | Exact model name or prefix overrides (e.g. `{"claude-": 200000}`) |
| `antigravityContextMeter.warningThreshold` | `60` | Percentage threshold for warning yellow styling |
| `antigravityContextMeter.dangerThreshold` | `80` | Percentage threshold for high-contrast error red styling |
| `antigravityContextMeter.fallbackToLatest` | `true` | Fall back to latest global top-level conversation when workspace has no match |
| `antigravityContextMeter.showIcon` | `false` | Show a leading icon during automatic tracking (`$(pin)` always shows when pinned) |

## Local Development & Installation

```bash
pnpm install
pnpm run check
./scripts/install-local.sh
```

Pass `--vscode` to `./scripts/install-local.sh` to install into standard VS Code (`code`) instead of Antigravity IDE.

## License

MIT
