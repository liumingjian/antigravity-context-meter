#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TARGET="antigravity"
if [[ "${1:-}" == "--vscode" ]]; then
  TARGET="vscode"
fi

resolve_cli() {
  if [[ "$TARGET" == "vscode" ]]; then
    if command -v code >/dev/null 2>&1; then
      echo "code"
      return 0
    fi
    echo "Error: 'code' CLI not found on PATH." >&2
    return 1
  fi

  local candidates=(
    "/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide"
    "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"
  )
  for bin in "${candidates[@]}"; do
    if [[ -x "$bin" ]]; then
      echo "$bin"
      return 0
    fi
  done

  for cmd in antigravity-ide antigravity; do
    if command -v "$cmd" >/dev/null 2>&1; then
      command -v "$cmd"
      return 0
    fi
  done

  echo "Error: Antigravity IDE CLI not found. Pass --vscode to install into VS Code instead." >&2
  return 1
}

IDE_CLI="$(resolve_cli)"

rm -f ./*.vsix
pnpm run package

VSIX_FILE="$(ls -1t ./*.vsix | head -n 1)"
if [[ -z "$VSIX_FILE" || ! -f "$VSIX_FILE" ]]; then
  echo "Error: Failed to locate generated .vsix package." >&2
  exit 1
fi

echo "Installing $VSIX_FILE using $IDE_CLI..."
"$IDE_CLI" --install-extension "$VSIX_FILE" --force
echo "Done. Reload your IDE window if the extension was already running."
