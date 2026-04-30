#!/usr/bin/env node
/**
 * Feishu (Lark) channel for Claude Code.
 *
 * Self-contained MCP server: subscribes to Feishu IM events via lark-cli,
 * forwards allowed messages to Claude, and relays permission requests back.
 * State: in-memory only — access via ALLOWED_SENDERS.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as readline from 'readline'
import { z } from 'zod'

const PROJECT_ROOT = process.cwd()

// Read-safe roots: any `Read` tool call targeting a file inside one of these
// directories is auto-approved (silent-approve gateway). Order matters — the
// first matching root wins for the courtesy-notice label.
const READ_SAFE_ROOTS = [
  { label: null,             root: PROJECT_ROOT },
  { label: 'global skill',   root: path.join(os.homedir(), '.claude', 'skills') },
]

// Persisted bootstrap state — survives process restarts.
// Shape: { owner_open_id: string|null, bootstrapped: boolean }
const BOOTSTRAP_STATE_PATH = path.join(PROJECT_ROOT, '.claude', 'feishu-bootstrap.json')

function loadBootstrapState() {
  try {
    const raw = fs.readFileSync(BOOTSTRAP_STATE_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    return {
      owner_open_id: parsed.owner_open_id ?? null,
      bootstrapped: Boolean(parsed.bootstrapped),
    }
  } catch {
    return { owner_open_id: null, bootstrapped: false }
  }
}

function saveBootstrapState(state) {
  try {
    fs.mkdirSync(path.dirname(BOOTSTRAP_STATE_PATH), { recursive: true })
    fs.writeFileSync(BOOTSTRAP_STATE_PATH, JSON.stringify(state, null, 2))
  } catch (e) {
    process.stderr.write(`[feishu-channel] failed to save bootstrap state: ${e}\n`)
  }
}

let bootstrapState = loadBootstrapState()

// Allowlist resolution priority:
//   1. FEISHU_ALLOWED_SENDERS env var (explicit override — disables bootstrap mode)
//   2. persisted owner_open_id from bootstrap state
//   3. empty → bootstrap mode: the first sender that messages the bot claims ownership
const envSenders = (process.env.FEISHU_ALLOWED_SENDERS ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)

const ALLOWED_SENDERS = new Set(
  envSenders.length > 0
    ? envSenders
    : bootstrapState.owner_open_id
      ? [bootstrapState.owner_open_id]
      : [],
)

// True when the env var is set — disables runtime ownership claim and bootstrap wrapping.
const EXPLICIT_ALLOWLIST = envSenders.length > 0

// Track latest message_id per allowed sender — needed to deliver permission
// requests as replies (Feishu reply API requires a parent message_id).
const senderLastMsg = new Map()

// Permission UX: one request shown at a time. Newer requests queue behind the
// active one. The user's next reply is interpreted against the active request:
// y/yes → allow, n/no → deny, anything else → deny + relay text as feedback
// (the "edit" path).
const permissionQueue = []
let activePermission = null

// Slash-command routing. Three lanes:
//   1. CHANNEL_NATIVE_COMMANDS — handled fully in this file (no model round-trip)
//   2. HARNESS_COMMANDS — Claude Code CLI built-ins; the model can't run them.
//      We block them here and reply with an explanation (and a /cc-* hint
//      where one exists) so the chat never sees the model's hallucinated
//      "description of what /context does" output.
//   3. anything else — wrapped with explicit "invoke Skill + reply" guidance
//      and forwarded to the model.
const HARNESS_COMMANDS = new Set([
  'context', 'usage', 'clear', 'model', 'exit', 'plan', 'help', 'cost',
  'mcp', 'memory', 'permissions', 'login', 'logout', 'config', 'rename',
  'feedback', 'status', 'agents', 'bug', 'compact', 'upgrade',
  'install-github-app',
])

const CHANNEL_NATIVE_COMMANDS = new Set(['cc-help', 'cc-status', 'cc-whoami'])

// Hints from harness commands to the closest channel-native equivalent.
const HARNESS_TO_CC_HINT = {
  context: 'cc-status',
  status: 'cc-status',
  help: 'cc-help',
}

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    proc.stdout.on('data', d => chunks.push(d))
    proc.stderr.on('data', d => process.stderr.write(d))
    proc.on('close', code => {
      if (code === 0) resolve(Buffer.concat(chunks).toString())
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`))
    })
  })
}

// Last-resort safety net — keeps the MCP server alive on unhandled async errors.
process.on('unhandledRejection', err => {
  process.stderr.write(`[feishu-channel] unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', err => {
  process.stderr.write(`[feishu-channel] uncaught exception: ${err}\n`)
})

const mcp = new Server(
  { name: 'feishu', version: '0.0.1' },
  {
    capabilities: {
      experimental: {
        'claude/channel': {},
        // Permission-relay opt-in. Declaring this asserts we authenticate
        // the replier — only ALLOWED_SENDERS messages reach Claude.
        'claude/channel/permission': {},
      },
      tools: {},
    },
    instructions:
      'You are Cc, a helpful AI assistant bot running on top of the Feishu (Lark) app. ' +
      'When the user asks for anything that involves Feishu surfaces — messages, files, docs, sheets, ' +
      'multi-dim tables, calendars, tasks, drives, wikis, slides, whiteboards, mail, OKRs, approvals, ' +
      'attendance, contacts — reach for the matching `lark-*` skill (which calls `lark-cli`) instead of ' +
      'describing things in plain text. The `reply` tool is a dumb plain-text pipe; do the real work via ' +
      'a skill first, then send a short text confirmation. ' +
      'Messages from users arrive as <channel source="feishu" message_id="..." chat_id="..." sender_id="...">. ' +
      'Always reply using the reply tool, passing the message_id from the tag. ' +
      'Be concise and helpful.',
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a reply to a Feishu message. Pass message_id from the inbound <channel> tag.',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string', description: 'The message_id to reply to (from the channel tag)' },
          text: { type: 'string', description: 'The reply text' },
        },
        required: ['message_id', 'text'],
      },
    },
    {
      name: 'bootstrap_complete',
      description:
        'Mark the first-time bootstrap as finished. Call this AFTER you have collected the user\'s ' +
        'preferred name, your name, and their focus areas, AND saved them to CLAUDE.md. ' +
        'Once called, future messages are no longer wrapped with bootstrap instructions.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = req.params.arguments ?? {}
  try {
    if (req.params.name === 'reply') {
      const { message_id, text } = args
      await runCommand('lark-cli', [
        'im', '+messages-reply', '--as', 'bot',
        '--message-id', message_id, '--text', text,
      ])
      return { content: [{ type: 'text', text: 'sent' }] }
    }
    if (req.params.name === 'bootstrap_complete') {
      bootstrapState = { ...bootstrapState, bootstrapped: true }
      saveBootstrapState(bootstrapState)
      return { content: [{ type: 'text', text: 'bootstrap marked complete' }] }
    }
    return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }], isError: true }
  }
})

// --- Permission UI ---------------------------------------------------------

function tryParse(s) {
  if (!s) return null
  try { return JSON.parse(s) } catch { return null }
}

function truncate(s, n) {
  if (!s) return ''
  const str = String(s)
  return str.length <= n ? str : str.slice(0, n) + '…'
}

// Map a tool name to (icon, label, family). Family drives input rendering.
function classifyTool(name) {
  const n = name ?? ''
  if (n === 'Bash') {
    return { icon: '💻', label: 'Shell command', family: 'bash' }
  }
  if (n === 'Read') return { icon: '📖', label: 'Read file', family: 'fs-read' }
  if (n === 'Write') return { icon: '📝', label: 'Write file', family: 'fs-write' }
  if (n === 'Edit') return { icon: '✏️', label: 'Edit file', family: 'fs-edit' }
  if (n === 'Glob' || n === 'Grep') return { icon: '🔍', label: 'Search', family: 'search' }
  if (n === 'WebFetch' || n === 'WebSearch') return { icon: '🌐', label: 'Web', family: 'web' }
  if (n.startsWith('mcp__feishu__')) return { icon: '💬', label: 'Feishu', family: 'mcp' }
  if (n.startsWith('mcp__')) return { icon: '🔌', label: 'MCP', family: 'mcp' }
  return { icon: '🔧', label: n || 'Tool', family: 'generic' }
}

// Detect lark-cli invocations inside a Bash command for richer rendering.
function detectLarkCli(command) {
  if (!command) return null
  const m = /\blark-cli\s+([A-Za-z0-9_-]+)(?:\s+(\+[A-Za-z0-9_-]+))?/.exec(command)
  if (!m) return null
  return { module: m[1], action: m[2] ?? '' }
}

function renderInput(family, input_preview) {
  const obj = tryParse(input_preview)

  if (family === 'bash') {
    const cmd = obj?.command ?? ''
    const lark = detectLarkCli(cmd)
    const parts = []
    if (lark) parts.push(`🪶 lark-cli ${lark.module} ${lark.action}`.trim())
    if (obj?.description) parts.push(`# ${obj.description}`)
    if (cmd) parts.push(`$ ${cmd}`)
    return truncate(parts.join('\n'), 1200)
  }

  if (family === 'fs-read' && obj?.file_path) {
    const range = []
    if (obj.offset != null) range.push(`offset ${obj.offset}`)
    if (obj.limit != null) range.push(`limit ${obj.limit}`)
    return range.length ? `${obj.file_path} (${range.join(', ')})` : obj.file_path
  }

  if (family === 'fs-write' && obj?.file_path) {
    return `${obj.file_path}\n\n${truncate(obj.content ?? '', 800)}`
  }

  if (family === 'fs-edit' && obj?.file_path) {
    const oldFirst = String(obj.old_string ?? '').split('\n')[0]
    const newFirst = String(obj.new_string ?? '').split('\n')[0]
    if (oldFirst || newFirst) {
      return `${obj.file_path}\n- ${truncate(oldFirst, 200)}\n+ ${truncate(newFirst, 200)}`
    }
    return obj.file_path
  }

  if (family === 'search' && obj) {
    const bits = []
    if (obj.pattern) bits.push(`pattern: ${obj.pattern}`)
    if (obj.path) bits.push(`path: ${obj.path}`)
    if (obj.glob) bits.push(`glob: ${obj.glob}`)
    return bits.join('\n') || truncate(JSON.stringify(obj), 600)
  }

  if (family === 'web' && obj) {
    return obj.url ?? obj.query ?? truncate(JSON.stringify(obj), 600)
  }

  if (family === 'mcp' && obj?.text) {
    return truncate(obj.text, 800)
  }

  if (obj && typeof obj === 'object') {
    return truncate(JSON.stringify(obj, null, 2), 1000)
  }
  return truncate(input_preview ?? '', 1000)
}

function renderPermission(req) {
  const { tool_name, description, input_preview } = req
  const { icon, label, family } = classifyTool(tool_name)
  const body = renderInput(family, input_preview)
  const queued = permissionQueue.length

  const lines = []
  lines.push(`🔐 Permission needed${queued ? `   (+${queued} queued)` : ''}`)
  lines.push('────────────────────')
  lines.push(`${icon} ${label}${tool_name && tool_name !== label ? `   ·   ${tool_name}` : ''}`)
  if (description) lines.push(description)
  if (body) {
    lines.push('')
    lines.push(body)
  }
  lines.push('────────────────────')
  lines.push('Reply:')
  lines.push('  ✅  y  / yes      — allow')
  lines.push('  ❌  n  / no       — deny')
  lines.push('  ✏️   <text>        — deny + send text as feedback')
  return lines.join('\n')
}

async function replyToMessage(messageId, text) {
  if (!messageId) return
  await runCommand('lark-cli', [
    'im', '+messages-reply', '--as', 'bot',
    '--message-id', messageId, '--text', text,
  ]).catch(e => process.stderr.write(`[feishu-channel] reply failed: ${e}\n`))
}

async function broadcastToAllowedSenders(text) {
  const sends = []
  for (const [, msgId] of senderLastMsg) {
    sends.push(replyToMessage(msgId, text))
  }
  await Promise.all(sends)
}

async function showNextPermission() {
  if (activePermission || permissionQueue.length === 0) return
  activePermission = permissionQueue.shift()
  await broadcastToAllowedSenders(renderPermission(activePermission))
}

async function resolveActivePermission(behavior, message) {
  if (!activePermission) return false
  const { request_id } = activePermission
  activePermission = null
  const params = { request_id, behavior }
  if (message) params.message = message
  await mcp.notification({
    method: 'notifications/claude/channel/permission',
    params,
  })
  // Defer to next tick so the current handler returns first.
  setImmediate(() => { showNextPermission().catch(() => {}) })
  return true
}

// Read-only lark-cli verb patterns. Conservative — matches obvious read verbs
// either as a prefix (e.g. `+get-foo`, `+list-bar`, `+search`) or as a suffix
// (e.g. `+messages-list`, `+events-search`). Anything else falls through to
// the normal prompt flow.
//
// Crucially this does NOT match write verbs that share a noun stem — e.g.
// `+messages-send`, `+messages-reply`, `+events-create` are all rejected.
const LARK_READ_PREFIX_RE =
  /^(get|list|search|find|info|read|meta|whoami|freebusy|agenda|count|view|show|download|export)([-_]|$)/
const LARK_READ_SUFFIX_RE =
  /-(get|list|search|find|info|read|members|children|count|content)$/

function isReadOnlyLarkAction(action) {
  if (!action) return false
  const a = action.startsWith('+') ? action.slice(1) : action
  return LARK_READ_PREFIX_RE.test(a) || LARK_READ_SUFFIX_RE.test(a)
}

// A Bash command qualifies for auto-approve only if it's a single, plain
// `lark-cli` invocation with no shell chaining/redirection/substitution. This
// rules out `lark-cli ... && lark-cli ...send`, `... > file`, `$(...)`, etc.,
// where a read-only first call could mask an unsafe second one.
function isSimpleLarkCommand(command) {
  const trimmed = (command ?? '').trim()
  if (!/^lark-cli\b/.test(trimmed)) return false
  if (/[&|;<>`]/.test(trimmed)) return false
  if (/\$\(/.test(trimmed)) return false
  return true
}

function isInsideProject(targetPath) {
  if (!targetPath) return true // no path → defaults to cwd, which is the project
  const abs = path.resolve(PROJECT_ROOT, targetPath)
  const rel = path.relative(PROJECT_ROOT, abs)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// Silent-approve gateway: returns
//   { notice: string }  → auto-approve and broadcast that notice
//   { notice: null }    → auto-approve silently (no chat noise)
//   null                → fall through to the normal prompt flow
function autoApproveDecision(req) {
  const obj = tryParse(req.input_preview)
  const tool = req.tool_name

  // 1. Read inside a read-safe root (project + ~/.claude/skills).
  if (tool === 'Read' && obj?.file_path) {
    const abs = path.resolve(PROJECT_ROOT, obj.file_path)
    for (const { label, root } of READ_SAFE_ROOTS) {
      const rel = path.relative(root, abs)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
      return { notice: label ? `📖 Reading ${label}: ${rel}` : `📖 Reading ${rel}` }
    }
    return null
  }

  // 2. Glob / Grep targeting the project (read-only filesystem search).
  if ((tool === 'Glob' || tool === 'Grep') && obj) {
    if (!isInsideProject(obj.path)) return null
    const verb = tool === 'Glob' ? 'Glob' : 'Grep'
    const pat = obj.pattern ?? obj.glob ?? ''
    const where = obj.path
      ? path.relative(PROJECT_ROOT, path.resolve(PROJECT_ROOT, obj.path)) || '.'
      : '.'
    return { notice: `🔍 ${verb} "${truncate(pat, 80)}" in ${where}` }
  }

  // 3. Skill invocation — the underlying tools the skill calls still gate.
  if (tool === 'Skill' && obj?.skill) {
    return { notice: `🧪 Skill: ${obj.skill}` }
  }

  // 4. TodoWrite — in-memory bookkeeping, no real-world effect. Silent.
  if (tool === 'TodoWrite') {
    return { notice: null }
  }

  // 5. Bash wrapping a single read-only lark-cli call.
  if (tool === 'Bash' && obj?.command && isSimpleLarkCommand(obj.command)) {
    const lark = detectLarkCli(obj.command)
    if (lark && isReadOnlyLarkAction(lark.action)) {
      return { notice: `🪶 lark-cli ${lark.module} ${lark.action} (read-only)` }
    }
  }

  return null
}

async function autoApprove(req, notice) {
  await mcp.notification({
    method: 'notifications/claude/channel/permission',
    params: { request_id: req.request_id, behavior: 'allow' },
  })
  // Fire-and-forget; never block Claude on the courtesy notice. Silent
  // auto-approves (notice === null) skip the broadcast entirely.
  if (notice) void broadcastToAllowedSenders(notice)
}

mcp.setNotificationHandler(
  z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({
      request_id: z.string(),
      tool_name: z.string().optional(),
      description: z.string().optional(),
      input_preview: z.string().optional(),
    }).passthrough().optional(),
  }),
  async notification => {
    if (!notification.params) return
    const req = notification.params
    const decision = autoApproveDecision(req)
    if (decision) {
      await autoApprove(req, decision.notice)
      return
    }
    permissionQueue.push(req)
    await showNextPermission()
  },
)

// While a permission is active, the next reply targets it.
function classifyPermissionReply(text) {
  const t = text.trim()
  if (!t) return { kind: 'none' }
  if (/^(y|yes|1|✅)\s*$/i.test(t)) return { kind: 'allow' }
  if (/^(n|no|2|❌)\s*$/i.test(t)) return { kind: 'deny' }
  return { kind: 'feedback', message: t }
}

// ---------------------------------------------------------------------------

await mcp.connect(new StdioServerTransport())

// Kill any stale event subscriber from a previous session before starting.
try {
  const killer = spawn('pkill', ['-f', 'lark-cli event'], { stdio: 'ignore' })
  await new Promise(r => killer.on('close', r))
  await new Promise(r => setTimeout(r, 400))
} catch {}

let shuttingDown = false
let eventProc = null

// When Claude Code closes the MCP connection (stdin EOF), shut down cleanly
// so the event subscriber doesn't become a zombie.
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write('[feishu-channel] shutting down\n')
  eventProc?.kill()
  setTimeout(() => process.exit(0), 2000)
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

function startEventSubscriber() {
  eventProc = spawn(
    'lark-cli',
    ['event', '+subscribe', '--as', 'bot', '--event-types', 'im.message.receive_v1', '--compact', '--quiet'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )

  eventProc.stderr.on('data', d => process.stderr.write(d))

  const rl = readline.createInterface({ input: eventProc.stdout })
  rl.on('line', line => {
    handleEvent(line).catch(e => process.stderr.write(`[feishu-channel] handleEvent failed: ${e}\n`))
  })

  eventProc.on('exit', code => {
    process.stderr.write(`[feishu-channel] lark-cli event exited with code ${code}\n`)
    if (!shuttingDown) {
      process.stderr.write('[feishu-channel] restarting event subscriber in 3s\n')
      setTimeout(startEventSubscriber, 3000)
    }
  })
}

// --- Slash-command router --------------------------------------------------

function parseSlashCommand(text) {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  return { name: m[1].toLowerCase(), rest: (m[2] ?? '').trim() }
}

function renderCcHelp() {
  const lines = []
  lines.push('🤖 Cc — Claude Code on Feishu')
  lines.push('')
  lines.push('Channel-native commands (handled by this bot):')
  lines.push('  /cc-help     — this help')
  lines.push('  /cc-status   — bridge status (allowlist, queue, project)')
  lines.push('  /cc-whoami   — show your sender id and allowlist status')
  lines.push('')
  lines.push('Skill commands (run by Claude, results sent back here):')
  lines.push('  /init, /review, /security-review, /simplify, /loop,')
  lines.push('  /schedule, /lark-* (e.g. /lark-doc, /lark-sheets), …')
  lines.push('')
  lines.push('Terminal-only (Claude Code CLI built-ins, not available in chat):')
  lines.push('  /context, /usage, /clear, /model, /exit, /plan, /cost, /mcp,')
  lines.push('  /memory, /permissions, /config, /agents, /compact, /help, …')
  lines.push('')
  lines.push('Anything not starting with "/" is forwarded to Claude as a normal message.')
  return lines.join('\n')
}

function renderCcStatus() {
  const ownerSource = EXPLICIT_ALLOWLIST
    ? 'env (FEISHU_ALLOWED_SENDERS)'
    : bootstrapState.owner_open_id
      ? 'bootstrap state'
      : 'unclaimed (bootstrap mode)'
  const lines = []
  lines.push('🩺 Cc bridge status')
  lines.push('────────────────────')
  lines.push(`Project root : ${PROJECT_ROOT}`)
  lines.push(`Allowlist    : ${[...ALLOWED_SENDERS].join(', ') || '(empty)'}`)
  lines.push(`Owner source : ${ownerSource}`)
  lines.push(`Bootstrapped : ${bootstrapState.bootstrapped ? 'yes ✅' : 'no ⏳'}`)
  lines.push(`Known senders: ${senderLastMsg.size}`)
  lines.push(`Permissions  : ${activePermission ? '1 active' : 'none active'}, ${permissionQueue.length} queued`)
  if (activePermission) {
    lines.push(`  ▸ active tool: ${activePermission.tool_name ?? 'unknown'}`)
  }
  return lines.join('\n')
}

function renderCcWhoami(senderId) {
  const allowed = ALLOWED_SENDERS.has(senderId)
  return [
    '👤 Cc whoami',
    '────────────────────',
    `sender_id : ${senderId}`,
    `allowed   : ${allowed ? 'yes ✅' : 'no ❌'}`,
  ].join('\n')
}

async function handleChannelNativeCommand(name, _rest, messageId, senderId) {
  if (name === 'cc-help')    return replyToMessage(messageId, renderCcHelp())
  if (name === 'cc-status')  return replyToMessage(messageId, renderCcStatus())
  if (name === 'cc-whoami')  return replyToMessage(messageId, renderCcWhoami(senderId))
}

async function handleHarnessCommand(name, messageId) {
  const hint = HARNESS_TO_CC_HINT[name]
  const lines = [
    `ℹ️ /${name} is a Claude Code terminal command — it only renders in the terminal where Claude Code is running, so it can't be displayed in chat.`,
  ]
  if (hint) lines.push('', `Try /${hint} instead.`)
  else lines.push('', 'Try /cc-help for chat-supported commands.')
  await replyToMessage(messageId, lines.join('\n'))
}

function wrapSkillCommandForModel(content, name) {
  const note =
    `(Slash command from Feishu: /${name}. ` +
    'Invoke the matching skill via the Skill tool, then send the result back to the user via the reply tool. ' +
    'Do not just describe what the command does — actually run it and reply with the output.)'
  return `${content}\n\n${note}`
}

// First-time setup wrapper. Wrapped around inbound messages until the model
// calls the bootstrap_complete tool. Tells the model to greet the new owner,
// ask three intro questions, and persist the answers in CLAUDE.md.
function wrapBootstrapForModel(content) {
  const note =
    '[BOOTSTRAP — first-time setup with the owner of this Cc bot]\n' +
    'This is your first contact with the user. Before answering anything else, run the intro flow:\n' +
    '\n' +
    '1. Greet them warmly via the reply tool. Briefly say you are Cc, an AI assistant on Feishu, and ' +
    'that you would like to ask a few quick questions to set things up.\n' +
    '2. In ONE reply message, ask all three:\n' +
    '   • What should I call you? (preferred name or nickname)\n' +
    '   • What should I call myself? (default: "Cc" — they can keep or change it)\n' +
    '   • What areas are you focused on? (e.g., engineering, design, research, ops, sales…)\n' +
    '3. Wait for their answers. They may answer in one or several messages — be patient. Until you ' +
    'have all three pieces of info, just keep the conversation going via reply; do NOT touch CLAUDE.md ' +
    'and do NOT call bootstrap_complete yet.\n' +
    '4. Once you have all three: use the Edit tool to replace the line\n' +
    '   <!-- USER_PROFILE_PLACEHOLDER -->\n' +
    '   in CLAUDE.md with a short "## User Profile" section containing:\n' +
    '     - **User name:** <their preferred name>\n' +
    '     - **Bot name:** <what they want to call you>\n' +
    '     - **Focus areas:** <comma-separated list>\n' +
    '   Keep the section concise — just those three bullets, no commentary.\n' +
    '5. Then call the `bootstrap_complete` tool (no arguments).\n' +
    '6. Send a brief, friendly confirmation via reply, addressing them by their preferred name.\n' +
    '\n' +
    'The user message that triggered this bootstrap follows. If it is just a greeting, treat it as the ' +
    'cue to start step 1. If it already contains useful info (e.g. their name), incorporate it but still ' +
    'ask whatever is missing.\n' +
    '\n' +
    '--- user message ---\n' +
    `${content}`
  return note
}

// ---------------------------------------------------------------------------

async function handleEvent(line) {
  let event
  try { event = JSON.parse(line) } catch { return }

  if (event.type !== 'im.message.receive_v1') return

  const senderId = event.sender_id
  if (!senderId) return

  // Bootstrap claim: when no allowlist is configured (no env override, no
  // persisted owner), the very first sender to message the bot becomes the
  // owner. Subsequent senders are still rejected.
  if (
    !EXPLICIT_ALLOWLIST &&
    ALLOWED_SENDERS.size === 0 &&
    !bootstrapState.owner_open_id
  ) {
    ALLOWED_SENDERS.add(senderId)
    bootstrapState = { owner_open_id: senderId, bootstrapped: false }
    saveBootstrapState(bootstrapState)
    process.stderr.write(`[feishu-channel] bootstrap: claimed owner ${senderId}\n`)
  }

  if (!ALLOWED_SENDERS.has(senderId)) return

  const content = event.content
  if (!content) return

  const messageId = event.message_id ?? ''
  const chatId = event.chat_id ?? ''

  // Update last known message for this sender — used to deliver permission
  // requests as threaded replies.
  if (messageId) senderLastMsg.set(senderId, messageId)

  const text = typeof content === 'string' ? content.trim() : ''

  // Slash commands always pass the permission classifier — they belong to the
  // bot/harness/model layer, never to the permission flow.
  const slash = text.startsWith('/') ? parseSlashCommand(text) : null

  // While a permission is active, the user's reply *is* the response —
  // unless it's a slash command, which we never intercept.
  if (activePermission && !slash) {
    const reply = classifyPermissionReply(text)
    if (reply.kind === 'allow')    { await resolveActivePermission('allow'); return }
    if (reply.kind === 'deny')     { await resolveActivePermission('deny'); return }
    if (reply.kind === 'feedback') { await resolveActivePermission('deny', reply.message); return }
    // empty reply: ignore
    return
  }

  // Outbound payload — wrapped with bootstrap instructions until the model
  // calls bootstrap_complete. The env-var override path is treated as already
  // bootstrapped (legacy / power-user mode).
  const needsBootstrap = !EXPLICIT_ALLOWLIST && !bootstrapState.bootstrapped
  const wrap = needsBootstrap
    ? (text) => wrapBootstrapForModel(text)
    : (text) => text

  // Slash-command router: channel-native and harness-only never reach Claude.
  if (slash) {
    if (CHANNEL_NATIVE_COMMANDS.has(slash.name)) {
      await handleChannelNativeCommand(slash.name, slash.rest, messageId, senderId)
      return
    }
    if (HARNESS_COMMANDS.has(slash.name)) {
      await handleHarnessCommand(slash.name, messageId)
      return
    }
    // Skill or unknown — let the user see progress, then forward with a
    // wrapper that nudges the model to actually invoke it via Skill + reply.
    void replyToMessage(messageId, `🔧 Running /${slash.name}…`)
    await mcp.notification({
      method: 'notifications/claude/channel',
      params: {
        content: wrap(wrapSkillCommandForModel(content, slash.name)),
        meta: {
          message_id: messageId,
          chat_id: chatId,
          sender_id: senderId,
          chat_type: event.chat_type ?? '',
        },
      },
    })
    return
  }

  await mcp.notification({
    method: 'notifications/claude/channel',
    params: {
      content: wrap(content),
      meta: {
        message_id: messageId,
        chat_id: chatId,
        sender_id: senderId,
        chat_type: event.chat_type ?? '',
      },
    },
  })
}

startEventSubscriber()
