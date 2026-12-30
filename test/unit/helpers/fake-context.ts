/**
 * A fake OpenCode plugin context: enough of the real one to run the plugin's
 * `setup()` outside OpenCode, with everything the plugin does recorded.
 *
 * Every emitted RPC event is checked against the contract the plugin
 * registered, the same way the host validates it.
 */
import type { Model, Plugin, Provider } from "@opencode/plugin"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { whenWritten } from "../../../src/log.js"
import { validateSchema, type Schema } from "./json-schema.js"

export interface ProviderAdd {
  readonly info: Provider.Info
  readonly models: readonly Model.Info[]
}

export interface Emitted {
  readonly name: string
  readonly payload: unknown
}

/** The subset of the session `retry` event the plugin reads. */
export interface RetryEvent {
  model: { providerID: string }
  error: { status?: number; message?: string }
  attempt: number
  decision: { retry: boolean; delay?: number }
}

interface Definition {
  readonly id: string
  readonly methods: Record<string, { input: Schema; output: Schema }>
  readonly events: Record<string, { schema: Schema }>
}

/**
 * A session of this server of OpenCode as the plugin sees it in the list. The
 * list keeps the order of the array: a test puts the newest session first,
 * the way the host lists them by the time of the update, newest first.
 */
export interface FakeSession {
  id: string
  agent?: string
  /** The session this one serves, when it is a subagent's; a top-level session has none. */
  parentID?: string
  /** Whether the user archived the session. */
  archived?: boolean
  /** The model the session runs with; a session without one runs as the default one. */
  model?: { providerID: string; id: string; variant?: string }
}

/**
 * One plugin in the list of the plugins of the server of OpenCode, as the
 * plugin reads it: what OpenCode loaded it from (a package, a directory),
 * and, for a package, what its check for updates found (`outdated`) or is
 * doing (`updating`).
 */
export interface FakeListedPlugin {
  id: string
  source:
    | { type: "builtin" }
    | { type: "package"; target: string; version?: string; outdated?: true; updating?: true }
    | { type: "local"; path: string }
    | { type: "sdk" }
  features: { server?: true; tui?: true; rpc?: true }
  state: { status: "active" } | { status: "failed"; error: string }
}

/** An agent of OpenCode as the tests see it: the plugin gives its default model to the ones without a model. */
export interface FakeAgent {
  id: string
  mode: "primary" | "subagent"
  hidden: boolean
  model?: { providerID: string; id: string }
}

