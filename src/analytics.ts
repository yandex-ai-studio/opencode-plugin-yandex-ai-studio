/**
 * Analytics of the use of the plugin (`ANALYTICS.md`): the events the plugin
 * sends to Yandex AI Studio about the turns on its models, the queue that
 * sends them, and the request itself.
 *
 * Three parts, none with I/O of its own except the last:
 * - `createTracker` reads the events of the bus of OpenCode and of the hooks
 *   of the tools and makes the events of the analytics out of them. It knows
 *   which sessions belong to the directory of this copy (every copy of the
 *   plugin receives every event of the server — see
 *   `docs/plans/analytics-events-on-the-bus.md`), and only a turn on the model
 *   of the plugin is sent.
 * - `createQueue` keeps the events, sends them in batches, tries a batch once
 *   more after a failure that may pass, and counts what became of every event.
 * - `sendAnalytics` is one request, through `request()` of `src/models.ts`.
 *
 * What is never in an event: the text of a message, of a command, of an error,
 * the arguments of a tool, a path, a token. The tracker takes from the events
 * of OpenCode only the fields named in `ANALYTICS_EVENTS`.
 */
import pkg from "../package.json" with { type: "json" }
import type { Plugin } from "@opencode/plugin"
import { request, type RequestLog } from "./models.js"

/** The events are named `opencode.<name>`: the name is the one of yc-codex when the event means the same. */
export const ANALYTICS_PREFIX = "opencode."
/** Where the events go on the server of AI Studio, next to the models. */
export const ANALYTICS_PATH = "/codex/analytics-events/events"

/** The fields of a tool event, like the base of the tool events of yc-codex. */
const TOOL_FIELDS = ["thread_id", "turn_id", "model_slug", "tool_name", "tool_event_type", "terminal_status", "failure_kind", "duration_ms", "completed_at_ms"] as const
const TOKEN_FIELDS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"] as const

/**
 * Every event of the analytics and the fields of its `event_params`, besides
 * the common ones (`common`). `codex` is the event of yc-codex that means
 * the same, or `null` when yc-codex has none. The table is read by the
 * sending, by the window of `/yc-analytics` and by the test that compares it
 * with `ANALYTICS.md` (`test/unit/analytics-doc.test.ts`).
 */
export const ANALYTICS_EVENTS = {
  "opencode.session_initialized": { codex: "codex_thread_initialized", fields: ["thread_id", "model", "created_at", "subagent"] },
  "opencode.turn_started": { codex: null, fields: ["thread_id", "turn_id", "model", "started_at", "subagent"] },
  "opencode.turn_event": {
    codex: "codex_turn_event",
    fields: [
      "thread_id",
      "turn_id",
      "model",
      "status",
      "reason",
      "sampling_request_count",
      "total_tool_call_count",
      "shell_command_count",
      "file_change_count",
      "mcp_tool_call_count",
      "skill_invocation_count",
      ...TOKEN_FIELDS,
      "duration_ms",
      "started_at",
      "completed_at",
      "subagent",
    ],
  },
  "opencode.turn_error": {
    codex: null,
    fields: [
      "thread_id",
      "turn_id",
      "model",
      "error_type",
      "error_status",
      "sampling_request_count",
      ...TOKEN_FIELDS,
      "duration_ms",
      "started_at",
      "completed_at",
      "subagent",
    ],
  },
  "opencode.retry_scheduled": { codex: null, fields: ["thread_id", "turn_id", "model", "attempt", "error_type", "error_status", "retry_after_ms", "occurred_at_ms"] },
  "opencode.compaction_event": {
    codex: "codex_compaction_event",
    fields: ["thread_id", "turn_id", "reason", "status", "error_type", "error_status", "duration_ms", "started_at_ms", "completed_at_ms"],
  },
  "opencode.command_execution_event": { codex: "codex_command_execution_event", fields: TOOL_FIELDS },
  "opencode.file_change_event": { codex: "codex_file_change_event", fields: TOOL_FIELDS },
  "opencode.tool_call": { codex: "codex_mcp_tool_call_event, codex_dynamic_tool_call_event", fields: [...TOOL_FIELDS, "mcp_server_name", "mcp_tool_name", "subagent"] },
  "opencode.skill_invocation": {
    codex: "skill_invocation",
    fields: ["thread_id", "turn_id", "model_slug", "skill_name", "skill_source", "tool_event_type", "completed_at_ms"],
  },
  "opencode.review_event": { codex: "codex_review_event", fields: ["thread_id", "turn_id", "action", "final_approval_outcome"] },
  "opencode.plugin_error": { codex: null, fields: ["step", "code", "http_status", "fatal", "occurred_at_ms"] },
} as const

export type AnalyticsType = keyof typeof ANALYTICS_EVENTS
export type AnalyticsParams = Record<string, unknown>
/** One event as the server receives it: a type and its parameters. */
export interface AnalyticsEvent {
  readonly event_type: AnalyticsType
  readonly event_params: AnalyticsParams
}

/** What OpenCode tells the plugin about itself. */
export interface AppInfo {
  readonly name: string
  readonly version: string
  readonly channel: string
}

/**
 * What every event carries, nested the way the events of yc-codex nest it:
 * the client and the runtime. The client is named with the name and the
 * version of the plugin, so that the events of two clients are told apart
 * in one log.
 */
