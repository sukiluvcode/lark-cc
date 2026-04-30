---
name: ClaudeConnectFeishuTest
description: Test folder for trying Claude Connect integration with Feishu
---

# ClaudeConnectFeishuTest

Wires Claude Code into Feishu (Lark) IM as a bot named **Cc**. See [CLAUDE.md](./CLAUDE.md) for architecture and message-flow details.

## Launch

From this project directory:

```bash
claude --dangerously-load-development-channels server:feishu
```

The `--dangerously-load-development-channels` flag opts into the experimental `claude/channel` + `claude/channel/permission` capabilities exposed by `~/.claude/channels/feishu/channel.mjs`. Without it, the channel notifications are ignored.

Prerequisites:

- `lark-cli` installed and authenticated as a bot: `lark-cli auth login --as bot`
- `node` available on `PATH` (the MCP server is `node ~/.claude/channels/feishu/channel.mjs`, registered in `.mcp.json` with an absolute path so any project that includes this `.mcp.json` can use the shared channel)
- Your Feishu open_id added to `FEISHU_ALLOWED_SENDERS` (or use the default bootstrap flow described in `CLAUDE.md`)