export interface FakeContext {
  /** The plugin options for the next `setup()`. */
  options: Record<string, unknown>
  /** The directory of this copy of the plugin, as OpenCode gives it (`ctx.location.directory`). */
  readonly directory: string
  /** The names of the servers of MCP as `ctx.mcp.list()` gives them; a test fills them in. */
  mcpServers: string[]
  /** The hooks of the tools the plugin registered, by name (`execute.before`, `execute.after`). */
  readonly toolHooks: Map<string, (event: never) => Promise<void>>
  /**
   * A call of a tool as the hooks of the tools tell it: `execute.before`
   * with the arguments, then `execute.after` with the outcome. The session
   * is the one the call names.
   */
  toolCall(sessionID: string, call: { tool: string; id: string; input?: unknown; status?: "completed" | "error"; error?: unknown; info?: { options?: { namespace?: string } }; result?: { metadata?: unknown } }): Promise<void>
  /**
   * The list of the plugins of the server of OpenCode as the plugin reads
   * it (`ctx.plugin.list()`). The plugin itself is there as a local copy —
   * the way the tests load it — unless a test changes its entry: a package
   * with a mark of OpenCode about a newer version (see `src/plugin-update.ts`).
   */
  readonly listed: FakeListedPlugin[]
  /** The plugin-scoped storage; the same map for the contexts of the windows of one server of OpenCode. */
  readonly storage: Map<string, unknown>
  /** The sessions of this server of OpenCode as the plugin lists them; a test fills them in before the plugin moves them. */
  readonly sessions: FakeSession[]
  /** How many sessions one page of the list holds, as the host lists them (`size`); all of them at once unless a test sets it. */
  readonly pages: { size: number }
  /** Every model the plugin chose for a session, in order. */
  readonly modelSwitches: { sessionID: string; model: { providerID: string; id: string; variant?: string } }[]
  /** Everything the plugin emitted over RPC, in order. */
  readonly emitted: Emitted[]
  /** Contract violations of the emitted events (empty when everything conforms). */
  readonly contractViolations: string[]
  /** Every `editor.add()` of the provider, in order; the last one is current. */
  readonly providerAdds: ProviderAdd[]
  readonly commands: Map<string, () => Promise<void>>
  readonly hooks: Map<string, (event: never) => Promise<void>>
  /** RPC method handlers of the plugin: `status` and `usage`. */
  readonly handlers: Record<string, (input: never) => Promise<unknown>>
  /** How many times the plugin asked for a provider reload. */
  reloads(): number
  /** The agents of OpenCode as they stand now, with the model the plugin gave to the ones without a model of their own. */
  readonly agents: FakeAgent[]
  /** Names the model of an agent the way the config does: the plugin leaves such an agent alone. */
  setAgentModel(id: string, model: { providerID: string; id: string }): void
  /** The default model of the server, as the plugin or a test set it; `undefined` when none is set. */
  defaultModel(): { providerID: string; modelID: string } | undefined
  /** How many times the plugin asked for a reload of the agents, and of the models. */
  agentReloads(): number
  modelReloads(): number
  /** The types of the events of the bus of OpenCode the plugin subscribed to, in order. */
  readonly subscriptions: readonly (readonly string[])[]
  /**
   * Sends an event of the bus of OpenCode to the plugin: what another copy
   * of the plugin in another directory receives from the copy that sent it.
   */
  send(type: string, event?: unknown): void
  /** The object to pass to `plugin.setup()`. */
  ctx(): Plugin.Context
}

const registration = { dispose: async () => {} }

