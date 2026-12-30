/**
 * The analytics of the plugin (`src/analytics.ts`, `ANALYTICS.md`): what the
 * tracker makes of the events of OpenCode, how the queue sends the events,
 * and what one request looks like.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import plugin from "../../src/index.js"
import { ANALYTICS_BUS_TYPES, ANALYTICS_COUNTERS_KEY, ANALYTICS_EVENTS, analyticsCounterId, createQueue, createTracker, sendAnalytics, skillSourceOf, type AnalyticsCountersRecord, type AnalyticsEvent, type AnalyticsType, type BusEvent, type ToolHookEvent } from "../../src/analytics.js"
import type { AnalyticsReport } from "../../src/rpc.js"
import { fakeContext, startPlugin, untilReloads } from "./helpers/fake-context.js"
import { ENDPOINT, FOLDER, fixture, stubFetch, type FetchStub, type HttpCall, type Reply } from "./helpers/http.js"

const PROVIDER = "yandex-ai-studio"
const MODEL = `gpt://${FOLDER}/aliceai-llm-flash/latest`
const DIRECTORY = "/project"
const STORAGE_KEY = "iam-token"
const MINUTE = 60_000
/** Lets the promises of the queue run their course. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** A tracker whose ids and clock are the test's: the events are compared as they are made. */
function tracker(options: { directory?: string; mcp?: string[] } = {}) {
  const clock = { at: 1_000_000 }
  let n = 0
  const made = createTracker({
    providerID: PROVIDER,
    directory: options.directory ?? DIRECTORY,
    client: { app_server_client: { product_client_id: "opencode", client_name: "plugin", client_version: "1.0.0" }, runtime: { runtime_os: "linux", runtime_arch: "x64", opencode_version: "2.5.1" } },
    mcpNamespaces: () => new Set(options.mcp ?? []),
    home: "/home/user",
    now: () => clock.at,
    newId: () => `turn-${++n}`,
  })
  return { ...made, clock }
}

/** An event of the bus of OpenCode as the tracker reads it; the directory is the one of the session unless the test says otherwise. */
function bus(type: string, data: Record<string, unknown>, options: { directory?: string | null; created?: number } = {}): BusEvent {
  return { type, created: options.created ?? 1_000_000, ...(options.directory === null ? {} : { location: { directory: options.directory ?? DIRECTORY } }), data }
}

/** A call of a tool as the hooks tell it: before, the call (the clock moves), after. */
function call(t: ReturnType<typeof tracker>, tool: string, options: Partial<ToolHookEvent> & { id?: string; elapsed?: number } = {}) {
  const id = options.id ?? `call_${tool}`
  t.toolBefore({ sessionID: "ses_1", id })
  t.clock.at += options.elapsed ?? 10
  return t.toolAfter({ tool, sessionID: "ses_1", id, status: options.status ?? "completed", input: options.input, info: options.info, result: options.result, error: options.error })
}

