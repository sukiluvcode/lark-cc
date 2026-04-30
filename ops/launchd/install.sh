#!/bin/bash
# Install + load the launchd LaunchAgents for cc-channel supervisor & rotate.
#
# Reads env from ../cc-channel.env (single project-local env file shared with
# the Linux/WSL systemd units). The plists themselves carry no host paths in
# the repo — placeholders are sed-substituted at install time and runtime vars
# are sourced from the env file by /bin/bash -c at exec.
#
# Run from this directory:  ./install.sh
#
# Prereqs:
#   1. tmux installed:                brew install tmux
#   2. claude on PATH or pinned:      see ../cc-channel.env
#   3. Env file:                      cp ../cc-channel.env.example \
#                                        ../cc-channel.env
#                                     (edit the absolute paths inside)
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$(cd "$SRC_DIR/.." && pwd)/cc-channel.env"
LA_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs"
DOMAIN="gui/$(id -u)"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: env file missing: $ENV_FILE" >&2
  echo "  cp $(cd "$SRC_DIR/.." && pwd)/cc-channel.env.example $ENV_FILE  # then edit paths" >&2
  exit 1
fi

mkdir -p "$LA_DIR" "$LOG_DIR"

for label in com.cc.channel-supervisor com.cc.channel-rotate; do
  template="$SRC_DIR/${label}.plist.template"
  installed="$LA_DIR/${label}.plist"

  # bootout if currently loaded so the new plist can be bootstrapped.
  if launchctl print "$DOMAIN/$label" >/dev/null 2>&1; then
    launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
    echo "booted out: $label"
  fi

  # Substitute placeholders. Use | as sed separator since paths contain /.
  sed \
    -e "s|__ENV_FILE__|$ENV_FILE|g" \
    -e "s|__LOG_DIR__|$LOG_DIR|g" \
    "$template" > "$installed"
  chmod 0644 "$installed"
  echo "installed: $installed"

  launchctl bootstrap "$DOMAIN" "$installed"
  echo "bootstrapped: $label"
done

echo
echo "Status:"
launchctl list | awk 'NR==1 || /com\.cc\./'
echo
echo "After editing $ENV_FILE, re-run this script to refresh."
echo "Logs:"
echo "  tail -f $LOG_DIR/cc-channel-supervisor.log"
echo "  tail -f $LOG_DIR/cc-channel-rotate.log"
