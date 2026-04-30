#!/bin/bash
# Install + enable the systemd user units for cc-channel supervisor & rotate.
#
# Reads env from `../cc-channel.env` (project-local, shared with launchd), and
# bakes its absolute path into each installed unit's `EnvironmentFile=` line.
#
# Run from this directory:  ./install.sh
#
# Prereqs (do these once, manually):
#   1. tmux installed:           sudo apt install tmux   (or dnf/pacman equivalent)
#   2. claude on PATH or pinned: see ../cc-channel.env
#   3. systemd user instance:
#      - native Linux: works out of the box
#      - WSL2:         requires `[boot] systemd=true` in /etc/wsl.conf, then
#                      `wsl --shutdown` from Windows and reopen
#      - any:          run once: `loginctl enable-linger $USER`
#                      so units run without an active login session
#   4. env file: `cp ../cc-channel.env.example ../cc-channel.env` and edit paths
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="$HOME/.config/systemd/user"
ENV_FILE="$(cd "$SRC_DIR/.." && pwd)/cc-channel.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: env file missing: $ENV_FILE"
  echo "  cp $(cd "$SRC_DIR/.." && pwd)/cc-channel.env.example $ENV_FILE  # then edit paths"
  exit 1
fi

# Read CC_PROJECT_OPS from the env file — systemd disallows variables in the
# first ExecStart= argument, so we bake the absolute path into the unit.
CC_PROJECT_OPS="$(grep -E '^CC_PROJECT_OPS=' "$ENV_FILE" | tail -n1 | cut -d= -f2-)"
if [ -z "$CC_PROJECT_OPS" ]; then
  echo "ERROR: CC_PROJECT_OPS not set in $ENV_FILE"
  exit 1
fi

mkdir -p "$DEST_DIR"

# Static units (no substitution needed)
for unit in cc-channel-supervisor.timer cc-channel-rotate.timer; do
  install -m 0644 "$SRC_DIR/$unit" "$DEST_DIR/$unit"
  echo "installed: $DEST_DIR/$unit"
done

# Service units — substitute placeholders with absolute paths.
# Use | as sed separator since the paths contain /.
for unit in cc-channel-supervisor.service cc-channel-rotate.service; do
  sed -e "s|__PROJECT_ENV_FILE__|$ENV_FILE|g" \
      -e "s|__CC_PROJECT_OPS__|$CC_PROJECT_OPS|g" \
      "$SRC_DIR/$unit" > "$DEST_DIR/$unit"
  chmod 0644 "$DEST_DIR/$unit"
  echo "installed (with env path baked in): $DEST_DIR/$unit"
done

systemctl --user daemon-reload
systemctl --user enable --now cc-channel-supervisor.timer
systemctl --user enable --now cc-channel-rotate.timer

echo
echo "Status:"
systemctl --user --no-pager list-timers cc-channel-supervisor.timer cc-channel-rotate.timer
echo
echo "After editing $ENV_FILE, re-run this script to refresh the units."
echo
echo "Logs:"
echo "  journalctl --user -u cc-channel-supervisor -f"
echo "  journalctl --user -u cc-channel-rotate -f"
