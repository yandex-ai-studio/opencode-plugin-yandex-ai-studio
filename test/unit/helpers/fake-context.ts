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
  /** The object to pass to `plugin.setup()`. */
  ctx(): Plugin.Context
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
    reloads: () => reloads,
    ctx: () => ctx as unknown as Plugin.Context,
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
