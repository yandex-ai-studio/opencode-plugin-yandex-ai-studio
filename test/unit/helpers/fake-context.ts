/**
 * A fake OpenCode plugin context: enough of the real one to run the plugin's
 * `setup()` outside OpenCode, with everything the plugin does recorded.
 *
 * Every emitted RPC event is checked against the contract the plugin
 * registered, the same way the host validates it.
 */
import type { Model, Plugin, Provider } from "@opencode/plugin"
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

export interface FakeContext {
  /** The plugin options for the next `setup()`. */
  options: Record<string, unknown>
  /** The plugin-scoped storage. */
  readonly storage: Map<string, unknown>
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
  /** The screen of connections of OpenCode. */
  readonly integration: FakeIntegration
  /** Makes the context the one of an OpenCode without the screen of connections. */
  withoutIntegration(): void
  /** The object to pass to `plugin.setup()`. */
  ctx(): Plugin.Context
}

/** A connection on the screen of connections of OpenCode. */
export interface FakeConnection {
  readonly type: "credential"
  readonly id: string
  readonly label: string
  readonly method: "key" | "oauth" | "external"
}

export interface FakeIntegration {
  /** The id and the name of every integration the plugin described, in order. */
  readonly described: readonly { readonly id: string; readonly name: string }[]
  /** Every method the plugin registered, in order. */
  readonly methods: readonly { readonly integrationID: string; readonly method: { readonly id: string; readonly type: string; readonly label: string } }[]
  /** The connections the screen keeps for the plugin; a test may fill it in before `setup()`. */
  connections: FakeConnection[]
  /** Every connection the plugin asked the screen to create. */
  readonly connects: readonly { readonly integrationID: string; readonly methodID: string }[]
}

const registration = { dispose: async () => {} }

export function fakeContext(options: Record<string, unknown>, initialStorage: Record<string, unknown> = {}): FakeContext {
  const storage = new Map<string, unknown>(Object.entries(initialStorage))
  const emitted: Emitted[] = []
  const contractViolations: string[] = []
  const providerAdds: ProviderAdd[] = []
  const commands = new Map<string, () => Promise<void>>()
  const hooks = new Map<string, (event: never) => Promise<void>>()
  const handlers: Record<string, (input: never) => Promise<unknown>> = {}
  let definition: Definition | undefined
  let reloads = 0
  const transforms: ((editor: ProviderEditorLike) => void)[] = []

  const described: { id: string; name: string }[] = []
  const methods: { integrationID: string; method: { id: string; type: string; label: string } }[] = []
  const connects: { integrationID: string; methodID: string }[] = []
  const integration: FakeIntegration = { described, methods, connects, connections: [] }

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
              emitted.push({ name, payload })
            },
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
    },
    integration: {
      transform: async (callback: (editor: IntegrationEditorLike) => void) => {
        callback({
          update: (id: string, update: (integration: { id: string; name: string }) => void) => {
            const current = described.find((item) => item.id === id) ?? { id, name: id }
            update(current)
            current.id = id
            if (!described.includes(current)) described.push(current)
          },
          method: {
            update: (input: { integrationID: string; method: { id: string; type: string; label: string } }) => {
              methods.push(input)
            },
          },
        })
        return registration
      },
      get: async () => ({ data: { connections: [...integration.connections] } }),
      connect: {
        // The host creates the connection at once for a method of type `external`.
        external: async (input: { integrationID: string; methodID: string }) => {
          connects.push(input)
          integration.connections.push({
            type: "credential",
            id: `cred_${connects.length}`,
            label: "Yandex Cloud CLI (yc)",
            method: "external",
          })
        },
      },
    },
  }

  return {
    options,
    storage,
    emitted,
    contractViolations,
    providerAdds,
    commands,
    hooks,
    handlers,
    integration,
    withoutIntegration: () => {
      delete (ctx as Partial<typeof ctx>).integration
    },
    reloads: () => reloads,
    ctx: () => ctx as unknown as Plugin.Context,
  }
}

interface IntegrationEditorLike {
  update(id: string, update: (integration: { id: string; name: string }) => void): void
  method: {
    update(input: { integrationID: string; method: { id: string; type: string; label: string } }): void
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

/** Sets the plugin up, returns the cleanup function and makes sure it runs after the test. */
export async function startPlugin(plugin: Plugin.Plugin, context: FakeContext): Promise<() => void> {
  const cleanup = await plugin.setup(context.ctx())
  return () => void cleanup?.()
}

/** Waits until the plugin's background startup work has asked for `reloads` provider reloads. */
export async function untilReloads(context: FakeContext, reloads = 1): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (context.reloads() >= reloads) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`the plugin did not ask for ${reloads} provider reload(s)`)
}

export interface ConsoleOutput {
  readonly log: string[]
  readonly warn: string[]
  readonly error: string[]
}

/** Collects console output of the plugin for one test. */
export function captureConsole(): ConsoleOutput & { restore(): void } {
  const output = { log: [] as string[], warn: [] as string[], error: [] as string[] }
  const real = { log: console.log, warn: console.warn, error: console.error }
  console.log = (...args: unknown[]) => void output.log.push(args.map(String).join(" "))
  console.warn = (...args: unknown[]) => void output.warn.push(args.map(String).join(" "))
  console.error = (...args: unknown[]) => void output.error.push(args.map(String).join(" "))
  return {
    ...output,
    restore: () => Object.assign(console, real),
  }
}