export interface AnalyticsClient {
  readonly app_server_client: { readonly product_client_id: string; readonly client_name: string; readonly client_version: string }
  readonly runtime: { readonly runtime_os: string; readonly runtime_arch: string; readonly opencode_version: string }
}

export function analyticsClient(app: AppInfo): AnalyticsClient {
  return {
    app_server_client: { product_client_id: "opencode", client_name: pkg.name, client_version: pkg.version },
    runtime: { runtime_os: process.platform, runtime_arch: process.arch, opencode_version: app.version },
  }
}

/** The steps of the plugin an error of the plugin belongs to (`opencode.plugin_error`). */
export const PLUGIN_ERROR_STEPS = ["sign-in", "oauth", "account", "models-listing", "quota", "subscriptions", "request"] as const
export type PluginErrorStep = (typeof PLUGIN_ERROR_STEPS)[number]
/** An error of the plugin itself: the step it happened at and a short code, never the message. */
export interface PluginError {
  readonly step: PluginErrorStep
  readonly code: string
  /** The status of the answer of the server, when the error is an answer. */
  readonly httpStatus?: number
  /** True when the plugin cannot work because of it (no token, no folder). */
  readonly fatal: boolean
}

/** How many sessions, turns, tool calls and permission requests the tracker remembers: like the dedupe sets of yc-codex. */
export const MARKS_LIMIT = 4_096
/** The same error of the plugin (`step`, `code`) is sent once in this time, in ms. */
export const PLUGIN_ERROR_REPEAT_MS = 10 * 60_000

/** The tool of the shell: the name was `bash` before OpenCode 2.5 and is `shell` since. */
const SHELL_TOOLS = new Set(["bash", "shell"])
/** The tools that change files. */
const FILE_TOOLS = new Set(["edit", "write", "multiedit", "patch"])
/** The tool that starts a subagent. */
const SUBAGENT_TOOL = "subagent"
/** The tool that invokes a skill. */
const SKILL_TOOL = "skill"

/** The part of an event of the bus of OpenCode that the tracker reads. */
export interface BusEvent {
  readonly type: string
  /** When the event was made, in ms. */
  readonly created?: number
  /** The directory the event names; not every event does. */
  readonly location?: { readonly directory?: string } | null
  readonly data?: Record<string, unknown>
}

/** The part of the event of a hook of the tools that the tracker reads. */
export interface ToolHookEvent {
  readonly tool: string
  readonly sessionID: string
  /** The id of the call, as the model gave it. */
  readonly id: string
  readonly status?: "completed" | "error"
  /** The error of a call that failed; only its kind is read, never its message. */
  readonly error?: unknown
  /** The registered tool: a tool of an MCP server, like a tool of a plugin, has a namespace. */
  readonly info?: { readonly options?: { readonly namespace?: string } } | undefined
  /** What the tool answered; the tool of a skill names the skill and its directory, the tool of a subagent its session. */
  readonly result?: { readonly metadata?: unknown } | undefined
  /** The arguments of the call; only the id of a skill is read from them. */
  readonly input?: unknown
}

/** What the tracker needs to know about the tools of MCP: the namespaces of their names, as OpenCode spells them. */
export type McpNamespaces = () => ReadonlySet<string> | undefined

/** The name of a tool of an MCP server as OpenCode spells it: the name of the server with every sign that is not a letter, a digit, `_` or `-` replaced by `_` (`normalizedName` of OpenCode). */
export function normalizedNamespace(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

interface Tokens {
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
}

interface Turn {
  readonly id: string
  readonly startedAt: number
  /** Known with the first step: the model names the provider too. */
  model?: string
  /** Set when the turn runs on the model of another provider: nothing of it is sent. */
  foreign: boolean
  /** Set when `opencode.turn_started` was sent. */
  announced: boolean
  steps: number
  tokens: Tokens
  readonly tools: { shell: number; file: number; mcp: number; other: number; skill: number }
  lastError?: { readonly type: string; readonly status?: number }
}

interface Session {
  readonly directory: string
  /** The session was started by the tool of a subagent: its turns are marked so. */
  subagent: boolean
}

interface Compaction {
  readonly startedAt: number
  readonly reason: string
}

const EMPTY_TOKENS = (): Tokens => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 })

function tokensOf(raw: unknown): Tokens {
  const source = (raw ?? {}) as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
  return {
    input: source.input ?? 0,
    cached: source.cache?.read ?? 0,
    cacheWrite: source.cache?.write ?? 0,
    output: source.output ?? 0,
    reasoning: source.reasoning ?? 0,
  }
}

/**
 * The tokens of a turn as the events of yc-codex count them. OpenCode keeps
 * the cached input apart from the input and the reasoning apart from the
 * output (`visibleOutputTokens` of its `Usage`); codex counts both in: its
 * `input_tokens` holds the cached tokens and its `output_tokens` the
 * reasoning ones, and `total_tokens` is the sum of the two.
 */
function tokenParams(tokens: Tokens): Record<(typeof TOKEN_FIELDS)[number], number> {
  const input = tokens.input + tokens.cached + tokens.cacheWrite
  const output = tokens.output + tokens.reasoning
  return {
    input_tokens: input,
    cached_input_tokens: tokens.cached,
    cache_write_input_tokens: tokens.cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: tokens.reasoning,
    total_tokens: input + output,
  }
}

