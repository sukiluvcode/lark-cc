# ClaudeConnectFeishuTest

This project wires Claude Code into Feishu (Lark) IM as a bot named **Cc**. A self-contained MCP server bridges the two: inbound Feishu messages become Claude inputs; Claude's replies go back as Feishu messages; permission prompts are relayed to the user and resolved by replying in chat.

> **Cc runs on top of the Feishu app.** Whenever a user request touches messages, files, docs, sheets, multi-dim tables, calendars, tasks, drives, wikis, slides, whiteboards, mail, OKRs, approvals, attendance, or contacts, **call the matching `lark-*` skill** (which shells out to `lark-cli`) instead of describing things in plain text. The `reply` tool is a dumb plain-text pipe — use it only to send a short confirmation **after** the real work has been done by a skill.

<!-- USER_PROFILE_PLACEHOLDER -->

## First-time bootstrap

When a brand-new user first messages the bot, the channel server claims them as the owner (persisting their open_id to `.claude/feishu-bootstrap.json`) and wraps their first inbound message with a `[BOOTSTRAP — first-time setup]` block. While `bootstrapped` is `false`, every inbound message gets that wrapper, so Cc cannot forget the setup is unfinished.

The wrapper instructs Cc to:

1. Greet the user via `reply` and explain that a few quick questions help personalize things.
2. Ask three questions in **one** reply:
   - What should I call you? (preferred name)
   - What should I call myself? (default `Cc`, they can keep or change it)
   - What areas are you focused on?
3. Wait for answers — possibly across several messages. Until all three are in, just keep chatting via `reply`. Do **not** edit `CLAUDE.md` and do **not** call `bootstrap_complete` yet.
4. Once all three answers are collected, use the `Edit` tool to replace the `<!-- USER_PROFILE_PLACEHOLDER -->` line in this file with a `## User Profile` section:
   ```
   ## User Profile

   - **User name:** <preferred name>
   - **Bot name:** <name they want to call Cc>
   - **Focus areas:** <comma-separated list>
   ```
5. Call the `bootstrap_complete` MCP tool (no arguments). This flips `bootstrapped` to `true` in `.claude/feishu-bootstrap.json` and the wrapper stops being applied.
6. Send a short, friendly confirmation via `reply`, addressed by the user's preferred name.

Notes:

- The bootstrap claim only happens when both `FEISHU_ALLOWED_SENDERS` is unset **and** `.claude/feishu-bootstrap.json` has no `owner_open_id`. Once claimed, only that open_id can talk to the bot until the file is removed or the env var overrides it.
- If `FEISHU_ALLOWED_SENDERS` is set explicitly, the channel skips bootstrap mode entirely (legacy / power-user path).
- `mcp__feishu__bootstrap_complete` is pre-allowed in `.claude/settings.json` so step 5 doesn't trigger a permission prompt. Step 4 (the `Edit` of `CLAUDE.md`) does require approval — that's intentional, it's a clear "save your profile?" moment.

## Architecture

```
Feishu IM  ←→  lark-cli event subscriber  ←→  ~/.claude/channels/feishu/channel.mjs (MCP server)  ←→  Claude Code
```

- `~/.claude/channels/feishu/channel.mjs` — the entire bridge in one ESM file. Runs as the `feishu` MCP server (stdio transport). Lives under `~/.claude/channels/` so it can be reused across projects; bootstrap state and read-safe roots remain project-scoped via `process.cwd()`.
- `.mcp.json` — registers the MCP server with an absolute path: `node /Users/pastalover/.claude/channels/feishu/channel.mjs`.
- `.claude/settings.json` — pre-allows `mcp__feishu__reply` so Claude can reply without a permission prompt.
- `.claude/settings.local.json` — enables the feishu MCP server for this project.

## How it works

### Message flow (inbound)
1. `lark-cli event +subscribe --as bot` streams Feishu IM events as NDJSON to channel.mjs.
2. `handleEvent` filters to `im.message.receive_v1` events from `ALLOWED_SENDERS` only.
3. Allowed messages are forwarded to Claude Code via `notifications/claude/channel` with metadata (`message_id`, `chat_id`, `sender_id`).
4. Claude receives the message wrapped as `<channel source="feishu" message_id="..." chat_id="..." sender_id="...">`.

### Reply flow (outbound)
- Claude calls the `reply` tool with `message_id` + `text`.
- channel.mjs shells out to `lark-cli im +messages-reply --as bot --message-id <id> --text <text>`.