export function fakeContext(
  options: Record<string, unknown>,
  initialStorage: Record<string, unknown> | Map<string, unknown> = {},
  host: { directory?: string } = {},
): FakeContext {
  // Several contexts that must act as several windows of OpenCode are given one map: the copies of the plugin share the storage.
  const storage = initialStorage instanceof Map ? initialStorage : new Map<string, unknown>(Object.entries(initialStorage))
  const directory = host.directory ?? "/project"
  const toolHooks: Map<string, (event: never) => Promise<void>> = new Map()
  const mcpServers: string[] = []
  const emitted: Emitted[] = []
  const contractViolations: string[] = []
  const providerAdds: ProviderAdd[] = []
  const commands = new Map<string, () => Promise<void>>()
  const hooks = new Map<string, (event: never) => Promise<void>>()
  const handlers: Record<string, (input: never) => Promise<unknown>> = {}
  let definition: Definition | undefined
  let reloads = 0
  const sessions: FakeSession[] = []
  const modelSwitches: { sessionID: string; model: { providerID: string; id: string; variant?: string } }[] = []
  const pages = { size: Number.MAX_SAFE_INTEGER }
  const transforms: ((editor: ProviderEditorLike) => void)[] = []
  // The agents and the default model of the server, as OpenCode keeps them: built from the base anew at every
  // read after a change, with every transform of the plugin applied in turn.
  const baseAgents: FakeAgent[] = [
    { id: "build", mode: "primary", hidden: false },
    { id: "plan", mode: "primary", hidden: false },
    { id: "general", mode: "subagent", hidden: false },
    { id: "title", mode: "primary", hidden: true },
  ]
  const agents: FakeAgent[] = []
  const agentTransforms: ((editor: AgentEditorLike) => void)[] = []
  let defaultModel: { providerID: string; modelID: string } | undefined
  const modelTransforms: ((editor: ModelEditorLike) => void)[] = []
  let agentReloads = 0
  let modelReloads = 0
  const agentEditor: AgentEditorLike = {
    list: () => agents,
    get: (id) => agents.find((agent) => agent.id === id),
    default: () => {},
    update: (id, update) => {
      const agent = agents.find((candidate) => candidate.id === id)
      if (agent !== undefined) update(agent)
    },
    remove: () => {},
  }
  const modelEditor: ModelEditorLike = {
    default: {
      get: () => defaultModel,
      set: (providerID, modelID) => {
        defaultModel = { providerID, modelID }
      },
    },
  }
  const applyAgents = () => {
    agents.splice(0, agents.length, ...baseAgents.map((agent) => ({ ...agent })))
    for (const transform of agentTransforms) transform(agentEditor)
  }
  const applyModels = () => {
    defaultModel = undefined
    for (const transform of modelTransforms) transform(modelEditor)
  }
  const subscriptions: (readonly string[])[] = []
  const subscribers: { types: readonly string[]; queue: unknown[]; wake: () => void; over: boolean }[] = []
  const send = (type: string, event: unknown = { type }) => {
    for (const subscriber of subscribers) {
      if (subscriber.types.length > 0 && !subscriber.types.includes(type)) continue
      subscriber.queue.push(event)
      subscriber.wake()
    }
  }
  // The list of the plugins of the server: the plugin itself, loaded from the repository.
  const listed: FakeListedPlugin[] = [
    {
      id: "yandex-ai-studio",
      source: { type: "local", path: join(import.meta.dir, "..", "..", "..") },
      features: { server: true, tui: true, rpc: true },
      state: { status: "active" },
    },
  ]

  const providerEditor: ProviderEditorLike = {
    list: () => [],
    get: () => undefined,
    add: (input) => {
      providerAdds.push(input)
    },
    update: () => {},
    remove: () => {},
    models: { set: () => {}, update: () => {}, remove: () => {} },
  }

  const ctx = {
    options,
    /** What OpenCode tells the plugin about itself; the `User-Agent` of the requests is built from it. */
    app: { name: "opencode", version: "2.5.1", channel: "stable" },
    /** The directory of this copy of the plugin. */
    location: { directory },
    /** The servers of MCP as the host lists them: the name of each. */
    mcp: {
      list: async () => ({ data: mcpServers.map((name) => ({ name, status: "connected" })) }),
    },
    /** The plugins of the server as the host lists them; the plugin finds itself in the list by its id. */
    plugin: {
      list: async () => ({ location: { directory: process.cwd() }, data: listed }),
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
      scan: async () => [],
    },
    rpc: {
      register: async (def: Definition, h: typeof handlers) => {
        definition = def
        for (const [name, handler] of Object.entries(h)) handlers[name] = handler
        return {
          ...registration,
          events: {
            emit: async (name: string, payload: unknown) => {
              const schema = definition?.events[name]?.schema
              if (schema === undefined) contractViolations.push(`"${name}" is not part of the contract`)
              else contractViolations.push(...validateSchema(schema, payload, name))
              // OpenCode rejects an event that carries a field without a value
              // (for example `profile: undefined` without the option `profile`).
              if (payload !== null && typeof payload === "object") {
                for (const [field, value] of Object.entries(payload)) {
                  if (value === undefined) contractViolations.push(`"${name}" carries "${field}" without a value`)
                }
              }
              emitted.push({ name, payload })
            },
          },
        }
      },
    },
    event: {
      // The subscription of the bus, as an async iterable: it ends when the signal is aborted.
      subscribe: async (input: { types?: readonly string[]; signal?: AbortSignal } = {}) => {
        const types = input.types ?? []
        subscriptions.push(types)
        const subscriber = { types, queue: [] as unknown[], wake: () => {}, over: false }
        subscribers.push(subscriber)
        input.signal?.addEventListener(
          "abort",
          () => {
            subscriber.over = true
            subscriber.wake()
          },
          { once: true },
        )
        return {
          [Symbol.asyncIterator]() {
            return {
              next: (): Promise<IteratorResult<unknown>> => {
                if (subscriber.queue.length > 0) return Promise.resolve({ value: subscriber.queue.shift(), done: false })
                if (subscriber.over) return Promise.resolve({ value: undefined, done: true })
                return new Promise((resolve) => {
                  subscriber.wake = () => {
                    subscriber.wake = () => {}
                    resolve(subscriber.queue.length > 0 ? { value: subscriber.queue.shift(), done: false } : { value: undefined, done: true })
                  }
                })
              },
            }
          },
        }
      },
    },
    provider: {
      transform: async (callback: (editor: ProviderEditorLike) => void) => {
        transforms.push(callback)
        callback(providerEditor)
        return registration
      },
      reload: async () => {
        reloads++
        for (const callback of transforms) callback(providerEditor)
      },
    },
    agent: {
      transform: async (callback: (editor: AgentEditorLike) => void) => {
        agentTransforms.push(callback)
        applyAgents()
        return registration
      },
      reload: async () => {
        agentReloads++
        applyAgents()
      },
      list: async () => ({ data: agents.map((agent) => ({ ...agent })) }),
    },
    model: {
      transform: async (callback: (editor: ModelEditorLike) => void) => {
        modelTransforms.push(callback)
        applyModels()
        return registration
      },
      reload: async () => {
        modelReloads++
        applyModels()
      },
    },
    command: {
      transform: async (callback: (editor: { add: (definition: { name: string; execute: () => Promise<void> }) => void }) => void) => {
        callback({
          add: (definition) => {
            commands.set(definition.name, () => definition.execute())
          },
        })
        return registration
      },
    },
    session: {
      hook: async (name: string, callback: (event: never) => Promise<void>) => {
        hooks.set(name, callback)
        return registration
      },
      // The sessions are listed by pages, as the host does: the cursor is the place in the list. Of the filters
      // of the host, the ones the plugin asks with: the newest first (the order of the array), the top-level
      // sessions only, and the ones that are not archived.
      list: async (input: { order?: "asc" | "desc"; parentID?: string | null; archived?: boolean; cursor?: string } = {}) => {
        const chosen = sessions.filter(
          (session) =>
            (input.parentID === undefined || (session.parentID ?? null) === input.parentID) &&
            (input.archived === undefined || Boolean(session.archived) === input.archived),
        )
        const ordered = input.order === "asc" ? [...chosen].reverse() : chosen
        const from = input.cursor === undefined ? 0 : Number(input.cursor)
        const data = ordered.slice(from, from + pages.size).map((session) => ({ ...session }))
        const next = from + pages.size
        return { data, cursor: { previous: null, ...(next < ordered.length ? { next: String(next) } : {}) } }
      },
      switchModel: async (input: { sessionID: string; model: { providerID: string; id: string; variant?: string } }) => {
        const session = sessions.find((candidate) => candidate.id === input.sessionID)
        if (session === undefined) throw new Error("SessionNotFoundError")
        modelSwitches.push(input)
        session.model = input.model
      },
    },
    tool: {
      hook: async (name: string, callback: (event: never) => Promise<void>) => {
        toolHooks.set(name, callback)
        return registration
      },
    },
  }

  return {
    options,
    directory,
    mcpServers,
    toolHooks,
    toolCall: async (sessionID, call) => {
      const base = { sessionID, tool: call.tool, id: call.id, agent: "build", messageID: "msg_1", codemode: false }
      await toolHooks.get("execute.before")?.({ ...base, input: call.input, info: call.info } as never)
      await toolHooks.get("execute.after")?.({ ...base, input: call.input, info: call.info, ...(call.status === "error" ? { status: "error", error: call.error } : { status: "completed", result: call.result ?? {} }) } as never)
    },
    listed,
    storage,
    sessions,
    pages,
    modelSwitches,
    emitted,
    contractViolations,
    providerAdds,
    commands,
    hooks,
    handlers,
    reloads: () => reloads,
    agents,
    setAgentModel: (id, model) => {
      const agent = baseAgents.find((candidate) => candidate.id === id)
      if (agent !== undefined) agent.model = model
      applyAgents()
    },
    defaultModel: () => defaultModel,
    agentReloads: () => agentReloads,
    modelReloads: () => modelReloads,
    subscriptions,
    send,
    ctx: () => ctx as unknown as Plugin.Context,
  }
}

