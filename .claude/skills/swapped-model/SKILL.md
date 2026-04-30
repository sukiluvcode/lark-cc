---
name: swapped-model
version: 1.0.0
description: "Swap the active Claude Code model in the running cc-channel tmux session by injecting `/model <name>` as keystrokes. Use when the user asks to switch model, change model, use opus/sonnet/haiku, or sets a specific model id. Argument: the model name or alias (e.g. opus, sonnet, haiku, claude-opus-4-7)."
metadata:
  requires:
    bins: ["tmux"]
---

# swapped-model (v1)

Switch the model the running channel session uses by injecting `/model <name>` into the `cc-channel` tmux session.

## Why a skill (not a tool call)

`/model` is a Claude Code **harness builtin**, not a model-side tool. It is processed by the local CLI, never reaches the model, and is intentionally blocked from being forwarded across the channel (see `CLAUDE.md` → "Slash-command routing" → harness-only list). The only way to trigger it from chat is to type the keystrokes into the running terminal — which is exactly what `tmux send-keys` does.

The same skill works on macOS and Linux; `tmux` is a standard Unix tool with identical CLI on both.

## Argument

A single token: the model alias or full id. Common values:

| Alias    | Full id                  |
|----------|--------------------------|
| `opus`   | `claude-opus-4-7`        |
| `sonnet` | `claude-sonnet-4-6`      |
| `haiku`  | `claude-haiku-4-5-20251001` |

Pass whatever the user said verbatim — `/model` accepts both aliases and full ids.

## Procedure

1. **Resolve the target.** Take the argument as-is. If empty, reply asking which model to switch to and stop.
2. **Verify the session exists:**
   ```bash
   tmux has-session -t cc-channel 2>/dev/null
   ```
   If it returns non-zero, reply that the channel session isn't running and stop — there's nothing to swap into.
3. **Inject the slash command:**
   ```bash
   tmux send-keys -t cc-channel "/model <name>" Enter
   ```
   Replace `<name>` with the resolved argument. Quote if it contains spaces.
4. **Confirm via `reply`** with a one-line acknowledgement, e.g. *"Queued model switch to opus — it'll take effect on the next turn."*

## Notes / gotchas

- The skill runs **inside** the same tmux session it's targeting. `send-keys` queues the slash command into the session's input buffer; the harness picks it up after the current turn (this skill's reply) finishes. That's expected — there is no race.
- Don't try to call `/model` via the `Skill`, `Bash`, or `mcp__feishu__reply` tool directly — only keystrokes into the terminal trigger the harness builtin.
- If `tmux` is missing on a Linux host: `apt install tmux` / `dnf install tmux` / `pacman -S tmux` depending on distro. The supervisor scripts under `ops/` already assume tmux is on `PATH`.
- The session name `cc-channel` is hardcoded in `ops/cc-channel-start.sh`. If that ever changes, update this skill's `tmux -t` target to match.
