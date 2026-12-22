import type { TokenEvent, TokenManagerHost, TokenState } from "../../../src/token.js"

export interface FakeHost {
  readonly host: TokenManagerHost
  /** The plugin-scoped storage, shared when several managers must see one token. */
  readonly store: Map<string, TokenState>
  readonly events: TokenEvent[]
  readonly logs: { level: string; message: string; data?: Record<string, unknown> }[]
}

/** A token that stays valid for the next 11 hours. */
export function freshToken(token = "t0ken-fresh-0123456789"): TokenState {
  return { token, expiresAt: Date.now() + 11 * 60 * 60 * 1000 }
}

export function fakeHost(store = new Map<string, TokenState>()): FakeHost {
  const events: TokenEvent[] = []
  const logs: FakeHost["logs"] = []
  const host: TokenManagerHost = {
    load: async () => store.get("iam-token"),
    save: async (state) => {
      store.set("iam-token", state)
    },
    remove: async () => {
      store.delete("iam-token")
    },
    emit: async (event) => {
      events.push(event)
    },
    log: {
      debug: (message, data) => void logs.push({ level: "debug", message, data }),
      info: (message, data) => void logs.push({ level: "info", message, data }),
      warn: (message, data) => void logs.push({ level: "warn", message, data }),
      error: (message, data) => void logs.push({ level: "error", message, data }),
    },
  }
  return { host, store, events, logs }
}