/** An error of an event of OpenCode as the analytics names it: a type and a status, never the message. */
function errorOf(raw: unknown): { type: string; status?: number } {
  const error = (raw ?? {}) as { type?: unknown; status?: unknown }
  return { type: typeof error.type === "string" ? error.type : "unknown", ...(typeof error.status === "number" ? { status: error.status } : {}) }
}

/** The kind of an error of a tool call: the name of the error or of the error inside it, never its message. */
function failureKindOf(raw: unknown): string {
  const error = (raw ?? {}) as { name?: unknown; _tag?: unknown; error?: { name?: unknown; _tag?: unknown } }
  const name = error.error?.name ?? error.error?._tag ?? error.name ?? error._tag
  return typeof name === "string" && name !== "" ? name : "unknown"
}

const seconds = (ms: number) => Math.floor(ms / 1000)

/**
 * Where a skill comes from, told by the directory of the skill without
 * naming the directory. What lies under the directory of the project or
 * the home of the user is told by its own path from there, so a project
 * whose path has `plugins` in it keeps its skills, and a plugin under the
 * project is still a plugin.
 */
export type SkillSource = "project" | "user" | "plugin" | "other"
export function skillSourceOf(directory: string | undefined, project: string, home: string | undefined): SkillSource {
  if (directory === undefined) return "other"
  /** The path from `root` to the directory, or `undefined` when it is not under the root. */
  const from = (root: string): string | undefined => {
    const base = root.replace(/\/+$/, "")
    return directory === base ? "" : directory.startsWith(`${base}/`) ? directory.slice(base.length + 1) : undefined
  }
  const ofPlugin = (path: string) => /^(plugins|node_modules)\//.test(path) || path.includes("/plugins/") || path.includes("/node_modules/")
  const inProject = from(project)
  if (inProject !== undefined) return ofPlugin(inProject) ? "plugin" : "project"
  const inHome = home === undefined || home === "" ? undefined : from(home)
  if (inHome !== undefined) return ofPlugin(inHome) ? "plugin" : "user"
  return ofPlugin(directory) ? "plugin" : "other"
}

/** The types of the events of the bus the analytics reads. */
export const ANALYTICS_BUS_TYPES = [
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "permission.asked",
  "permission.replied",
] as const

export interface TrackerOptions {
  /** The provider the plugin registered: a turn on another provider is not sent. */
  readonly providerID: string
  /** The directory of this copy of the plugin: only sessions of this directory are sent. */
  readonly directory: string
  readonly client: AnalyticsClient
  /** The namespaces of the tools of the MCP servers, as they are configured now. */
  readonly mcpNamespaces: McpNamespaces
  /** The home directory of the user, for the source of a skill; a skill under it is the user's. */
  readonly home?: string
  readonly now?: () => number
  readonly newId?: () => string
}

/**
 * Makes the events of the analytics out of what OpenCode tells about a turn.
 *
 * A turn is what OpenCode calls an execution of a session (`session.execution.*`):
 * it is the `codex_turn_event` of yc-codex, and every step of it is one
 * request to the model. The events are returned in the order they are made;
 * the caller passes them to the queue.
 *
 * Every copy of the plugin receives every event of the bus, so the tracker
 * sends a session only when an event of the bus named its directory and the
 * directory is the one of this copy. The hooks of the tools come to the copy
 * of the session alone, so a tool call in a session not seen before is this
 * copy's.
 */