describe("the tracker", () => {
  test("a turn on the model of the plugin: the session, the turn, the tool calls and the outcome", () => {
    const t = tracker()
    // The first event of the first turn names no directory: the session is not known yet, and the turn starts with its first step.
    expect(t.ingest(bus("session.execution.started", { sessionID: "ses_1" }, { directory: null }))).toEqual([])
    const opened = t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", agent: "build", started: 999_990, model: { providerID: PROVIDER, id: MODEL } }))
    expect(opened.map((event) => event.event_type)).toEqual(["opencode.session_initialized", "opencode.turn_started"])
    expect(opened[0].event_params).toMatchObject({ thread_id: "ses_1", model: MODEL, created_at: 999, subagent: false })
    expect(opened[0].event_params.app_server_client).toEqual({ product_client_id: "opencode", client_name: "plugin", client_version: "1.0.0" })
    expect(opened[0].event_params.runtime).toEqual({ runtime_os: "linux", runtime_arch: "x64", opencode_version: "2.5.1" })
    expect(opened[1].event_params).toMatchObject({ thread_id: "ses_1", turn_id: "turn-1", started_at: 999 })
    expect(t.ingest(bus("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_1", finish: "tool-calls", tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 } } }, { created: 1_000_500 }))).toEqual([])
    expect(call(t, "shell").map((event) => event.event_type)).toEqual(["opencode.command_execution_event"])
    expect(t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_2", agent: "build", started: 1_000_510, model: { providerID: PROVIDER, id: MODEL } }))).toEqual([])
    expect(t.ingest(bus("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_2", finish: "stop", tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } }, { created: 1_001_000 }))).toEqual([])
    const closed = t.ingest(bus("session.execution.succeeded", { sessionID: "ses_1" }, { directory: null, created: 1_001_100 }))
    expect(closed.map((event) => event.event_type)).toEqual(["opencode.turn_event"])
    expect(closed[0].event_params).toMatchObject({
      thread_id: "ses_1",
      turn_id: "turn-1",
      model: MODEL,
      status: "completed",
      sampling_request_count: 2,
      total_tool_call_count: 1,
      shell_command_count: 1,
      file_change_count: 0,
      mcp_tool_call_count: 0,
      skill_invocation_count: 0,
      // The tokens as yc-codex counts them: the cached input (3 read, 2 written) is in `input_tokens`, the reasoning (1) is in `output_tokens`.
      input_tokens: 20,
      cached_input_tokens: 3,
      cache_write_input_tokens: 2,
      output_tokens: 7,
      reasoning_output_tokens: 1,
      total_tokens: 27,
      duration_ms: 1_110,
      started_at: 999,
      completed_at: 1001,
      subagent: false,
    })
    expect(closed[0].event_params).not.toHaveProperty("reason")
    // The agent of the steps is a name the user chose: it is in no event.
    expect(JSON.stringify(closed)).not.toContain("build")
  })

  test("the second turn of the session is announced without the session again", () => {
    const t = tracker()
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", agent: "build", started: 1_000_000, model: { providerID: PROVIDER, id: MODEL } }))
    t.ingest(bus("session.execution.succeeded", { sessionID: "ses_1" }, { directory: null, created: 1_000_100 }))
    // Now the session is known: the beginning of the turn is seen, and the turn starts with it.
    expect(t.ingest(bus("session.execution.started", { sessionID: "ses_1" }, { directory: null, created: 1_000_200 }))).toEqual([])
    const opened = t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_2", agent: "build", started: 1_000_250, model: { providerID: PROVIDER, id: MODEL } }))
    expect(opened.map((event) => event.event_type)).toEqual(["opencode.turn_started"])
    expect(opened[0].event_params).toMatchObject({ turn_id: "turn-2", started_at: 1000 })
  })

  test("a session of another directory and a turn on the model of another provider send nothing", () => {
    const t = tracker()
    expect(t.ingest(bus("session.step.started", { sessionID: "ses_other", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }, { directory: "/other" }))).toEqual([])
    expect(t.ingest(bus("session.execution.succeeded", { sessionID: "ses_other" }, { directory: null }))).toEqual([])
    // A turn of another provider: even the tool calls in it are not sent.
    expect(t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: "openai", id: "gpt-5" } }))).toEqual([])
    expect(call(t, "shell")).toEqual([])
    expect(t.ingest(bus("session.execution.succeeded", { sessionID: "ses_1" }, { directory: null }))).toEqual([])
    // A tool call in a session that was never seen: it is this copy's, but there is no turn to count it in.
    expect(call(t, "read")).toEqual([])
  })

  test("a tool call outside a turn is not sent, and the hooks of a session of this directory make it this copy's", () => {
    const t = tracker()
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }))
    const read = call(t, "read")
    expect(read.map((event) => event.event_type)).toEqual(["opencode.tool_call"])
    expect(read[0].event_params).toMatchObject({ tool_name: "read", tool_event_type: "completed", terminal_status: "completed", duration_ms: 10, completed_at_ms: 1_000_010 })
    expect(read[0].event_params).not.toHaveProperty("mcp_server_name")
  })

  test("the kinds of the tools: the shell, a file, a skill, a tool of an MCP server, a tool of a plugin with a namespace", () => {
    const t = tracker({ mcp: ["my-server"] })
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }))
    expect(call(t, "bash")[0].event_params).toMatchObject({ tool_name: "bash", tool_event_type: "completed" })
    expect(call(t, "edit")[0].event_type).toBe("opencode.file_change_event")
    const skill = call(t, "skill", { input: { id: "probe" }, result: { metadata: { name: "probe", directory: "/project/.opencode/skills/probe" } } })[0]
    expect(skill.event_type).toBe("opencode.skill_invocation")
    expect(skill.event_params).toMatchObject({ skill_name: "probe", skill_source: "project", tool_event_type: "completed" })
    expect(JSON.stringify(skill)).not.toContain("/project")
    // OpenCode names a tool of an MCP server `<name of the server>_<tool>`, the name of the server keeping its dashes.
    const mcp = call(t, "my-server_search", { info: { options: { namespace: "my-server" } } })[0]
    expect(mcp.event_type).toBe("opencode.tool_call")
    expect(mcp.event_params).toMatchObject({ tool_name: "my-server_search", mcp_server_name: "my-server", mcp_tool_name: "search" })
    // A tool of a plugin is named with a namespace too; it is not a tool of an MCP server.
    const automation = call(t, "automation_create", { info: { options: { namespace: "automation" } } })[0]
    expect(automation.event_params).toMatchObject({ tool_name: "automation_create" })
    expect(automation.event_params).not.toHaveProperty("mcp_server_name")
    const failed = call(t, "shell", { id: "call_failed", status: "error", error: { name: "ToolError", message: "the text of the error" } })[0]
    expect(failed.event_params).toMatchObject({ tool_event_type: "error", terminal_status: "error", failure_kind: "ToolError" })
    expect(JSON.stringify(failed)).not.toContain("the text of the error")
    const closed = t.ingest(bus("session.execution.succeeded", { sessionID: "ses_1" }, { directory: null }))
    expect(closed[0].event_params).toMatchObject({ shell_command_count: 2, file_change_count: 1, mcp_tool_call_count: 1, skill_invocation_count: 1, total_tool_call_count: 5 })
  })

  test("a skill is told apart by where it lives: the project, the user, a plugin", () => {
    expect(skillSourceOf("/project/.opencode/skills/a", "/project", "/home/user")).toBe("project")
    expect(skillSourceOf("/project", "/project", "/home/user")).toBe("project")
    expect(skillSourceOf("/home/user/.agents/skills/a", "/project", "/home/user")).toBe("user")
    expect(skillSourceOf("/home/user/.cache/opencode/plugins/cache/x/skills/a", "/project", "/home/user")).toBe("plugin")
    expect(skillSourceOf("/opt/skills/a", "/project", "/home/user")).toBe("other")
    expect(skillSourceOf(undefined, "/project", "/home/user")).toBe("other")
    // A plugin inside the project or inside the home is a plugin; a project or a home whose own path has `plugins` in it keeps its skills.
    expect(skillSourceOf("/project/node_modules/some-plugin/skills/a", "/project", "/home/user")).toBe("plugin")
    expect(skillSourceOf("/project/plugins/local/skills/a", "/project", "/home/user")).toBe("plugin")
    expect(skillSourceOf("/home/user/plugins/.opencode/skills/a", "/home/user/plugins", "/home/user")).toBe("project")
    expect(skillSourceOf("/home/user/plugins/.agents/skills/a", "/elsewhere", "/home/user/plugins")).toBe("user")
  })

  test("the turn of a session a subagent started is marked so", () => {
    const t = tracker()
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }))
    const spawn = call(t, "subagent", { result: { metadata: { sessionID: "ses_child", status: "running" } } })[0]
    expect(spawn.event_type).toBe("opencode.tool_call")
    expect(spawn.event_params).toMatchObject({ tool_name: "subagent", subagent: true })
    expect(spawn.event_params).not.toHaveProperty("mcp_server_name")
    // The session of the subagent: its turns are sent too, marked as a subagent's.
    const child = t.ingest(bus("session.step.started", { sessionID: "ses_child", assistantMessageID: "msg_c", agent: "general", model: { providerID: PROVIDER, id: MODEL } }))
    expect(child.map((event) => event.event_type)).toEqual(["opencode.session_initialized", "opencode.turn_started"])
    expect(child[0].event_params).toMatchObject({ thread_id: "ses_child", subagent: true })
    expect(child[1].event_params).toMatchObject({ subagent: true })
    // The name of the subagent (the agent of its steps) is in no event.
    expect(JSON.stringify(child)).not.toContain("general")
  })

  test("a failed turn, an interrupted turn and a retry that was scheduled", () => {
    const t = tracker()
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }))
    const retry = t.ingest(bus("session.retry.scheduled", { sessionID: "ses_1", assistantMessageID: "msg_1", attempt: 2, at: 1_000_050, error: { type: "rate_limit", message: "secret", status: 429, retryAfterMs: 1_500 } }))
    expect(retry.map((event) => event.event_type)).toEqual(["opencode.retry_scheduled"])
    expect(retry[0].event_params).toMatchObject({ attempt: 2, error_type: "rate_limit", error_status: 429, retry_after_ms: 1_500, occurred_at_ms: 1_000_000 })
    expect(JSON.stringify(retry)).not.toContain("secret")
    const failed = t.ingest(bus("session.execution.failed", { sessionID: "ses_1", error: { type: "overloaded", message: "secret", status: 503 } }, { directory: null, created: 1_000_600 }))
    expect(failed.map((event) => event.event_type)).toEqual(["opencode.turn_error"])
    expect(failed[0].event_params).toMatchObject({ error_type: "overloaded", error_status: 503, sampling_request_count: 0, subagent: false })
    expect(JSON.stringify(failed)).not.toContain("secret")
    // The next turn is interrupted by the user.
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_2", model: { providerID: PROVIDER, id: MODEL } }))
    const interrupted = t.ingest(bus("session.execution.interrupted", { sessionID: "ses_1", reason: "user" }, { directory: null, created: 1_000_700 }))
    expect(interrupted[0].event_params).toMatchObject({ status: "interrupted", reason: "user" })
  })

  test("a compaction and a question of permission", () => {
    const t = tracker()
    t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: "msg_1", model: { providerID: PROVIDER, id: MODEL } }))
    t.ingest(bus("session.compaction.started", { sessionID: "ses_1", reason: "auto" }, { created: 1_000_100 }))
    const compacted = t.ingest(bus("session.compaction.ended", { sessionID: "ses_1", reason: "auto" }, { created: 1_000_900 }))
    expect(compacted.map((event) => event.event_type)).toEqual(["opencode.compaction_event"])
    expect(compacted[0].event_params).toMatchObject({ turn_id: "turn-1", reason: "auto", status: "completed", duration_ms: 800, started_at_ms: 1_000_100, completed_at_ms: 1_000_900 })
    // A compaction that failed before it was seen starting: the reason comes from its own event, the duration is unknown.
    const failed = t.ingest(bus("session.compaction.failed", { sessionID: "ses_1", reason: "manual", error: { type: "network", message: "secret" } }, { created: 1_001_000 }))
    expect(failed[0].event_params).toMatchObject({ reason: "manual", status: "failed", error_type: "network", duration_ms: null })
    expect(JSON.stringify(failed)).not.toContain("secret")
    expect(t.ingest(bus("permission.asked", { sessionID: "ses_1", id: "perm_1", action: "shell", resources: ["/project/secret-file", "rm -rf /"] }))).toEqual([])
    const review = t.ingest(bus("permission.replied", { sessionID: "ses_1", requestID: "perm_1", reply: "reject", reason: "manual" }, { created: 1_001_100 }))
    expect(review.map((event) => event.event_type)).toEqual(["opencode.review_event"])
    expect(review[0].event_params).toMatchObject({ action: "shell", final_approval_outcome: "reject", turn_id: "turn-1" })
    expect(JSON.stringify(review)).not.toContain("secret-file")
  })

  test("the errors of the plugin: the same error once in ten minutes, another one at once", () => {
    const t = tracker()
    const first = t.pluginError({ step: "quota", code: "failed", httpStatus: 500, fatal: false })
    expect(first?.event_params).toMatchObject({ step: "quota", code: "failed", http_status: 500, fatal: false, occurred_at_ms: 1_000_000 })
    expect(t.pluginError({ step: "quota", code: "failed", httpStatus: 502, fatal: false })).toBeUndefined()
    expect(t.pluginError({ step: "request", code: "http_429", httpStatus: 429, fatal: false })?.event_params).toMatchObject({ step: "request", code: "http_429" })
    t.clock.at += 10 * 60_000
    expect(t.pluginError({ step: "quota", code: "failed", fatal: false })?.event_params).toMatchObject({ http_status: null, occurred_at_ms: 1_600_000 })
  })

  test("the kinds of the events of the bus the plugin reads are the ones it subscribes to", () => {
    expect([...ANALYTICS_BUS_TYPES]).toEqual([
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
    ])
  })

  test("the fields of every event are the ones of the table: none besides them, and each of them is met", () => {
    const t = tracker({ mcp: ["my-server"] })
    const all: AnalyticsEvent[] = []
    const step = (id: string) => void all.push(...t.ingest(bus("session.step.started", { sessionID: "ses_1", assistantMessageID: id, agent: "build", started: 1_000_000, model: { providerID: PROVIDER, id: MODEL } })))
    step("msg_1")
    all.push(...t.ingest(bus("session.step.ended", { sessionID: "ses_1", assistantMessageID: "msg_1", tokens: { input: 10, output: 4, reasoning: 1, cache: { read: 3, write: 2 } } })))
    all.push(...t.ingest(bus("session.retry.scheduled", { sessionID: "ses_1", assistantMessageID: "msg_1", attempt: 2, error: { type: "rate_limit", status: 429, retryAfterMs: 1_500 } })))
    all.push(...t.ingest(bus("session.compaction.started", { sessionID: "ses_1", reason: "auto" })))
    all.push(...t.ingest(bus("session.compaction.ended", { sessionID: "ses_1", reason: "auto" })))
    all.push(...t.ingest(bus("session.compaction.failed", { sessionID: "ses_1", reason: "manual", error: { type: "network", status: 502 } })))
    all.push(...t.ingest(bus("permission.asked", { sessionID: "ses_1", id: "perm_1", action: "shell" })))
    all.push(...t.ingest(bus("permission.replied", { sessionID: "ses_1", requestID: "perm_1", reply: "reject" })))
    all.push(...call(t, "shell"), ...call(t, "edit"), ...call(t, "read"))
    all.push(...call(t, "shell", { id: "call_failed", status: "error", error: { name: "ToolError", message: "the text of the error" } }))
    all.push(...call(t, "edit", { id: "call_edit_failed", status: "error", error: { name: "ToolError", message: "the text of the error" } }))
    all.push(...call(t, "read", { id: "call_read_failed", status: "error", error: { name: "ToolError", message: "the text of the error" } }))
    all.push(...call(t, "skill", { input: { id: "probe" }, result: { metadata: { name: "probe", directory: "/project/.opencode/skills/probe" } } }))
    all.push(...call(t, "my-server_search", { info: { options: { namespace: "my-server" } } }))
    all.push(...call(t, "subagent", { result: { metadata: { sessionID: "ses_child", status: "running" } } }))
    all.push(t.pluginError({ step: "quota", code: "failed", httpStatus: 500, fatal: false })!)
    all.push(...t.ingest(bus("session.execution.succeeded", { sessionID: "ses_1" }, { directory: null })))
    step("msg_2")
    all.push(...t.ingest(bus("session.execution.interrupted", { sessionID: "ses_1", reason: "user" }, { directory: null })))
    step("msg_3")
    all.push(...t.ingest(bus("session.execution.failed", { sessionID: "ses_1", error: { type: "overloaded", status: 503 } }, { directory: null })))

    const common = ["app_server_client", "runtime"]
    /** The fields met in at least one event of the type. */
    const met: Record<string, Set<string>> = {}
    for (const event of all) {
      const allowed = [...ANALYTICS_EVENTS[event.event_type].fields, ...common]
      const keys = Object.keys(event.event_params)
      // No field besides those of the table and the common ones: a field the document does not tell of is not sent.
      expect(keys.filter((key) => !allowed.includes(key))).toEqual([])
      for (const key of keys) (met[event.event_type] ??= new Set()).add(key)
    }
    expect(Object.keys(met).sort()).toEqual(Object.keys(ANALYTICS_EVENTS).sort())
    // Every field of the table is sent by some event: a field of the table that nothing sends is a mistake of the table or of the tracker.
    for (const [type, table] of Object.entries(ANALYTICS_EVENTS)) expect([...met[type]].sort(), type).toEqual([...table.fields, ...common].sort())
  })
})

