import type { TokenEvent, TokenManagerHost, TokenState } from "../../../src/token.js"

export interface FakeHost {
  readonly host: TokenManagerHost
  /** The plugin-scoped storage, shared when several managers must see one token. */
  readonly store: Map<string, TokenState>
  readonly events: TokenEvent[]
  readonly logs: { message: string; data?: Record<string, unknown> }[]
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
    emit: async (event) => {
      events.push(event)
    },
    log: (message, data) => {
      logs.push({ message, data })
    },
  }
  return { host, store, events, logs }
}