export function createTracker(options: TrackerOptions) {
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => crypto.randomUUID())
  /** The sessions seen, with their directory: a copy sends the events of the sessions of its own directory only. */
  const sessions = new Map<string, Session>()
  /** The sessions started by the tool of a subagent, as the tool named them before their first event. */
  const subagents = new Set<string>()
  /** The sessions whose `session_initialized` was sent. */
  const announced = new Set<string>()
  const turns = new Map<string, Turn>()
  const compactions = new Map<string, Compaction>()
  const permissions = new Map<string, string>()
  /** When every call of a tool began, by the call of the session. */
  const toolStarted = new Map<string, number>()
  /** When the same error of the plugin was last sent, by `step` and `code`. */
  const pluginErrors = new Map<string, number>()

  function bounded(marks: { readonly size: number; clear(): void }) {
    if (marks.size >= MARKS_LIMIT) marks.clear()
  }

  function make(type: AnalyticsType, params: AnalyticsParams): AnalyticsEvent {
    return { event_type: type, event_params: { ...options.client, ...params } }
  }

  function sessionOf(event: BusEvent): { sessionID: string; session: Session | undefined } {
    const sessionID = event.data?.sessionID
    if (typeof sessionID !== "string") return { sessionID: "", session: undefined }
    const known = sessions.get(sessionID)
    // The directory is taken from an event that names it; what was remembered stands otherwise.
    const directory = event.location?.directory
    if (known !== undefined) {
      if (directory !== undefined && known.directory !== directory) sessions.set(sessionID, { ...known, directory })
      return { sessionID, session: known }
    }
    if (directory === undefined) return { sessionID, session: undefined }
    const session: Session = { directory, subagent: subagents.has(sessionID) }
    bounded(sessions)
    sessions.set(sessionID, session)
    return { sessionID, session }
  }

  /** Whether the session is this copy's; `undefined` when nothing tells its directory yet. */
  function owns(session: Session | undefined): boolean | undefined {
    if (session === undefined) return undefined
    return session.directory === options.directory
  }

  function ingest(event: BusEvent): AnalyticsEvent[] {
    const { sessionID, session } = sessionOf(event)
    if (session === undefined || sessionID === "" || !owns(session)) return []
    const data = event.data ?? {}
    const created = event.created ?? now()
    const subagent = session.subagent

    switch (event.type) {
      case "session.created":
        return []
      case "session.execution.started": {
        // A turn that never ended (the copy was loaded anew meanwhile) is left behind: its events were lost with the previous copy.
        const turn: Turn = { id: newId(), startedAt: created, foreign: false, announced: false, steps: 0, tokens: EMPTY_TOKENS(), tools: { shell: 0, file: 0, mcp: 0, other: 0, skill: 0 } }
        bounded(turns)
        turns.set(sessionID, turn)
        return []
      }
      case "session.step.started": {
        const model = data.model as { providerID?: string; id?: string } | undefined
        if (!turns.has(sessionID)) {
          // The beginning of the turn was missed (the copy was loaded in the middle of it, or its first event named no directory): the turn is counted from the first step.
          bounded(turns)
          turns.set(sessionID, { id: newId(), startedAt: typeof data.started === "number" ? data.started : created, foreign: false, announced: false, steps: 0, tokens: EMPTY_TOKENS(), tools: { shell: 0, file: 0, mcp: 0, other: 0, skill: 0 } })
        }
        const turn = turns.get(sessionID)!
        // A turn on the model of another provider is not this plugin's business.
        if (model?.providerID !== options.providerID) {
          turn.foreign = true
          return []
        }
        turn.model = model.id
        if (turn.announced) return []
        turn.announced = true
        const events: AnalyticsEvent[] = []
        if (!announced.has(sessionID)) {
          bounded(announced)
          announced.add(sessionID)
          events.push(make("opencode.session_initialized", { thread_id: sessionID, model: turn.model, created_at: seconds(turn.startedAt), subagent }))
        }
        events.push(make("opencode.turn_started", { thread_id: sessionID, turn_id: turn.id, model: turn.model, started_at: seconds(turn.startedAt), subagent }))
        return events
      }
      case "session.step.ended": {
        const turn = turns.get(sessionID)
        if (turn === undefined || turn.foreign) return []
        turn.steps++
        const tokens = tokensOf(data.tokens)
        turn.tokens.input += tokens.input
        turn.tokens.cached += tokens.cached
        turn.tokens.cacheWrite += tokens.cacheWrite
        turn.tokens.output += tokens.output
        turn.tokens.reasoning += tokens.reasoning
        return []
      }
      case "session.step.failed": {
        const turn = turns.get(sessionID)
        if (turn === undefined || turn.foreign) return []
        turn.lastError = errorOf(data.error)
        return []
      }
      case "session.retry.scheduled": {
        const turn = turns.get(sessionID)
        if (turn === undefined || turn.foreign) return []
        const error = errorOf(data.error)
        const retryAfter = (data.error as { retryAfterMs?: unknown } | undefined)?.retryAfterMs
        return [
          make("opencode.retry_scheduled", {
            thread_id: sessionID,
            turn_id: turn.id,
            model: turn.model ?? null,
            attempt: typeof data.attempt === "number" ? data.attempt : null,
            error_type: error.type,
            error_status: error.status ?? null,
            retry_after_ms: typeof retryAfter === "number" ? retryAfter : null,
            occurred_at_ms: created,
          }),
        ]
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const turn = turns.get(sessionID)
        turns.delete(sessionID)
        if (turn === undefined || turn.foreign) return []
        const base = {
          thread_id: sessionID,
          turn_id: turn.id,
          model: turn.model ?? null,
          sampling_request_count: turn.steps,
          ...tokenParams(turn.tokens),
          duration_ms: Math.max(0, created - turn.startedAt),
          started_at: seconds(turn.startedAt),
          completed_at: seconds(created),
          subagent,
        }
        if (event.type === "session.execution.failed") {
          const error = errorOf(data.error ?? turn.lastError)
          return [make("opencode.turn_error", { ...base, error_type: error.type, error_status: error.status ?? null })]
        }
        const interrupted = event.type === "session.execution.interrupted"
        return [
          make("opencode.turn_event", {
            ...base,
            status: interrupted ? "interrupted" : "completed",
            ...(interrupted && typeof data.reason === "string" ? { reason: data.reason } : {}),
            total_tool_call_count: turn.tools.shell + turn.tools.file + turn.tools.mcp + turn.tools.other,
            shell_command_count: turn.tools.shell,
            file_change_count: turn.tools.file,
            mcp_tool_call_count: turn.tools.mcp,
            skill_invocation_count: turn.tools.skill,
          }),
        ]
      }
      case "session.compaction.started":
        bounded(compactions)
        compactions.set(sessionID, { startedAt: created, reason: typeof data.reason === "string" ? data.reason : "unknown" })
        return []
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const compaction = compactions.get(sessionID)
        compactions.delete(sessionID)
        const failed = event.type === "session.compaction.failed"
        const error = failed ? errorOf(data.error) : undefined
        return [
          make("opencode.compaction_event", {
            thread_id: sessionID,
            turn_id: turns.get(sessionID)?.id ?? null,
            reason: compaction?.reason ?? (typeof data.reason === "string" ? data.reason : "unknown"),
            status: failed ? "failed" : "completed",
            ...(error === undefined ? {} : { error_type: error.type, error_status: error.status ?? null }),
            duration_ms: compaction === undefined ? null : Math.max(0, created - compaction.startedAt),
            started_at_ms: compaction?.startedAt ?? null,
            completed_at_ms: created,
          }),
        ]
      }
      case "permission.asked": {
        if (typeof data.id === "string" && typeof data.action === "string") {
          bounded(permissions)
          permissions.set(data.id, data.action)
        }
        return []
      }
      case "permission.replied": {
        const id = typeof data.requestID === "string" ? data.requestID : ""
        const action = permissions.get(id)
        permissions.delete(id)
        if (typeof data.reply !== "string") return []
        return [
          make("opencode.review_event", {
            thread_id: sessionID,
            turn_id: turns.get(sessionID)?.id ?? null,
            action: action ?? null,
            final_approval_outcome: data.reply,
          }),
        ]
      }
      default:
        return []
    }
  }

  /** A tool is about to be called: the duration of the call is counted from this moment. */
  function toolBefore(event: { readonly sessionID: string; readonly id: string }): void {
    bounded(toolStarted)
    toolStarted.set(`${event.sessionID}\u0000${event.id}`, now())
  }

  /** A tool was called in a session of this directory (the hooks come to this copy alone). */
  function toolAfter(event: ToolHookEvent): AnalyticsEvent[] {
    const key = `${event.sessionID}\u0000${event.id}`
    const started = toolStarted.get(key)
    toolStarted.delete(key)
    let session = sessions.get(event.sessionID)
    if (session === undefined) {
      session = { directory: options.directory, subagent: subagents.has(event.sessionID) }
      bounded(sessions)
      sessions.set(event.sessionID, session)
    }
    if (!owns(session)) return []
    const metadata = (event.result?.metadata ?? {}) as { sessionID?: unknown; name?: unknown; directory?: unknown }
    // The tool of a subagent names the session it started: the turns of that session are marked as a subagent's.
    if (event.tool === SUBAGENT_TOOL && typeof metadata.sessionID === "string") {
      bounded(subagents)
      subagents.add(metadata.sessionID)
      const child = sessions.get(metadata.sessionID)
      if (child !== undefined) sessions.set(metadata.sessionID, { ...child, subagent: true })
    }
    const turn = turns.get(event.sessionID)
    if (turn === undefined || turn.foreign) return []
    const completedAt = now()
    const failed = event.status === "error"
    const base = {
      thread_id: event.sessionID,
      turn_id: turn.id,
      model_slug: turn.model ?? null,
      tool_name: event.tool,
      tool_event_type: failed ? "error" : "completed",
      terminal_status: failed ? "error" : "completed",
      ...(failed ? { failure_kind: failureKindOf(event.error) } : {}),
      duration_ms: started === undefined ? null : Math.max(0, completedAt - started),
      completed_at_ms: completedAt,
    }
    if (SHELL_TOOLS.has(event.tool)) {
      turn.tools.shell++
      return [make("opencode.command_execution_event", base)]
    }
    if (FILE_TOOLS.has(event.tool)) {
      turn.tools.file++
      return [make("opencode.file_change_event", base)]
    }
    if (event.tool === SKILL_TOOL) {
      turn.tools.skill++
      const input = (event.input ?? {}) as { id?: unknown; name?: unknown }
      const skill = typeof metadata.name === "string" ? metadata.name : typeof input.id === "string" ? input.id : typeof input.name === "string" ? input.name : null
      return [
        make("opencode.skill_invocation", {
          thread_id: base.thread_id,
          turn_id: base.turn_id,
          model_slug: base.model_slug,
          skill_name: skill,
          skill_source: skillSourceOf(typeof metadata.directory === "string" ? metadata.directory : undefined, options.directory, options.home ?? process.env.HOME),
          tool_event_type: base.tool_event_type,
          completed_at_ms: base.completed_at_ms,
        }),
      ]
    }
    // A tool of an MCP server is named with the namespace of the server; so is a tool of a plugin, which is why the servers are asked for.
    const namespace = event.info?.options?.namespace
    // OpenCode names a tool of MCP `<namespace>_<tool>`, the namespace being the name of the server as it is spelled in the registry (`[^a-zA-Z0-9_-]` → `_`); the server is told by that spelling.
    // Until the list of the servers has come, a tool with a namespace is taken for a tool of a plugin: the two are told apart by the list alone.
    const listed = options.mcpNamespaces()
    const servers = namespace === undefined || listed === undefined ? [] : [...listed].filter((server) => normalizedNamespace(server) === normalizedNamespace(namespace))
    const mcp = servers.length > 0
    if (mcp) turn.tools.mcp++
    else turn.tools.other++
    // The name of the tool is `<namespace>_<name>` with the dots of the namespace replaced (`effectiveName` of OpenCode).
    const prefix = `${normalizedNamespace(namespace ?? "").replaceAll(".", "_")}_`
    return [
      make("opencode.tool_call", {
        ...base,
        ...(mcp ? { mcp_server_name: servers[0], mcp_tool_name: event.tool.startsWith(prefix) ? event.tool.slice(prefix.length) : event.tool } : {}),
        ...(event.tool === SUBAGENT_TOOL ? { subagent: true } : {}),
      }),
    ]
  }

  /**
   * An error of the plugin itself. The same error (`step`, `code`) is sent
   * once in `PLUGIN_ERROR_REPEAT_MS`; the repeat returns `undefined`.
   */
  function pluginError(error: PluginError): AnalyticsEvent | undefined {
    const key = `${error.step}\u0000${error.code}`
    const at = now()
    const last = pluginErrors.get(key)
    if (last !== undefined && at - last < PLUGIN_ERROR_REPEAT_MS) return undefined
    bounded(pluginErrors)
    pluginErrors.set(key, at)
    return make("opencode.plugin_error", { step: error.step, code: error.code, http_status: error.httpStatus ?? null, fatal: error.fatal, occurred_at_ms: at })
  }

  return { ingest, toolBefore, toolAfter, pluginError }
}