// ---- the queue ----

type SendAnswer = "sent" | "rejected" | "failed" | "retry" | "waiting" | "throw"

/** The timers of the queue in the hands of the test: what is set is fired when the test says so. */
function manualTimers() {
  const timers: { id: number; ms: number; callback: () => void }[] = []
  let next = 1
  return {
    setTimer: (callback: () => void, ms: number) => {
      const id = next++
      timers.push({ id, ms, callback })
      return id
    },
    clearTimer: (handle: unknown) => {
      const at = timers.findIndex((timer) => timer.id === handle)
      if (at >= 0) timers.splice(at, 1)
    },
    /** Fires every timer that is set, whatever its delay. */
    fire: () => {
      for (const timer of timers.splice(0)) timer.callback()
    },
    delays: () => timers.map((timer) => timer.ms),
  }
}

/** A queue with a clock and timers of the test, and a sender the test answers with (`sent` unless told otherwise). */
function queueWith(options: { batchSize?: number; limit?: number; maxAgeMs?: number; answers?: SendAnswer[] } = {}) {
  const timers = manualTimers()
  const clock = { at: 0 }
  const batches: (readonly AnalyticsEvent[])[] = []
  const answers: SendAnswer[] = [...(options.answers ?? [])]
  const warnings: string[] = []
  const queue = createQueue({
    send: async (events) => {
      batches.push(events)
      const answer = answers.shift() ?? "sent"
      if (answer === "throw") throw new Error("network down")
      return answer
    },
    log: { debug: () => {}, warn: (message) => void warnings.push(message) },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => clock.at,
    ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.maxAgeMs === undefined ? {} : { maxAgeMs: options.maxAgeMs }),
  })
  return { queue, timers, clock, batches, answers, warnings }
}