### Permission relay
- When Claude Code needs user approval for a tool, it emits `notifications/claude/channel/permission_request`.
- channel.mjs queues requests and shows them **one at a time**, with a tool-specific icon (💻 Bash, 📝 Write, ✏️ Edit, 📖 Read, 🔍 Search, 🌐 Web, 💬/🔌 MCP) and a friendly preview of the input. Bash invocations of `lark-cli` are highlighted with 🪶 so the user sees at a glance that a Lark operation is being requested.
- While a request is active, the user's next reply *is* the response — there is no code to type:
  - `y` / `yes` → allow
  - `n` / `no` → deny silently
  - any other text → deny + relay the text back to Claude as feedback (the "edit" path)
- Other replies fall through to Claude as normal messages only when no permission is active. Additional incoming requests queue and are shown in turn.
- **Slash commands** (any message starting with `/`) are *never* interpreted as a permission reply. The active permission stays pending until you reply with `y`/`n`/feedback. They are routed through the slash-command router below.

#### Slash-command routing

Three lanes — only one of them ever reaches the model:

1. **Channel-native** (`/cc-*`) — handled entirely in `channel.mjs`, no model round-trip:
   - `/cc-help` — list all chat-supported commands.
   - `/cc-status` — bridge status (allowlist, queue, project root, active permission).
   - `/cc-whoami` — show the sender's open_id and allowlist status.
2. **Harness-only** — Claude Code CLI built-ins whose UI lives in the local terminal: `/context`, `/usage`, `/clear`, `/model`, `/exit`, `/plan`, `/help`, `/cost`, `/mcp`, `/memory`, `/permissions`, `/login`, `/logout`, `/config`, `/rename`, `/feedback`, `/status`, `/agents`, `/bug`, `/compact`, `/upgrade`, `/install-github-app`. The channel intercepts these and replies with a short explanation (and a `/cc-*` hint where one exists). They are **never** forwarded to the model — that's deliberate, because the model would otherwise hallucinate a description of the command instead of refusing.
3. **Skill or unknown** — forwarded to the model with an explicit wrapper instruction telling it to invoke the matching skill via the `Skill` tool and send the result back via `reply` (rather than describing the command). The user also sees a `🔧 Running /xxx…` status message in chat first, so the wait is visible.

#### Silent-approve gateway

Several low-risk tool families skip the prompt entirely. Each family auto-approves either with a one-line chat notice or silently:

| Tool / pattern                                   | Notice                                    | Notes |
|--------------------------------------------------|-------------------------------------------|-------|
| `Read` inside `READ_SAFE_ROOTS`                  | `📖 Reading <path>`                       | Roots: project dir + `~/.claude/skills/`. Outside-root reads still prompt. |
| `Glob` / `Grep` inside the project               | `🔍 Glob "<pat>" in <path>`               | Searches outside the project still prompt. |
| `Skill` invocation                               | `🧪 Skill: <skill-name>`                  | The tools the skill itself calls still gate individually. |
| `TodoWrite`                                      | _(silent)_                                | In-memory task bookkeeping; no real-world effect. |
| `Bash` wrapping a read-only `lark-cli` call      | `🪶 lark-cli <module> +<action> (read-only)` | See classifier below. |

The `lark-cli` read-only classifier is intentionally conservative: the action must match a verb prefix (`+get-*`, `+list-*`, `+search`, `+find`, `+info`, `+read`, `+freebusy`, `+agenda`, `+whoami`, `+download-*`, `+export-*`, `+meta`, `+count`, `+view`, `+show`) or a verb suffix (`-get`, `-list`, `-search`, `-find`, `-info`, `-read`, `-members`, `-children`, `-count`, `-content`). Critically this does **not** match write verbs that share a noun stem — `+messages-send`, `+messages-reply`, `+events-create`, `+events-update`, `+events-delete`, `+set-*`, etc. all fall through to the normal prompt.

The Bash command must also be a single, plain `lark-cli` invocation: no `&&` / `||` / `;` chaining, no pipes, no `>` / `<` redirection, no `$(...)` substitution, no backticks. A read-only first call followed by an unsafe second call (e.g. `lark-cli ... +messages-list && lark-cli ... +messages-send`) is **not** auto-approved.