/** The editor of the agents the plugin transforms, as far as the plugin uses it. */
interface AgentEditorLike {
  list(): FakeAgent[]
  get(id: string): FakeAgent | undefined
  default(id: string | undefined): void
  update(id: string, update: (agent: FakeAgent) => void): void
  remove(id: string): void
}

/** The editor of the models the plugin transforms, as far as the plugin uses it. */
interface ModelEditorLike {
  default: {
    get(): { providerID: string; modelID: string } | undefined
    set(providerID: string, modelID: string): void
  }
}

interface ProviderEditorLike {
  list(): never[]
  get(): undefined
  add(input: ProviderAdd): void
  update(): void
  remove(): void
  models: { set(): void; update(): void; remove(): void }
}

/**
 * Sets the plugin up, returns the cleanup function and makes sure it runs after the test.
 * The cleanup returns what the plugin's one does: the unload is awaited by the host, so a test that reads what the unload leaves behind (the log, the last requests) awaits it too.
 */
export async function startPlugin(plugin: Plugin.Plugin, context: FakeContext): Promise<() => Promise<void> | void | undefined> {
  const cleanup = await plugin.setup(context.ctx())
  return () => cleanup?.()
}

/** Waits until the plugin's background startup work has asked for `reloads` provider reloads. */
export async function untilReloads(context: FakeContext, reloads = 1): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (context.reloads() >= reloads) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`the plugin did not ask for ${reloads} provider reload(s)`)
}

