#!/bin/bash
set -euo pipefail

# === Runtime-tunable env vars =================================================
#   CC_TMUX_SESSION         tmux session name              default: cc-channel
#   CC_EXTRA_PATH           extra dirs prepended to PATH   default: empty
#   CC_ROTATE_SUMMARY_WAIT  secs between summary and /clear default: 120
#   CC_ROTATE_SKIP_SUMMARY  "1" → just /clear, no summary   default: 0
# ==============================================================================

TMUX_SESSION="${CC_TMUX_SESSION:-cc-channel}"
SUMMARY_WAIT="${CC_ROTATE_SUMMARY_WAIT:-120}"
SKIP_SUMMARY="${CC_ROTATE_SKIP_SUMMARY:-0}"

if [ -n "${CC_EXTRA_PATH:-}" ]; then
  export PATH="$CC_EXTRA_PATH:$PATH"
fi

if ! command -v tmux >/dev/null 2>&1; then
  echo "[cc-rotate $(date)] ERROR: tmux not found. Install tmux or extend PATH via CC_EXTRA_PATH." >&2
  exit 1
fi

if ! tmux has-session -t "$TMUX_SESSION" 2>/dev/null; then
  echo "[cc-rotate $(date)] no session '$TMUX_SESSION'; nothing to do"
  exit 0
fi

if [ "$SKIP_SUMMARY" != "1" ]; then
  echo "[cc-rotate $(date)] requesting summary"
  tmux send-keys -t "$TMUX_SESSION" \
    "Before I clear context: review this session and persist any durable, non-obvious facts (user prefs, project decisions, references, feedback) using your auto-memory protocol. Skip ephemeral task state. Reply briefly when done." \
    Enter
  sleep "$SUMMARY_WAIT"
fi

echo "[cc-rotate $(date)] sending /clear"
tmux send-keys -t "$TMUX_SESSION" "/clear" Enter
echo "[cc-rotate $(date)] done"