const event = (n: number): AnalyticsEvent => ({ event_type: "opencode.turn_event", event_params: { n } })

describe("the queue", () => {
  test("every change of the counters is told to the one who keeps them, with the time it happened: a push, a send, a drop", async () => {
    const clock = { at: 1_000 }
    const told: number[] = []
    const queue = createQueue({ send: async () => "sent", changed: () => told.push(queue.stats().changedAt), now: () => clock.at, setTimer: () => 1, clearTimer: () => {} })
    // A push is told at once: a copy whose events wait for a token leaves a record that says so.
    clock.at = 1_100
    queue.push(event(1))
    expect(told).toEqual([1_100])
    clock.at = 1_200
    await queue.flush(0)
    expect(told).toEqual([1_100, 1_200])
    expect(queue.stats()).toMatchObject({ queued: 1, sent: 1, pending: 0 })
    clock.at = 1_300
    queue.push(event(2))
    queue.abandon()
    expect(told).toEqual([1_100, 1_200, 1_300, 1_300])
    expect(queue.stats().changedAt).toBe(1_300)
  })

  test("a batch is sent when it is full, and the rest after the delay of the batch", async () => {
    const { queue, timers, batches } = queueWith({ batchSize: 2 })
    expect(queue.push(event(1))).toBe(true)
    expect(timers.delays()).toEqual([5_000])
    queue.push(event(2))
    await settled()
    expect(batches.map((batch) => batch.map((e) => e.event_params.n))).toEqual([[1, 2]])
    expect(timers.delays()).toEqual([])
    queue.push(event(3))
    expect(timers.delays()).toEqual([5_000])
    timers.fire()
    await settled()
    expect(batches.map((batch) => batch.map((e) => e.event_params.n))).toEqual([[1, 2], [3]])
    expect(queue.stats()).toMatchObject({ queued: 3, pending: 0, sent: 3, failed: 0, rejected: 0, dropped: 0 })
    expect(queue.stats().byType["opencode.turn_event"]).toEqual({ queued: 3, sent: 3 })
  })

  test("a failure that may pass is tried once more; a failure that will not pass is not", async () => {
    const retried = queueWith({ answers: ["retry", "sent"] })
    retried.queue.push(event(1))
    await retried.queue.flush(0)
    expect(retried.batches).toHaveLength(2)
    expect(retried.queue.stats()).toMatchObject({ sent: 1, failed: 0 })
    const failed = queueWith({ answers: ["failed"] })
    failed.queue.push(event(1))
    await failed.queue.flush(0)
    expect(failed.batches).toHaveLength(1)
    expect(failed.queue.stats()).toMatchObject({ sent: 0, failed: 1 })
    expect(failed.warnings).toEqual(["analytics events were not sent"])
    const rejected = queueWith({ answers: ["rejected"] })
    rejected.queue.push(event(1))
    await rejected.queue.flush(0)
    expect(rejected.queue.stats()).toMatchObject({ rejected: 1, failed: 0 })
    expect(rejected.warnings).toEqual(["analytics events were not accepted by the server"])
    // A sender that throws is a failure that may pass: two attempts, then failed.
    const thrown = queueWith({ answers: ["throw", "throw"] })
    thrown.queue.push(event(1))
    await thrown.queue.flush(0)
    expect(thrown.batches).toHaveLength(2)
    expect(thrown.queue.stats()).toMatchObject({ failed: 1 })
  })

  test("without a token the batch waits and is asked for again later", async () => {
    const { queue, timers, batches, answers } = queueWith({ answers: ["waiting"] })
    queue.push(event(1))
    timers.fire()
    await settled()
    expect(batches).toHaveLength(1)
    expect(queue.stats()).toMatchObject({ pending: 1, sent: 0 })
    expect(timers.delays()).toEqual([10_000])
    answers.push("sent")
    timers.fire()
    await settled()
    expect(batches).toHaveLength(2)
    expect(queue.stats()).toMatchObject({ pending: 0, sent: 1 })
  })

  test("a full queue drops what comes, and says it once a minute", () => {
    const full = queueWith({ limit: 2 })
    full.queue.push(event(1))
    full.queue.push(event(2))
    expect(full.queue.push(event(3))).toBe(false)
    expect(full.queue.push(event(4))).toBe(false)
    expect(full.queue.stats()).toMatchObject({ queued: 2, dropped: 2 })
    expect(full.warnings).toEqual(["analytics events are dropped: the queue is full"])
  })

  test("an event that waited too long is dropped when the queue comes to it", async () => {
    const { queue, clock, batches } = queueWith({ maxAgeMs: 1_000 })
    queue.push(event(1))
    clock.at = 2_000
    queue.push(event(2))
    await queue.flush(0)
    // The first event is older than the limit; the second one is sent.
    expect(batches.flat().map((e) => e.event_params.n)).toEqual([2])
    expect(queue.stats()).toMatchObject({ sent: 1, dropped: 1 })
  })

  test("flush waits for the sending, and no longer than told", async () => {
    // The first request hangs until the test lets it go; the next ones answer at once.
    let hang = true
    let finish: () => void = () => {}
    const timers = manualTimers()
    const queue = createQueue({
      send: () => (hang ? new Promise((resolve) => (finish = () => resolve("sent"))) : Promise.resolve("sent")),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    })
    queue.push(event(1))
    const flushed = queue.flush(1_000)
    await settled()
    expect(timers.delays()).toEqual([1_000])
    timers.fire()
    await flushed
    // The limit passed: the request is still on its way, and the event is not lost.
    expect(queue.stats().pending).toBe(1)
    hang = false
    finish()
    await settled()
    expect(queue.stats()).toMatchObject({ pending: 0, sent: 1 })
    // The timer of the limit leaves with the flush, whether it fired or the sending was over first: nothing is left to fire.
    expect(timers.delays()).toEqual([])
    queue.push(event(3))
    const quick = queue.flush(1_000)
    expect(timers.delays()).toEqual([1_000])
    await quick
    expect(timers.delays()).toEqual([])
    expect(queue.stats()).toMatchObject({ sent: 2 })
    // After the unload no timer is set: what comes later is sent by flush alone or lost.
    queue.dispose()
    queue.push(event(2))
    expect(timers.delays()).toEqual([])
    await queue.flush(0)
    expect(queue.stats()).toMatchObject({ sent: 3 })
  })

  test("the count taken over from the copy that was loaded before goes on; the events it was gone with are dropped", async () => {
    const before = queueWith()
    before.queue.push(event(1))
    await before.queue.flush(0)
    expect(before.queue.stats()).toMatchObject({ queued: 1, pending: 0, sent: 1 })
    // The copy is loaded anew in the same process and directory: it takes over the record of the one before.
    const next = queueWith()
    next.queue.carry({ ...before.queue.stats(), pid: process.pid, at: 0 })
    expect(next.queue.stats()).toMatchObject({ queued: 1, pending: 0, sent: 1, dropped: 0 })
    next.queue.push(event(2))
    await next.queue.flush(0)
    expect(next.queue.stats()).toMatchObject({ queued: 2, pending: 0, sent: 2 })
    expect(next.queue.stats().byType["opencode.turn_event"]).toEqual({ queued: 2, sent: 2 })
    // A copy that was gone with events still held: they were never sent, and count as dropped.
    const gone = queueWith()
    gone.queue.carry({ ...next.queue.stats(), queued: 5, pending: 2, sent: 3, pid: process.pid, at: 0 })
    expect(gone.queue.stats()).toMatchObject({ queued: 5, pending: 0, sent: 3, dropped: 2 })
  })

  test("at the end what is not sent is dropped, and a request that ends after it is not counted", async () => {
    let hang = true
    let finish: () => void = () => {}
    const timers = manualTimers()
    const queue = createQueue({
      send: () => (hang ? new Promise((resolve) => (finish = () => resolve("sent"))) : Promise.resolve("sent")),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    })
    queue.push(event(1))
    queue.push(event(2))
    const flushed = queue.flush(1_000)
    await settled()
    timers.fire()
    await flushed
    expect(queue.stats().pending).toBe(2)
    // The unload is over: the two events are dropped, and the record says so.
    queue.abandon()
    expect(queue.stats()).toMatchObject({ pending: 0, sent: 0, dropped: 2, queued: 2 })
    hang = false
    finish()
    await settled()
    // The request ends well after the copy was gone: its events were dropped by then and are not counted twice.
    expect(queue.stats()).toMatchObject({ pending: 0, sent: 0, dropped: 2 })
    // Nothing is dropped when everything was sent.
    const clean = queueWith()
    clean.queue.push(event(1))
    await clean.queue.flush(0)
    clean.queue.abandon()
    expect(clean.queue.stats()).toMatchObject({ sent: 1, dropped: 0 })
  })
})

