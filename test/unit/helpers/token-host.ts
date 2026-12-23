import type { TokenEvent, TokenManagerHost, TokenState } from "../../../src/token.js"

/** The marks that the instances of the plugin leave each other, as a mutable object (see `TokenMarks` in `src/token.ts`). */
export interface SharedMarks {
  signedOutAt?: number
  failedAttempt?: { at: number; browser: boolean }
}

export interface FakeHost {
  readonly host: TokenManagerHost
  /** The plugin-scoped storage, shared when several managers must see one token. */
  readonly store: Map<string, TokenState>
  /**
   * The marks of the storage, changed in place by the host. Several managers
   * that must act as several windows of OpenCode are given one object.
   */
  readonly marks: SharedMarks
  readonly events: TokenEvent[]
  readonly logs: { level: string; message: string; data?: Record<string, unknown> }[]
}

/** A token that stays valid for the next 11 hours. */
export function freshToken(token = "t0ken-fresh-0123456789"): TokenState {
  return { token, expiresAt: Date.now() + 11 * 60 * 60 * 1000 }
}

export function fakeHost(store = new Map<string, TokenState>(), marks: SharedMarks = {}): FakeHost {
  const events: TokenEvent[] = []
  const logs: FakeHost["logs"] = []
  const host: TokenManagerHost = {
    load: async () => store.get("iam-token"),
    save: async (state) => {
      store.set("iam-token", state)
      // A sign-in ends the sign-out and the failures before it, as in the storage of the plugin.
      delete marks.signedOutAt
      delete marks.failedAttempt
    },
    remove: async () => {
      // The mark comes first, as in the storage of the plugin: a reader never sees neither a token nor a mark.
      marks.signedOutAt = Date.now()
      store.delete("iam-token")
    },
    marks: async () => (marks.failedAttempt !== undefined ? { ...marks, failedAttempt: { ...marks.failedAttempt } } : { ...marks }),
    attemptFailed: async (browser) => {
      marks.failedAttempt = { at: Date.now(), browser }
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
  return { host, store, marks, events, logs }
}