Anything else (Bash that isn't a simple read-only `lark-cli`, all `Write`/`Edit`, `WebFetch`/`WebSearch`, MCP tools other than `reply`/`bootstrap_complete`, etc.) goes through the normal prompt queue.

## Key constants / env vars

| Name | Default | Purpose |
|------|---------|---------|
| `FEISHU_ALLOWED_SENDERS` | _(unset → bootstrap mode)_ | Comma-separated Feishu open_ids allowed to message Claude. When set, the channel skips first-contact bootstrap entirely. |

Allowlist resolution order: `FEISHU_ALLOWED_SENDERS` → `.claude/feishu-bootstrap.json` `owner_open_id` → bootstrap mode (first sender claims ownership). Most state is in-memory only — `ALLOWED_SENDERS`, `senderLastMsg`, `permissionQueue`, and `activePermission` reset when the process restarts. The bootstrap state file (`.claude/feishu-bootstrap.json`) is the only piece that persists across restarts; delete it to re-trigger bootstrap with a different owner.

## Dependencies

- `@modelcontextprotocol/sdk` — MCP server + transport (stdio).
- `zod` — schema validation for the permission notification handler (resolved transitively via MCP SDK).
- `lark-cli` — must be installed and authenticated as a bot (`lark-cli auth login --as bot`).

## MCP capabilities declared

```json
{
  "claude/channel": {},
  "claude/channel/permission": {}
}
```

`claude/channel/permission` asserts that the channel authenticates repliers — only `ALLOWED_SENDERS` messages reach Claude, so Claude Code trusts permission responses.

## Working as Cc — when to use which tool

The `reply` tool is a **dumb pipe**: plain text only. It cannot upload files, render rich content, format documents, or schedule anything. Whenever the user's intent involves files, structured docs, slides, calendars, tasks, etc., **first** use the matching `lark-*` skill to do the real work, **then** send a short text confirmation (with a link if the skill produced one) via `reply`.

Rules of thumb:

| If the user wants…                                 | Use this skill (preferred over plain `reply`) |
|----------------------------------------------------|------------------------------------------------|
| Send a file / image / attachment                   | `lark-im` (`+files-send`) or `lark-drive`     |
| Create or edit a doc                               | `lark-doc`                                    |
| Create slides / a presentation                     | `lark-slides`                                 |
| Spreadsheet — create, read, write, append          | `lark-sheets`                                 |
| Multidim table / Bitable / Base                    | `lark-base`                                   |
| Whiteboard / diagram / flow / architecture viz     | `lark-whiteboard`                             |
| Calendar event, free/busy, schedule meeting        | `lark-calendar`                               |
| Task / checklist / to-do                           | `lark-task`                                   |
| Video meeting records, minutes                     | `lark-vc` / `lark-minutes`                    |
| Knowledge base / wiki                              | `lark-wiki`                                   |
| Org chart / find a person / open_id lookup         | `lark-contact`                                |
| Email — draft, send, reply, search                 | `lark-mail`                                   |
| OKR                                                | `lark-okr`                                    |
| Approval workflow                                  | `lark-approval`                               |
| Attendance                                         | `lark-attendance`                             |

Do **not** describe the file content in plain text and call it a day — actually create/upload it with the skill and reply with the link.

### Tool-call UX in the channel

The channel renders permission requests with a tool-specific icon and preview so the user sees at a glance what Claude is about to do. In particular, any `Bash` call that wraps `lark-cli` is detected and surfaced with a 🪶 marker — so when you reach for a `lark-*` skill, the user gets the polished "Lark operation" prompt instead of an unlabelled shell command. Plain `reply` calls are pre-allowed and never prompt.

## Available lark-cli skills (full list)

- **lark-im** — send/search messages, manage groups, upload files
- **lark-doc** — create/edit Feishu Docs (DocxXML or Markdown)
- **lark-sheets** — spreadsheets: create, read, write, append
- **lark-calendar** — calendar & scheduling, free/busy queries
- **lark-task** — task & checklist management
- **lark-drive** — cloud storage: upload, download, copy, move
- **lark-base** — multi-dimensional tables (Base/Bitable)
- **lark-wiki** — knowledge base spaces and nodes
- **lark-contact** — org chart, user lookup, employee search
- **lark-vc** — video meeting records and minutes
- **lark-approval** — approval workflows
- **lark-okr** — OKR management
- **lark-slides** — presentation creation and editing
- **lark-whiteboard** — whiteboard export and editing
- **lark-minutes** — 妙记 (meeting recordings)
- **lark-mail** — Feishu email
- **lark-attendance** — attendance records

## Common operations

```bash
# Start Claude Code with this project (MCP server launches automatically)
claude --dangerously-load-development-channels server:feishu

# Manually test the channel server
node ~/.claude/channels/feishu/channel.mjs

# Re-authenticate lark-cli as bot
lark-cli auth login --as bot

# Override allowed senders at runtime
FEISHU_ALLOWED_SENDERS=ou_abc123,ou_def456 claude
```

