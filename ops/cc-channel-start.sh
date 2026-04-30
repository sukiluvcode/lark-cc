#!/bin/bash
set -euo pipefail

# === Runtime-tunable env vars (set via systemd EnvironmentFile, launchd
#     EnvironmentVariables, crontab, or shell export) =========================
#
#   CC_PROJECT_DIR      project root containing .mcp.json
#                       default: parent dir of this script
#   CC_CLAUDE_BIN       absolute path to `claude` binary
#                       default: first `claude` resolvable on PATH
#   CC_TMUX_SESSION     tmux session name
#                       default: cc-channel
#   CC_CHANNEL_ARG      arg for --dangerously-load-development-channels
#                       default: server:feishu
#   CC_EXTRA_PATH       extra dirs prepended to PATH so tmux/claude/node are
#                       findable under the supervisor's minimal env
#                       default: empty
#   CC_SKIP_PERMISSIONS "1" to add --dangerously-skip-permissions
#                       default: 0
#   CC_WARN_DELAY       seconds before auto-confirming the dev-channel warning
#                       default: 4
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${CC_PROJECT_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
TMUX_SESSION="${CC_TMUX_SESSION:-cc-channel}"
CHANNEL_ARG="${CC_CHANNEL_ARG:-server:feishu}"
SKIP_PERMS="${CC_SKIP_PERMISSIONS:-0}"
WARN_DELAY="${CC_WARN_DELAY:-4}"

if [ -n "${CC_EXTRA_PATH:-}" ]; then
  export PATH="$CC_EXTRA_PATH:$PATH"
fi

CLAUDE_BIN="${CC_CLAUDE_BIN:-$(command -v claude || true)}"
if [ -z "$CLAUDE_BIN" ] || [ ! -x "$CLAUDE_BIN" ]; then
  echo "[cc-channel $(date)] ERROR: claude binary not found. Set CC_CLAUDE_BIN or extend PATH via CC_EXTRA_PATH." >&2
  exit 1
fi

if ! command -v tmux >/dev/null 2>&1; then
  echo "[cc-channel $(date)] ERROR: tmux not found. Install tmux or extend PATH via CC_EXTRA_PATH." >&2
  exit 1
fi

if tmux has-session -t "$TMUX_SESSION" 2>/dev/null; then
  echo "[cc-channel $(date)] session '$TMUX_SESSION' already running"
  exit 0
fi

CLAUDE_ARGS=(--dangerously-load-development-channels "$CHANNEL_ARG")
if [ "$SKIP_PERMS" = "1" ]; then
  CLAUDE_ARGS=(--dangerously-skip-permissions "${CLAUDE_ARGS[@]}")
fi

cd "$PROJECT_DIR"
tmux new-session -d -s "$TMUX_SESSION" -x 220 -y 50 "$CLAUDE_BIN" "${CLAUDE_ARGS[@]}"
echo "[cc-channel $(date)] started session '$TMUX_SESSION' in $PROJECT_DIR (attach: tmux attach -t $TMUX_SESSION)"

# --dangerously-load-development-channels shows an interactive warning every
# launch ("1. I am using this for local development / 2. Exit"). Auto-confirm
# option 1 so the supervisor's unattended restart loop never gets stuck.
sleep "$WARN_DELAY"
tmux send-keys -t "$TMUX_SESSION" "1" Enter
echo "[cc-channel $(date)] dismissed development-channels warning"
