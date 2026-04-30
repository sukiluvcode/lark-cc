#!/bin/bash
# Stop the cc-channel: kill the tmux session and disable the supervisor so it
# doesn't immediately re-spawn one. Cross-platform (macOS launchd, Linux/WSL
# systemd user, cron fallback).
#
# Flags:
#   --keep-supervisor   only kill the tmux session; leave supervisor running
#                       (it will bring the session back on its next poll)
#   --quiet             suppress the "running" banner and tip lines
#
# Env (same as start/rotate):
#   CC_TMUX_SESSION  (default: cc-channel)
#   CC_EXTRA_PATH    extra dirs prepended to PATH
set -euo pipefail

KEEP_SUPERVISOR=0
QUIET=0
for arg in "$@"; do
  case "$arg" in
    --keep-supervisor) KEEP_SUPERVISOR=1 ;;
    --quiet)           QUIET=1 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "[cc-stop] unknown arg: $arg" >&2
      exit 2
      ;;
  esac
done

log() { [ "$QUIET" = "1" ] || echo "[cc-stop $(date)] $*"; }

TMUX_SESSION="${CC_TMUX_SESSION:-cc-channel}"

if [ -n "${CC_EXTRA_PATH:-}" ]; then
  export PATH="$CC_EXTRA_PATH:$PATH"
fi

# 1. Disable the supervisor (unless --keep-supervisor) so it won't immediately
#    re-spawn the session after we kill it below.
if [ "$KEEP_SUPERVISOR" = "0" ]; then
  case "$(uname -s)" in
    Darwin)
      PLIST="$HOME/Library/LaunchAgents/com.cc.channel-supervisor.plist"
      if [ -f "$PLIST" ]; then
        # bootout fails harmlessly if the job isn't currently loaded
        launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
        log "booted out launchd job: com.cc.channel-supervisor"
      else
        log "no installed launchd plist at $PLIST (skipping)"
      fi
      ;;
    Linux)
      if command -v systemctl >/dev/null 2>&1 \
         && systemctl --user list-unit-files cc-channel-supervisor.timer >/dev/null 2>&1 \
         && systemctl --user is-enabled cc-channel-supervisor.timer >/dev/null 2>&1; then
        systemctl --user stop cc-channel-supervisor.timer cc-channel-supervisor.service 2>/dev/null || true
        log "stopped systemd timer + service: cc-channel-supervisor"
        log "to re-enable: systemctl --user start cc-channel-supervisor.timer"
      else
        log "no systemd user supervisor found — if running via cron, comment out the */5 line in your crontab or it will re-spawn the session"
      fi
      ;;
    *)
      log "unknown OS $(uname -s); only stopping tmux session"
      ;;
  esac
fi

# 2. Kill the running tmux session.
if ! command -v tmux >/dev/null 2>&1; then
  log "ERROR: tmux not found. Install tmux or extend PATH via CC_EXTRA_PATH." >&2
  exit 1
fi

if tmux has-session -t "$TMUX_SESSION" 2>/dev/null; then
  tmux kill-session -t "$TMUX_SESSION"
  log "killed tmux session '$TMUX_SESSION'"
else
  log "no tmux session '$TMUX_SESSION' running"
fi

if [ "$QUIET" = "0" ]; then
  cat <<EOF

To restart:
  macOS    launchctl bootstrap gui/\$(id -u) ~/Library/LaunchAgents/com.cc.channel-supervisor.plist
  Linux    systemctl --user start cc-channel-supervisor.timer
  manual   $(dirname "$0")/cc-channel-start.sh
EOF
fi