describe("one request", () => {
  let http: FetchStub
  const calls: HttpCall[] = []
  let reply: Reply = { body: { accepted: 2 } }
  beforeEach(() => {
    calls.length = 0
    reply = { body: { accepted: 2 } }
    http = stubFetch((call) => {
      calls.push(call)
      if ("throws" in reply) throw new TypeError("fetch failed")
      return reply
    })
  })
  afterEach(() => http.restore())

  const options = () => ({ endpoint: `${ENDPOINT}/codex/analytics-events/events`, events: [event(1), event(2)], token: "t0ken-123456789", folderId: FOLDER, userAgent: "opencode/stable/2.5.1/opencode (plugin/1.0.0)" })

  test("the body is the events and the headers are the sign-in and the scope", async () => {
    expect(await sendAnalytics(options())).toBe("sent")
    const call = calls.at(-1)!
    expect(call.method).toBe("POST")
    expect(call.url).toBe(`${ENDPOINT}/codex/analytics-events/events`)
    expect(call.headers.authorization).toBe("Bearer t0ken-123456789")
    expect(call.headers["x-folder-id"]).toBe(FOLDER)
    expect(call.headers["content-type"]).toBe("application/json")
    expect(call.headers["user-agent"]).toBe("opencode/stable/2.5.1/opencode (plugin/1.0.0)")
    expect(JSON.parse(call.body!)).toEqual({ events: [event(1), event(2)] })
  })

  test("the answer tells whether to try again: 5xx, 429 and the network may pass, another 4xx and a batch not accepted may not", async () => {
    const send = (next: Reply) => {
      reply = next
      return sendAnalytics(options())
    }
    expect(await send({ body: { accepted: 2 } })).toBe("sent")
    expect(await send({ body: { accepted: 0 } })).toBe("rejected")
    expect(await send({ body: {} })).toBe("sent")
    expect(await send({ status: 500 })).toBe("retry")
    expect(await send({ status: 429 })).toBe("retry")
    expect(await send({ status: 404 })).toBe("failed")
    expect(await send({ status: 403 })).toBe("failed")
    expect(await send({ throws: true } as unknown as Reply)).toBe("retry")
  })
})

