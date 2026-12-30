import { appendFileSync } from "node:fs"

/**
 * The server part of the probe of `../analytics-events-on-the-bus.md`: which
 * events of the bus of OpenCode a copy of the plugin receives for a turn on
 * the model of the plugin, in which form, and whether the copies of other
 * directories receive them too. Every copy writes one JSON line per fact into
 * one log.
 */
const LOG = process.env.PROBE_LOG ?? "/tmp/opencode/analytics-probe/probe.log"

function log(msg: string, fields: Record<string, unknown> = {}) {
  try {
    appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, msg, ...fields }) + "\n")
  } catch {
    // The log is a scratch file of the experiment; nothing depends on it.
  }
}

/** The kinds of events the analytics of the plugin may use. */
const TYPES = [
  "session.created",
  "session.step.started",
  "session.step.first-token",
  "session.step.ended",
  "session.step.failed",
  "session.usage.updated",
  "session.retry.scheduled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.skill.activated",
  "session.shell.started",
  "session.shell.ended",
  "session.model.selected",
  "permission.asked",
  "permission.replied",
  "location.shutdown",
]

/** The fields of the data of an event that the analytics may take, and the keys of the rest. */
function brief(data: Record<string, unknown>): Record<string, unknown> {
  const shown: Record<string, unknown> = {}
  for (const key of ["sessionID", "assistantMessageID", "agent", "id", "executed", "finish", "reason", "action", "reply", "attempt", "at", "started", "completed", "duration", "tokens", "cost", "model", "source"]) {
    if (data[key] !== undefined) shown[key] = data[key]
  }
  if (data.shell !== undefined) shown.shell = { keys: Object.keys(data.shell as object), status: (data.shell as { status?: unknown }).status }
  if (data.error !== undefined) {
    const error = data.error as { type?: unknown; status?: unknown; message?: unknown }
    shown.error = { type: error.type, status: error.status, message: String(error.message ?? "").slice(0, 200) }
  }
  // The arguments of a tool are a scratch of this experiment (the fake model sends `echo probe` and a skill name).
  if (data.input !== undefined) shown.input = data.input
  if (data.metadata !== undefined) shown.metadataKeys = Object.keys(data.metadata as object)
  if (data.native !== undefined) shown.nativeKeys = Object.keys(data.native as object)
  return shown
}

export default {
  id: "analytics-probe",
  async setup(ctx: any) {
    const dir: string = ctx.location?.directory ?? "?"
    log("setup", { dir })
    void ctx.tool
      .list()
      .then((tools) => log("tools", { dir, tools: tools.map((tool) => `${tool.id}${tool.options?.namespace !== undefined ? `(ns:${tool.options.namespace})` : ""}${tool.options?.codemode === false ? "(no-codemode)" : ""}`) }))
      .catch((err) => log("tools failed", { error: String(err) }))
    // The bus events of a tool carry the id of the call, not the name of the tool: the hooks of the tools do.
    const toolHook = await ctx.tool.hook("execute.after", async (event: any) => {
      log("tool", { dir, tool: event.tool, codemode: event.codemode, sessionID: event.sessionID, messageID: event.messageID, id: event.id, agent: event.agent, status: event.status, infoKeys: event.info === undefined ? undefined : Object.keys(event.info), namespace: event.info?.options?.namespace, metadata: event.result?.metadata, inputKeys: event.input && typeof event.input === "object" ? Object.keys(event.input) : undefined })
    })
    const subscription = new AbortController()
    void (async () => {
      try {
        const stream = await ctx.event.subscribe({ types: TYPES, signal: subscription.signal })
        log("subscribed", { dir })
        for await (const event of stream as AsyncIterable<any>) {
          const data = event.data ?? {}
          log("event", {
            dir,
            type: event.type,
            // Does the event say itself which directory it belongs to?
            location: event.location?.directory ?? null,
            created: event.created,
            dataKeys: Object.keys(data),
            ...brief(data),
          })
        }
      } catch (err) {
        log("subscription ended", { dir, error: String(err), aborted: subscription.signal.aborted })
      }
    })()
    return async () => {
      // How long OpenCode waits for the cleanup of a copy: a line every 500 ms until the process stops waiting.
      const started = Date.now()
      for (let i = 0; i < 60; i++) {
        log("cleanup", { dir, elapsedMs: Date.now() - started })
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      subscription.abort()
      void toolHook.dispose()
    }
  },
}