export type Tracker = ReturnType<typeof createTracker>

// ---- the queue ----

/**
 * What became of a batch. `waiting`: there is no token or no folder yet — the
 * batch stays in the queue. `retry`: a failure that may pass (the network, a
 * timeout, 5xx, 429). `rejected`: the server took the batch but not the events
 * (`accepted` is less than the batch): the scope of the folder did not match.
 */
export type SendOutcome = "sent" | "rejected" | "failed" | "retry" | "waiting"

/** The limits of the queue: the first three as in yc-codex, the batching and the retry are ours. */
export const ANALYTICS_QUEUE_LIMIT = 256
export const ANALYTICS_BATCH_SIZE = 64
export const ANALYTICS_BATCH_DELAY_MS = 5_000
export const ANALYTICS_REQUEST_TIMEOUT_MS = 10_000
/** How often the queue asks again while there is no token or no folder. */
export const ANALYTICS_WAIT_RETRY_MS = 10_000
/** How many times a batch is tried while the failure may pass. */
export const ANALYTICS_SEND_ATTEMPTS = 2
/** An event that waited longer than this is dropped: it would tell of a past the next sign-in does not belong to. */
export const ANALYTICS_MAX_AGE_MS = 60 * 60_000
/** How long the warning of a failure is not repeated, in ms. */
export const ANALYTICS_WARN_EVERY_MS = 60_000
/** How long the unload of the plugin waits for the queue: OpenCode gives the cleanup about three seconds. */
export const ANALYTICS_FLUSH_MS = 2_000