// ---- the plugin sends the analytics ----

async function started(options: Record<string, unknown> = {}, host: { directory?: string } = {}) {
  const context = fakeContext(
    { baseURL: `${ENDPOINT}/`, folderId: FOLDER, yandexCloudEndpoint: null, ...options },
    { [STORAGE_KEY]: { token: "t0ken-stored", expiresAt: Date.now() + 11 * 3_600_000, account: { folderId: FOLDER, subscription: { id: "sub" } } } },
    host,
  )
  const cleanup = await startPlugin(plugin, context)
  await untilReloads(context)
  return { context, cleanup }
}

/** A turn of a session on the model of the plugin, as the bus and the hooks of the tools tell it; the events of the bus come to every copy. */
async function turn(context: ReturnType<typeof fakeContext>, sessionID: string, directory = context.directory) {
  const model = { providerID: PROVIDER, id: MODEL }
  const send = (type: string, location: boolean, data: Record<string, unknown>) =>
    context.send(type, { type, created: Date.now(), ...(location ? { location: { directory } } : {}), data })
  send("session.execution.started", false, { sessionID })
  send("session.step.started", true, { sessionID, assistantMessageID: `${sessionID}-msg`, agent: "build", started: Date.now(), model })
  // The plugin reads the subscription in its own turn: the call of the tool comes after the step is seen.
  await settled()
  await context.toolCall(sessionID, { tool: "shell", id: "call_1", input: { command: "echo secret-command" } })
  send("session.step.ended", true, { sessionID, assistantMessageID: `${sessionID}-msg`, finish: "stop", tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } })
  send("session.execution.succeeded", false, { sessionID })
  await settled()
}