export interface PluginLog {
  readonly debug: string[]
  readonly info: string[]
  readonly warn: string[]
  readonly error: string[]
}

const LEVELS = ["debug", "info", "warn", "error"] as const

/**
 * The file of the log of the plugin: under the data directory of the tests
 * (test/setup/log-home.ts). A test removes it before it starts, so that the
 * lines it reads are its own.
 */
export function pluginLogFile(): string {
  return join(process.env.XDG_DATA_HOME ?? "", "opencode", "log", "opencode-yandex-ai-studio.log")
}

/**
 * The lines of the log of the plugin, by level, without the timestamp. A line
 * is written shortly after the call that asked for it: the file is read once
 * every line asked for so far is written.
 */
export async function pluginLog(): Promise<PluginLog> {
  await whenWritten()
  return byLevel(await readFile(pluginLogFile(), "utf8").catch(() => ""))
}

/**
 * Waits for a line of the log of the plugin. The outcome of a sign-in attempt
 * is logged when the round that asked for the token takes the refusal of the
 * attempt, which is later than the event `auth.failed` of the same attempt:
 * a test that reads such a line waits here first, not for the event alone.
 */
export async function untilPluginLog(level: keyof PluginLog, text: string): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if ((await pluginLog())[level].some((line) => line.includes(text))) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`the log of the plugin has no line of the level ${level} with "${text}"`)
}

function byLevel(text: string): PluginLog {
  const log: Record<(typeof LEVELS)[number], string[]> = { debug: [], info: [], warn: [], error: [] }
  for (const line of text.split("\n")) {
    const level = line.match(/^timestamp=\S+ level=(DEBUG|INFO|WARN|ERROR) /)?.[1].toLowerCase() as (typeof LEVELS)[number] | undefined
    if (level !== undefined) log[level].push(line.slice(line.indexOf(" message=") + 1))
  }
  return log
}