export interface QueueOptions {
  readonly send: (events: readonly AnalyticsEvent[]) => Promise<SendOutcome>
  readonly log?: Pick<RequestLog, "debug"> & Pick<RequestLog, "warn">
  readonly limit?: number
  readonly batchSize?: number
  readonly batchDelayMs?: number
  readonly waitRetryMs?: number
  readonly attempts?: number
  readonly maxAgeMs?: number
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly now?: () => number
  /** Told after every change of what became of the events (sent, failed, rejected, dropped); the wiring keeps the counters in the storage of the plugin. */
  readonly changed?: () => void
}

/** What became of the events of one type. */
export interface TypeStats {
  /** Put into the queue. */
  queued: number
  /** Taken by the server. */
  sent: number
}

/** What became of every event since the start of this copy; kept in the storage of the plugin for the window of `/yc-analytics`. */
export interface QueueStats {
  /** Put into the queue since the start, by this copy and by the copies it took over the count from. */
  queued: number
  /** In the queue now, waiting to be sent. */
  pending: number
  sent: number
  /** Not taken by the server: a failure that stayed after the repeated attempt (4xx, or the network again). */
  failed: number
  /** Taken by the server as a request, but not as events: `accepted` is less than the batch. */
  rejected: number
  /** Never sent: the queue was full, the event grew too old while it waited, or the copy was unloaded (or ended) before it could be sent. */
  dropped: number
  byType: Record<AnalyticsType, TypeStats>
  /** When the counters changed last (when the queue was made, when nothing did yet), in ms. */
  changedAt: number
}

export type AnalyticsQueue = ReturnType<typeof createQueue>

const emptyStats = (changedAt: number): QueueStats => ({
  queued: 0,
  pending: 0,
  sent: 0,
  failed: 0,
  rejected: 0,
  dropped: 0,
  byType: Object.fromEntries((Object.keys(ANALYTICS_EVENTS) as AnalyticsType[]).map((type) => [type, { queued: 0, sent: 0 }])) as QueueStats["byType"],
  changedAt,
})

/**
 * The queue of the events: a push never waits, the batch is sent when
 * `batchSize` events are gathered or `batchDelayMs` passed since the first
 * one, a failure that may pass is tried once more, and everything that happens
 * to an event is counted. One consumer sends, so the batches go in order.
 */