describe("the plugin with the analytics", () => {
  let http: FetchStub
  const analytics: HttpCall[] = []
  /** Whether the fake AI Studio refuses the catalog of the models in this test. */
  let catalogAway = false
  beforeEach(() => {
    analytics.length = 0
    catalogAway = false
    http = stubFetch(async (call) => {
      const path = call.url.slice(ENDPOINT.length)
      if (path === "/codex/analytics-events/events") {
        analytics.push(call)
        return { body: { accepted: (JSON.parse(call.body ?? "{}") as { events?: unknown[] }).events?.length ?? 0 } }
      }
      if (path === "/models-codex") return catalogAway ? { status: 500, body: "the catalog is away" } : { body: fixture("models-codex.json") }
      if (path === "/api/codex/usage") return { body: fixture("usage.json") }
      return { status: 404, body: "unexpected" }
    })
  })
  afterEach(() => http.restore())

  test("the plugin subscribes to the bus and to the hooks of the tools, and sends the turn when it is unloaded", async () => {
    const { context, cleanup } = await started()
    expect(context.subscriptions.some((types) => types.includes("session.step.started"))).toBe(true)
    expect(context.subscriptions.some((types) => types.includes("permission.asked"))).toBe(true)
    expect(context.toolHooks.has("execute.before")).toBe(true)
    expect(context.toolHooks.has("execute.after")).toBe(true)
    await turn(context, "ses_1")
    await cleanup()
    expect(analytics).toHaveLength(1)
    const body = analytics[0].body!
    const sent = (JSON.parse(body) as { events: { event_type: string; event_params: Record<string, unknown> }[] }).events
    expect(sent.map((event) => event.event_type)).toEqual(["opencode.session_initialized", "opencode.turn_started", "opencode.command_execution_event", "opencode.turn_event"])
    expect(sent[3].event_params).toMatchObject({ thread_id: "ses_1", status: "completed", sampling_request_count: 1, shell_command_count: 1 })
    expect(sent[0].event_params.app_server_client).toMatchObject({ client_name: "opencode-yandex-ai-studio" })
    // The request is the one of the models: the token, the folder, the User-Agent of the plugin.
    expect(analytics[0].headers.authorization).toBe("Bearer t0ken-stored")
    expect(analytics[0].headers["x-folder-id"]).toBe(FOLDER)
    expect(analytics[0].headers["user-agent"]).toContain("opencode-yandex-ai-studio/")
    // Nothing of the content of the work and of the directory is in the request.
    expect(body).not.toContain("secret-command")
    expect(body).not.toContain(context.directory)
    // The counters are kept in the storage of the plugin, next to those of the other copies: one record per process and directory.
    const counters = (await context.storage.get("analytics-counters")) as Record<string, { sent: number; dropped: number; pid: number }>
    expect(Object.keys(counters)).toEqual([analyticsCounterId(process.pid, context.directory)])
    expect(Object.values(counters)).toEqual([expect.objectContaining({ sent: 4, dropped: 0, pid: process.pid })])
  })

  test("the copy loaded anew takes over the count of the one before: one record for a process and a directory, however many loads", async () => {
    const context = fakeContext(
      { baseURL: `${ENDPOINT}/`, folderId: FOLDER, yandexCloudEndpoint: null },
      { [STORAGE_KEY]: { token: "t0ken-stored", expiresAt: Date.now() + 11 * 3_600_000, account: { folderId: FOLDER, subscription: { id: "sub" } } } },
    )
    const records = async () => {
      const counters = (await context.storage.get("analytics-counters")) as Record<string, { queued: number; sent: number; dropped: number }>
      return Object.values(counters)
    }
    // The directory wakes up, the plugin is saved: the copy is loaded anew, on the same storage.
    let cleanup = await startPlugin(plugin, context)
    await untilReloads(context)
    await turn(context, "ses_1")
    await cleanup()
    expect(await records()).toEqual([expect.objectContaining({ queued: 4, sent: 4, dropped: 0 })])
    cleanup = await startPlugin(plugin, context)
    // The second copy is subscribed to the bus, which it does after the queue and the token manager are made; the hooks of the tools follow at once.
    const subscriptionsOfAnalytics = () => context.subscriptions.filter((types) => types.includes("session.step.started")).length
    for (let i = 0; i < 1_000 && subscriptionsOfAnalytics() < 2; i++) await settled()
    expect(subscriptionsOfAnalytics()).toBe(2)
    await settled()
    await turn(context, "ses_2")
    await cleanup()
    // One record, with the count of both copies: the record of the first copy is not left behind.
    expect(await records()).toEqual([expect.objectContaining({ queued: 8, sent: 8, dropped: 0 })])
  })

  test("what could not be sent by the end of the unload is counted as dropped", async () => {
    // The handle of the analytics does not answer in time. The stub of `beforeEach` is put away first: a stub made over a stub would be restored to that stub, not to the network guard.
    http.restore()
    http = stubFetch(async (call) => {
      const path = call.url.slice(ENDPOINT.length)
      if (path === "/codex/analytics-events/events") return new Promise<Reply>(() => {})
      if (path === "/models-codex") return { body: fixture("models-codex.json") }
      if (path === "/api/codex/usage") return { body: fixture("usage.json") }
      return { status: 404, body: "unexpected" }
    })
    const { context, cleanup } = await started()
    await turn(context, "ses_1")
    await cleanup()
    const counters = (await context.storage.get("analytics-counters")) as Record<string, { queued: number; sent: number; dropped: number; pending: number }>
    expect(Object.values(counters)).toEqual([expect.objectContaining({ queued: 4, sent: 0, dropped: 4, pending: 0 })])
  }, 10_000)

  test("a turn of a session of another directory is not sent by this copy", async () => {
    const { context, cleanup } = await started()
    await turn(context, "ses_other", "/another/directory")
    await cleanup()
    expect(analytics).toHaveLength(0)
  })

  test("with the analytics switched off nothing is collected and nothing is sent", async () => {
    const off = await started({ analytics: false })
    await turn(off.context, "ses_1")
    await off.cleanup()
    expect(off.context.subscriptions.some((types) => types.includes("session.step.started"))).toBe(false)
    expect(off.context.toolHooks.size).toBe(0)
    expect(analytics).toHaveLength(0)
  })

  test("an error of the plugin becomes an event of the analytics", async () => {
    // The catalog of the models does not answer: the round of the plugin fails, and the failure is told.
    catalogAway = true
    const { context, cleanup } = await started()
    await cleanup()
    const sent = (JSON.parse(analytics[0]?.body ?? "{}") as { events?: { event_type: string }[] }).events ?? []
    expect(sent.map((event) => event.event_type)).toContain("opencode.plugin_error")
  })

  test("the method analytics tells what became of the events of this directory: counts by type, and no event", async () => {
    const { context, cleanup } = await started()
    await turn(context, "ses_1")
    // The batch is not sent yet: it waits for the delay of the batch. What the window shows is the count of the queue.
    const report = (await context.handlers.analytics({ directory: context.directory } as never)) as AnalyticsReport
    expect(report.enabled).toBe(true)
    const { at, ...current } = report.current!
    expect(typeof at).toBe("number")
    expect(current).toEqual({
      pid: process.pid,
      directory: context.directory,
      events: 4,
      pending: 4,
      sent: 0,
      failed: 0,
      rejected: 0,
      dropped: 0,
      // Only the types that had an event, in the order of the table.
      byType: [
        { type: "opencode.session_initialized", events: 1, sent: 0 },
        { type: "opencode.turn_started", events: 1, sent: 0 },
        { type: "opencode.turn_event", events: 1, sent: 0 },
        { type: "opencode.command_execution_event", events: 1, sent: 0 },
      ],
    })
    // The answer has nothing of the events: no thread, no command, no model of the directory's sessions.
    expect(JSON.stringify(report)).not.toContain("ses_1")
    expect(JSON.stringify(report)).not.toContain("secret-command")
    expect(report.others).toEqual([])
    expect(report.error).toBeUndefined()
    await cleanup()
  })

  test("the method analytics lists the records of the other copies from the storage, without its own", async () => {
    const { context, cleanup } = await started()
    // A copy that counted nothing yet has no record: the record of another copy is written beside the one of this copy once it has one.
    await turn(context, "ses_1")
    // The record is written after the change of the counters, in its own turn.
    let counters: Record<string, AnalyticsCountersRecord> | undefined
    for (let i = 0; i < 100 && counters === undefined; i++) {
      await settled()
      counters = (await context.storage.get(ANALYTICS_COUNTERS_KEY)) as Record<string, AnalyticsCountersRecord> | undefined
    }
    expect(Object.keys(counters!)).toEqual([analyticsCounterId(process.pid, context.directory)])
    await context.storage.set(ANALYTICS_COUNTERS_KEY, {
      ...counters,
      [analyticsCounterId(4242, "/home/me/other")]: {
        pid: 4242,
        at: Date.now() - 5 * MINUTE,
        queued: 3,
        pending: 0,
        sent: 3,
        failed: 0,
        rejected: 0,
        dropped: 0,
        byType: { ...Object.fromEntries((Object.keys(ANALYTICS_EVENTS) as AnalyticsType[]).map((type) => [type, { queued: 0, sent: 0 }])), "opencode.turn_event": { queued: 3, sent: 3 } },
      },
    })
    const report = (await context.handlers.analytics({ directory: context.directory } as never)) as AnalyticsReport
    expect(report.others).toHaveLength(1)
    const { at, ...other } = report.others[0]!
    expect(at).toBeLessThan(Date.now())
    expect(other).toEqual({
      pid: 4242,
      directory: "/home/me/other",
      events: 3,
      pending: 0,
      sent: 3,
      failed: 0,
      rejected: 0,
      dropped: 0,
      byType: [{ type: "opencode.turn_event", events: 3, sent: 3 }],
    })
    expect(report.current?.directory).toBe(context.directory)
    await cleanup()
  })

  test("the method analytics answers for the directory the window is open in: from its record in the storage, as another copy counts there", async () => {
    // OpenCode gives the method to the copy of the directory its server was started in, and the window may be open in
    // another one. The copy of that directory writes its record as this one does; the answering copy reads it.
    const { context, cleanup } = await started()
    await turn(context, "ses_1")
    await settled()
    const counters = (await context.storage.get(ANALYTICS_COUNTERS_KEY)) as Record<string, AnalyticsCountersRecord>
    expect(Object.keys(counters)).toEqual([analyticsCounterId(process.pid, context.directory)])
    const record = (pid: number, directory: string, at: number, events: number, sent: number): AnalyticsCountersRecord => ({
      pid,
      at,
      changedAt: at,
      queued: events,
      pending: 0,
      sent,
      failed: events - sent,
      rejected: 0,
      dropped: 0,
      byType: { ...Object.fromEntries((Object.keys(ANALYTICS_EVENTS) as AnalyticsType[]).map((type) => [type, { queued: 0, sent: 0 }])), "opencode.turn_event": { queued: events, sent } } as AnalyticsCountersRecord["byType"],
    })
    const worktree = "/home/me/.local/share/opencode/worktree/abc123/project"
    const otherProcess = "/home/me/other-process"
    await context.storage.set(ANALYTICS_COUNTERS_KEY, {
      ...counters,
      // The copy of the worktree is of this process; the one of another directory, of another process.
      [analyticsCounterId(process.pid, worktree)]: record(process.pid, worktree, Date.now() - MINUTE, 7, 5),
      [analyticsCounterId(4242, otherProcess)]: record(4242, otherProcess, Date.now() - 2 * MINUTE, 2, 2),
    })

    // Asked for the worktree: its record is the one of the directory asked for, and the records of the rest are the others.
    const report = (await context.handlers.analytics({ directory: worktree } as never)) as AnalyticsReport
    expect(report.enabled).toBe(true)
    expect(report.current).toMatchObject({ pid: process.pid, directory: worktree, events: 7, pending: 0, sent: 5, failed: 2, byType: [{ type: "opencode.turn_event", events: 7, sent: 5 }] })
    expect(report.others.map((other) => other.directory).sort()).toEqual([context.directory, otherProcess].sort())
    expect(report.others.find((other) => other.directory === context.directory)).toMatchObject({ pid: process.pid, events: 4, sent: 0 })

    // Asked for a directory where nothing was counted yet: zeros, and that directory is not among the others.
    const fresh = (await context.handlers.analytics({ directory: "/home/me/fresh" } as never)) as AnalyticsReport
    expect(fresh.current).toEqual({ pid: process.pid, directory: "/home/me/fresh", at: 0, events: 0, pending: 0, sent: 0, failed: 0, rejected: 0, dropped: 0, byType: [] })
    expect(fresh.others.map((other) => other.directory).sort()).toEqual([context.directory, worktree, otherProcess].sort())

    // Asked without a directory, as a window that does not know its own yet: the directory of the copy that answers.
    const own = (await context.handlers.analytics({} as never)) as AnalyticsReport
    expect(own.current).toMatchObject({ directory: context.directory, events: 4 })
    expect(own.others.map((other) => other.directory).sort()).toEqual([worktree, otherProcess].sort())
    await cleanup()
  })

  test("the method analytics waits for the count of the copy that was loaded before to be taken over", async () => {
    const context = fakeContext(
      { baseURL: `${ENDPOINT}/`, folderId: FOLDER, yandexCloudEndpoint: null },
      { [STORAGE_KEY]: { token: "t0ken-stored", expiresAt: Date.now() + 11 * 3_600_000, account: { folderId: FOLDER, subscription: { id: "sub" } } } },
    )
    // The first copy counts a turn, sends it and is gone; the second is loaded on the same storage.
    let cleanup = await startPlugin(plugin, context)
    await untilReloads(context)
    await turn(context, "ses_1")
    await cleanup()
    cleanup = await startPlugin(plugin, context)
    // Asked at once, the report already holds the count of the first copy: the take-over is waited for.
    const report = (await context.handlers.analytics({ directory: context.directory } as never)) as AnalyticsReport
    expect(report.current).toMatchObject({ events: 4, sent: 4, pending: 0 })
    await cleanup()
  })

  test("with the analytics switched off the method analytics says so, counts nothing here and still reads the other copies", async () => {
    const off = await started({ analytics: false })
    const report = (await off.context.handlers.analytics({ directory: off.context.directory } as never)) as AnalyticsReport
    expect(report).toEqual({ enabled: false, current: null, others: [] })
    // Another directory asked for is not counted either: the copy that answers is the one that is switched off.
    expect(await off.context.handlers.analytics({ directory: "/home/me/elsewhere" } as never)).toMatchObject({ enabled: false, current: null, others: [] })
    await off.cleanup()
  })

  test("when the records of the other copies cannot be read, the report says so instead of failing", async () => {
    const { context, cleanup } = await started()
    const read = context.storage.get.bind(context.storage)
    context.storage.get = (async (key: string) => {
      if (key === ANALYTICS_COUNTERS_KEY) throw new Error("the storage is closed")
      return read(key)
    }) as typeof context.storage.get
    const report = (await context.handlers.analytics({ directory: context.directory } as never)) as AnalyticsReport
    expect(report.error).toBe("the storage is closed")
    expect(report.others).toEqual([])
    expect(report.current?.events).toBe(0)
    await cleanup()
  })
})
