/**
 * The life of the window of the sign-in: a finite state machine, kept apart
 * from the rest of the code. The manager of the token (`src/token.ts`) owns
 * the life of the token; this module only says what the window shows.
 *
 * The stage is shared state. The server of OpenCode keeps one copy of the
 * plugin for every directory it works with, and the copies share nothing
 * but the storage of the plugin: the stage lives there, so the window is
 * the same in every window of OpenCode. The copy that leads the sign-in
 * writes the stages `browser` and `error` and the return to `closed`; the
 * user closing the window in any window of OpenCode writes `closed` too,
 * with `cancelled` when a sign-in was waited for. A change is told to
 * every window by the event `auth.stage`; a window that starts later asks
 * the method `stage`, for an event is not repeated.
 *
 *            the browser opens              there is a token
 *   closed ───────────────────► browser ─────────────────────► closed
 *     ▲  ▲                        │
 *     │  │                        │ the attempt failed, and no token is there
 *     │  │                        ▼
 *     │  │                      error ──────── the user closes the window ───► closed
 *     │  │
 *     │  └──── the user closes the window: the sign-in is cancelled
 *     └───── the user closed it while the reason of a failure was shown
 *
 * The sign-in that asks the subscriptions (`/v1/subscriptions`) has stages
 * of its own when it comes: the data of the account is loaded, and the
 * user chooses one of several subscriptions. They are not written by this
 * version, like the reserved stage `retry` (a request that failed is asked
 * again): the window then stays open with the reason, and closing it
 * cancels the wait.
 */

/** How the plugin signs in. */
export type SignInMethod = "yc" | "oauth"

/** Every stage of the window, in the order of the life of the sign-in; `retry` is reserved. */
export const SIGN_IN_STAGES = ["closed", "browser", "retry", "error"] as const
export type SignInStageName = (typeof SIGN_IN_STAGES)[number]

/** The stage of the window of the sign-in, as the contract and the storage carry it. */
export type SignInStage =
  | { readonly stage: "closed"; readonly method: SignInMethod; readonly cancelled?: boolean }
  | { readonly stage: "browser"; readonly method: SignInMethod; readonly profile?: string; readonly timeoutMs: number }
  /** Reserved: not written by this version. */
  | { readonly stage: "retry"; readonly method: SignInMethod; readonly reason: string }
  | { readonly stage: "error"; readonly method: SignInMethod; readonly reason: string; readonly timedOut: boolean }

/** The stage as the storage keeps it: with the moment it was written, in ms. */
export type StoredSignInStage = SignInStage & { readonly at: number }

/**
 * What happened to the sign-in. The stage follows it; nothing else changes
 * the stage.
 */
export type SignInStep =
  /** The browser opened for the sign-in. */
  | { readonly kind: "browser"; readonly method: SignInMethod; readonly profile?: string; readonly timeoutMs: number }
  /** Reserved with the stage `retry`: not written by this version. */
  | { readonly kind: "retry"; readonly method: SignInMethod; readonly reason: string }
  /** There is a token: the attempt succeeded, another window signed in, or a token that can still be used was kept. */
  | { readonly kind: "done"; readonly method: SignInMethod }
  /**
   * The attempt ended without a token. `cancelled` is true when the user
   * stopped the sign-in: the window was closed in some window of OpenCode,
   * the browser said so, or the user signed out.
   */
  | { readonly kind: "failed"; readonly method: SignInMethod; readonly reason: string; readonly timedOut: boolean; readonly cancelled: boolean }
  /** The user closed the window in some window of OpenCode. */
  | { readonly kind: "closed"; readonly method: SignInMethod }

/** True while the window is open, in every window of OpenCode alike. */
export function windowOpen(stage: SignInStage | undefined): boolean {
  return stage !== undefined && stage.stage !== "closed"
}

/**
 * The stage after the step; `undefined` when the step changes nothing.
 *
 * | Step | The stage becomes |
 * |---|---|
 * | `browser` | `browser` |
 * | `retry` | `retry` (reserved) |
 * | `done` | `closed`; nothing changes while the window is closed |
 * | `failed`, cancelled | `closed`: the user stopped the sign-in, and there is nothing to show |
 * | `failed` | `error` while the window is open; nothing changes while it is closed: the failure is reported by a toast |
 * | `closed` | `closed`, with `cancelled` when the browser was open for the sign-in; nothing changes while the window is closed |
 */
export function nextStage(current: SignInStage | undefined, step: SignInStep): SignInStage | undefined {
  switch (step.kind) {
    case "browser":
      return { stage: "browser", method: step.method, ...(step.profile !== undefined ? { profile: step.profile } : {}), timeoutMs: step.timeoutMs }
    case "retry":
      return { stage: "retry", method: step.method, reason: step.reason }
    case "done":
      // The window is closed already (the user closed it, and the sign-in
      // that was waited for is cancelled by that): the record keeps what it
      // says, and nothing is announced a second time.
      return current?.stage === "closed" ? undefined : { stage: "closed", method: step.method }
    case "failed":
      if (step.cancelled) return { stage: "closed", method: step.method }
      // The window is open somewhere: it stays open with the reason, until the user closes it.
      if (!windowOpen(current)) return undefined
      return { stage: "error", method: step.method, reason: step.reason, timedOut: step.timedOut }
    case "closed":
      // The window is closed already: a second closing changes nothing, and the record keeps
      // saying whether a sign-in was cancelled.
      if (current?.stage === "closed") return undefined
      return { stage: "closed", method: step.method, ...(current?.stage === "browser" ? { cancelled: true } : {}) }
  }
}

/** The stage without the moment it was written: what the contract carries. */
export function withoutTime(stage: SignInStage | StoredSignInStage): SignInStage {
  return Object.fromEntries(Object.entries(stage).filter(([name]) => name !== "at")) as SignInStage
}

function byName(stage: SignInStage | StoredSignInStage): string {
  return JSON.stringify(Object.entries(withoutTime(stage)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/** Whether two stages say the same thing, whatever the moment of writing and the order of the fields. */
export function sameSignInStage(a: SignInStage | StoredSignInStage | undefined, b: SignInStage | StoredSignInStage | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return byName(a) === byName(b)
}

/**
 * The stage as the storage holds it; `undefined` when there is none, when it
 * was written in another way of signing in (that sign-in is another
 * plugin's), or when the record is damaged.
 */
export function readSignInStage(value: unknown, method: SignInMethod): StoredSignInStage | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.method !== method || typeof record.at !== "number") return undefined
  const at = record.at
  switch (record.stage) {
    case "closed":
      return { stage: "closed", method, ...(record.cancelled === true ? { cancelled: true } : {}), at }
    case "browser":
      if (typeof record.timeoutMs !== "number") return undefined
      return {
        stage: "browser",
        method,
        ...(typeof record.profile === "string" ? { profile: record.profile } : {}),
        timeoutMs: record.timeoutMs,
        at,
      }
    case "retry":
      return typeof record.reason === "string" ? { stage: "retry", method, reason: record.reason, at } : undefined
    case "error":
      return typeof record.reason === "string" && typeof record.timedOut === "boolean"
        ? { stage: "error", method, reason: record.reason, timedOut: record.timedOut, at }
        : undefined
    default:
      return undefined
  }
}