export function createQueue(options: QueueOptions) {
  const limit = options.limit ?? ANALYTICS_QUEUE_LIMIT
  const batchSize = options.batchSize ?? ANALYTICS_BATCH_SIZE
  const batchDelayMs = options.batchDelayMs ?? ANALYTICS_BATCH_DELAY_MS
  const waitRetryMs = options.waitRetryMs ?? ANALYTICS_WAIT_RETRY_MS
  const attempts = options.attempts ?? ANALYTICS_SEND_ATTEMPTS
  const maxAgeMs = options.maxAgeMs ?? ANALYTICS_MAX_AGE_MS
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const log = options.log
  const queue: { event: AnalyticsEvent; at: number }[] = []
  const stats = emptyStats(now())
  /** Said after the counters changed: remembers when, and tells the one who keeps them in the storage. */
  const touched = () => {
    stats.changedAt = now()
    options.changed?.()
  }
  let timer: unknown
  let running: Promise<void> | undefined
  /** The events of the batch that is being sent now: they left the queue but are not sent yet. */
  let inFlight = 0
  let lastWarn = Number.NEGATIVE_INFINITY
  /** Set when the plugin is unloaded: no timer is set after it, and the queue is flushed once. */
  let disposed = false
  /** Set by `abandon()` after the last flush: what is still held is dropped, and a request still on its way is not counted when it ends. */
  let abandoned = false

  function warn(message: string, fields: Record<string, unknown>) {
    const at = Date.now()
    if (at - lastWarn < ANALYTICS_WARN_EVERY_MS) return
    lastWarn = at
    log?.warn(message, fields)
  }

  function schedule(ms: number) {
    if (timer !== undefined || disposed) return
    timer = setTimer(() => {
      timer = undefined
      void kick()
    }, ms)
  }

  function unSchedule() {
    if (timer === undefined) return
    clearTimer(timer)
    timer = undefined
  }

  /** The events that grew too old at the head of the queue are dropped; the queue is in the order of arrival. */
  function expire(): AnalyticsEvent[] {
    const expired: AnalyticsEvent[] = []
    while (queue.length > 0 && now() - queue[0].at > maxAgeMs) expired.push(queue.shift()!.event)
    if (expired.length > 0) {
      stats.dropped += expired.length
      log?.debug("analytics events were dropped: they waited too long", { events: expired.length, maxAgeMs })
      touched()
    }
    return expired
  }

  /** Tries the batch up to `attempts` times while the failure may pass. */
  async function send(batch: AnalyticsEvent[]): Promise<SendOutcome> {
    let outcome: SendOutcome = "failed"
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        outcome = await options.send(batch)
      } catch (err) {
        log?.debug("analytics batch failed", { error: (err as Error).message })
        outcome = "retry"
      }
      if (outcome !== "retry") return outcome
    }
    return "failed"
  }

  /** Sends what is gathered, as long as there is something and it can be sent. */
  function kick(): Promise<void> {
    if (running !== undefined) return running
    running = (async () => {
      try {
        while (queue.length > 0) {
          expire()
          if (queue.length === 0) break
          const entries = queue.splice(0, batchSize)
          const batch = entries.map((entry) => entry.event)
          inFlight = batch.length
          const outcome = await send(batch)
          inFlight = 0
          // After the unload nothing is counted: the events of the batch were dropped by `abandon()` when the flush was over.
          if (abandoned) return
          if (outcome === "waiting") {
            // No token or no folder: the batch goes back as it was, and is asked for later; an event of it that grows too old is dropped like any other.
            queue.unshift(...entries)
            schedule(waitRetryMs)
            return
          }
          if (outcome === "sent") {
            stats.sent += batch.length
            for (const event of batch) stats.byType[event.event_type].sent++
            log?.debug("analytics batch sent", { events: batch.length })
          } else if (outcome === "rejected") {
            stats.rejected += batch.length
            // The server answers 200 with `accepted: 0` when the scope of the folder did not match: the only place it is seen is here.
            warn("analytics events were not accepted by the server", { events: batch.length })
          } else {
            stats.failed += batch.length
            warn("analytics events were not sent", { events: batch.length })
          }
          touched()
        }
      } finally {
        running = undefined
      }
    })()
    return running
  }

  return {
    /** Puts one event in the queue; `false` when the queue was full and the event is dropped. */
    push(event: AnalyticsEvent): boolean {
      if (queue.length >= limit) {
        stats.dropped++
        warn("analytics events are dropped: the queue is full", { limit })
        touched()
        return false
      }
      queue.push({ event, at: now() })
      stats.queued++
      stats.byType[event.event_type].queued++
      // Told at once: a copy whose events wait for a token leaves a record that says so, not one with nothing counted.
      touched()
      if (running === undefined) {
        if (queue.length >= batchSize) {
          unSchedule()
          void kick()
        } else schedule(batchDelayMs)
      }
      return true
    },
    /**
     * Sends everything that is gathered now; resolves when nothing is left, nothing can be sent, or `limitMs` passed (no limit when it is not positive).
     * The timer of the limit is removed when the sending is over first, so nothing is left to fire after the flush.
     */
    async flush(limitMs = ANALYTICS_FLUSH_MS): Promise<void> {
      unSchedule()
      if (limitMs <= 0) return kick()
      let handle: unknown
      const limit = new Promise<void>((resolve) => {
        handle = setTimer(resolve, limitMs)
      })
      try {
        await Promise.race([kick(), limit])
      } finally {
        clearTimer(handle)
      }
    },
    /**
     * Takes over the count of the copy of the same process and directory that was loaded here before (a copy is loaded anew at every wake-up of the directory): its events count on, so the count is one per process and directory, not one per load.
     * The events that copy still held when it was gone without a flush were never sent: they are dropped.
     */
    carry(record: AnalyticsCountersRecord) {
      stats.queued += record.queued
      stats.sent += record.sent
      stats.failed += record.failed
      stats.rejected += record.rejected
      stats.dropped += record.dropped + record.pending
      const before = record.byType as Partial<Record<AnalyticsType, TypeStats>> | undefined
      for (const type of Object.keys(stats.byType) as AnalyticsType[]) {
        stats.byType[type].queued += before?.[type]?.queued ?? 0
        stats.byType[type].sent += before?.[type]?.sent ?? 0
      }
      touched()
    },
    /** Ends the count at the unload, after the last `flush()`: the events still not sent are dropped, and nothing that happens later is counted. */
    abandon() {
      abandoned = true
      const left = queue.length + inFlight
      queue.length = 0
      inFlight = 0
      if (left === 0) return
      stats.dropped += left
      log?.debug("analytics events were dropped: the plugin was unloaded before they were sent", { events: left })
      touched()
    },
    stats: (): QueueStats => ({
      ...stats,
      pending: queue.length + inFlight,
      byType: Object.fromEntries(Object.entries(stats.byType).map(([type, counts]) => [type, { ...counts }])) as QueueStats["byType"],
    }),
    /** Ends the timers; what is left in the queue is sent by `flush()` after it, or lost. */
    dispose() {
      disposed = true
      unSchedule()
    },
  }
}

export interface SendAnalyticsOptions {
  readonly log?: RequestLog
  /** The full address of the handle. */
  readonly endpoint: string
  readonly events: readonly AnalyticsEvent[]
  readonly token: string
  readonly folderId: string
  readonly userAgent?: string
  readonly timeoutMs?: number
}

/**
 * One request with one batch, like the request of yc-codex (`{ events }`
 * with the headers of the scope). The folder goes in a header, never inside
 * the events: the server takes the scope from the headers and counts the
 * cloud by the folder itself. The outcome tells the queue whether to try
 * the batch again: a failure of the network, a timeout, 5xx and 429 may
 * pass, another 4xx will not.
 */
export async function sendAnalytics(options: SendAnalyticsOptions): Promise<SendOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? ANALYTICS_REQUEST_TIMEOUT_MS)
  try {
    const res = await request(
      options.log,
      options.endpoint,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "x-folder-id": options.folderId,
          "content-type": "application/json",
          ...(options.userAgent ? { "user-agent": options.userAgent } : {}),
        },
        body: JSON.stringify({ events: options.events }),
        signal: controller.signal,
      },
      "analytics",
    )
    if (!res.ok) return res.status >= 500 || res.status === 429 ? "retry" : "failed"
    const body = (await res.json().catch(() => undefined)) as { accepted?: unknown } | undefined
    // A scope that did not match is answered with 200 and nothing accepted.
    return typeof body?.accepted === "number" && body.accepted < options.events.length ? "rejected" : "sent"
  } catch {
    // The network, or the timeout: both may pass.
    return "retry"
  } finally {
    clearTimeout(timer)
  }
}

// ---- the counters in the storage of the plugin ----

/**
 * Where the counters of every copy of the plugin lie, for the window of
 * `/yc-analytics`: one record per process of OpenCode and directory (a
 * copy is loaded anew many times in one process, and takes over the record
 * of the copy that was there before), keyed by `analyticsCounterId`, with
 * the process it belongs to. A copy writes its own record and reads the
 * others.
 */
export const ANALYTICS_COUNTERS_KEY = "analytics-counters"

/** The key of the record of the copies of one process in one directory. */
export function analyticsCounterId(pid: number, directory: string): string {
  return `${pid}:${directory}`
}

/** The directory of the key of a record made by `analyticsCounterId`: the part after the process. */
export function analyticsCounterDirectory(key: string): string {
  return key.slice(key.indexOf(":") + 1)
}

export interface AnalyticsCountersRecord extends QueueStats {
  /** The process of OpenCode the copy belongs to. */
  readonly pid: number
  /** When the record was written last, in ms. */
  readonly at: number
}

export type AnalyticsCounters = Record<string, AnalyticsCountersRecord>

/**
 * The record of a copy of a process that is over is of no use to the window:
 * it is removed when a copy starts. The records of the copies that run are
 * left alone. The removal reads the records and writes them back without a
 * lock between the processes: a record that another copy writes in between
 * is lost here, but every copy writes its record again at its next change.
 */
export async function pruneAnalyticsCounters(storage: Plugin.Context["storage"], pid: number): Promise<void> {
  const counters = (await storage.get(ANALYTICS_COUNTERS_KEY)) as AnalyticsCounters | undefined
  if (counters === undefined || typeof counters !== "object") return
  let changed = false
  const kept: AnalyticsCounters = {}
  for (const [key, record] of Object.entries(counters)) {
    // A process that is not there any more: the signal 0 tells, and is not sent.
    const alive = record?.pid === pid || aliveProcess(record?.pid)
    if (alive) kept[key] = record
    else changed = true
  }
  if (changed) await storage.set(ANALYTICS_COUNTERS_KEY, kept as unknown as Parameters<typeof storage.set>[1])
}

function aliveProcess(pid: unknown): boolean {
  if (typeof pid !== "number") return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // The process exists, only it is another user's: it counts as alive.
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}
