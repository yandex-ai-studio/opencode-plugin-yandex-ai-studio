/**
 * The life of the window of the sign-in: a finite state machine, kept apart
 * from the rest of the code. The manager of the token (`src/token.ts`) owns
 * the life of the token; this module only says what the window shows.
 *
 * The stage is shared state. The server of OpenCode keeps one copy of the
 * plugin for every directory it works with, and the copies share nothing
 * but the storage of the plugin: the stage lives there, so the window is
 * the same in every window of OpenCode. The copy that leads the sign-in
 * writes the stages `browser`, `account`, `choose`, `retry` and `error`
 * and the return to `closed`; the user closing the window in any window
 * of OpenCode writes `closed` too, with `cancelled` when a sign-in was
 * waited for. A change is told to every window by the event `auth.stage`;
 * a window that starts later asks the method `stage`, for an event is not
 * repeated.
 *
 *            the browser opens        there is a token         the folder is found
 *   closed ──────────────────► browser ─────────────────> account ─────────────────► closed
 *     ▲  ▲                       │                        │   ▲  │ the account has several folders
 *     │  │                       │                        │   │  ▼
 *     │  │                       │ the attempt failed,    │   │ choose ── the folder is chosen ──┐
 *     │  │                       │ and no token is there  ▼   │  ▲                               │
 *     │  │                       │                       retry ─┘  │ a request failed: it is      │
 *     │  │                       ▼                                  asked again, as long as the window is open
 *     │  └────────────────────── browser, account, choose, retry: the user closes the window, and the sign-in is cancelled
 *     └───────────────────────── error: the user closes the window
 *
 * The sign-in is made of a token and the folder of its account. When the
 * folder is not known without the account (the option `folderId` does not
 * name it), the subscriptions are asked for it
 * (`account`); a request that failed is asked again (`retry`) as long as
 * the window is open, and closing the window cancels the sign-in: no
 * token is kept without its folder. An account with several folders asks
 * which one to work with (`choose`): the window offers them until the
 * user chooses one, in whatever window of OpenCode.
 */

/**
 * A folder the account has, as the window of the sign-in offers it. The
 * id and the cloud are those of the subscription; the names come from
 * Resource Manager of Yandex Cloud, and are absent when it did not answer
 * in time.
 */
export interface FolderChoice {
  readonly id: string
  readonly cloudId: string
  /** The name of the folder, as Resource Manager of Yandex Cloud gives it; absent when it did not answer. */
  readonly name?: string
  /** The name of the cloud the folder is in, as Resource Manager gives it; absent when it did not answer. */
  readonly cloudName?: string
}

/** Every stage of the window, in the order of the life of the sign-in. */
export const SIGN_IN_STAGES = ["closed", "browser", "account", "choose", "retry", "error"] as const
export type SignInStageName = (typeof SIGN_IN_STAGES)[number]

/** The stage of the window of the sign-in, as the contract and the storage carry it. */
export type SignInStage =
  | { readonly stage: "closed"; readonly cancelled?: boolean }
  | { readonly stage: "browser"; readonly timeoutMs: number }
  /** The token is there, and the folder of its account is looked for. */
  | { readonly stage: "account" }
  /** The account has several folders, and the user chooses one; the stage is written anew when their names come. */
  | { readonly stage: "choose"; readonly folders: readonly FolderChoice[] }
  /** A request for the account failed and is asked again; `reason` says what failed. */
  | { readonly stage: "retry"; readonly reason: string }
  | { readonly stage: "error"; readonly reason: string; readonly timedOut: boolean }

/** The stage as the storage keeps it: with the moment it was written, in ms. */
export type StoredSignInStage = SignInStage & { readonly at: number }

/**
 * What happened to the sign-in. The stage follows it; nothing else changes
 * the stage.
 */
export type SignInStep =
  /** The browser opened for the sign-in. */
  | { readonly kind: "browser"; readonly timeoutMs: number }
  /** There is a token, and the folder of the account is looked for (the subscriptions are asked). */
  | { readonly kind: "account" }
  /** The account has several folders: they are offered until the user chooses one; the step comes again with their names. */
  | { readonly kind: "choose"; readonly folders: readonly FolderChoice[] }
  /** A request for the account failed and is asked again. */
  | { readonly kind: "retry"; readonly reason: string }
  /** There is a token and its folder: the attempt succeeded, another window signed in, or a token that can still be used was kept. */
  | { readonly kind: "done" }
  /**
   * The attempt ended without a token. `cancelled` is true when the user
   * stopped the sign-in: the window was closed in some window of OpenCode,
   * the browser said so, or the user signed out.
   */
  | { readonly kind: "failed"; readonly reason: string; readonly timedOut: boolean; readonly cancelled: boolean }
  /** The user closed the window in some window of OpenCode. */
  | { readonly kind: "closed" }

/** True while the window is open, in every window of OpenCode alike. */
export function windowOpen(stage: SignInStage | undefined): boolean {
  return stage !== undefined && stage.stage !== "closed"
}

/**
 * True while something is waited for that the user may cancel by closing the
 * window: the sign-in in the browser, the account of the token, or a request
 * for it that is asked again. Only an attempt that is running can be behind
 * it: a window in one of these stages that no process is behind any more
 * is closed at the start of a copy of the plugin (see `closeAbandonedWindow`
 * in `src/index.ts`).
 */
export function waitedFor(stage: SignInStage | undefined): boolean {
  return stage?.stage === "browser" || stage?.stage === "account" || stage?.stage === "choose" || stage?.stage === "retry"
}

/**
 * The stage after the step; `undefined` when the step changes nothing.
 *
 * | Step | The stage becomes |
 * |---|---|
 * | `browser` | `browser` |
 * | `account` | `account` while the window is open; nothing changes while it is closed: the window is not opened for a request that may answer at once |
 * | `retry` | `retry`, and the window opens when it was closed |
 * | `choose` | `choose` with the folders offered, and the window opens when it was closed: nothing goes on without the choice |
 * | `done` | `closed`; nothing changes while the window is closed |
 * | `failed`, cancelled | `closed`: the user stopped the sign-in, and there is nothing to show |
 * | `failed` | `error` while the window is open; nothing changes while it is closed: the failure is reported by a toast |
 * | `closed` | `closed`, with `cancelled` while the browser, the account, the choice or a retry was waited for; nothing changes while the window is closed |
 */
export function nextStage(current: SignInStage | undefined, step: SignInStep): SignInStage | undefined {
  switch (step.kind) {
    case "browser":
      return { stage: "browser", timeoutMs: step.timeoutMs }
    case "account":
      if (!windowOpen(current)) return undefined
      return { stage: "account" }
    case "choose":
      return { stage: "choose", folders: step.folders }
    case "retry":
      return { stage: "retry", reason: step.reason }
    case "done":
      // The window is closed already (the user closed it, and the sign-in
      // that was waited for is cancelled by that): the record keeps what it
      // says, and nothing is announced a second time.
      return current?.stage === "closed" ? undefined : { stage: "closed" }
    case "failed":
      if (step.cancelled) return { stage: "closed" }
      // The window is open somewhere: it stays open with the reason, until the user closes it.
      if (!windowOpen(current)) return undefined
      return { stage: "error", reason: step.reason, timedOut: step.timedOut }
    case "closed":
      // The window is closed already: a second closing changes nothing, and the record keeps
      // saying whether a sign-in was cancelled.
      if (current?.stage === "closed") return undefined
      return { stage: "closed", ...(waitedFor(current) ? { cancelled: true } : {}) }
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
 * The stage as the storage holds it; `undefined` when there is none or
 * when the record is damaged. Older versions wrote the name of their way
 * into the record (`method`); it is not looked at.
 */
export function readSignInStage(value: unknown): StoredSignInStage | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.at !== "number") return undefined
  const at = record.at
  switch (record.stage) {
    case "closed":
      return { stage: "closed", ...(record.cancelled === true ? { cancelled: true } : {}), at }
    case "browser":
      if (typeof record.timeoutMs !== "number") return undefined
      return { stage: "browser", timeoutMs: record.timeoutMs, at }
    case "account":
      return { stage: "account", at }
    case "choose": {
      const folders = readFolderChoices(record.folders)
      return folders === undefined ? undefined : { stage: "choose", folders, at }
    }
    case "retry":
      return typeof record.reason === "string" ? { stage: "retry", reason: record.reason, at } : undefined
    case "error":
      return typeof record.reason === "string" && typeof record.timedOut === "boolean"
        ? { stage: "error", reason: record.reason, timedOut: record.timedOut, at }
        : undefined
    default:
      return undefined
  }
}

/**
 * The folders of the stage `choose` as the storage keeps them: at least
 * one, each with its id and its cloud, the names only as text. `undefined`
 * when the record is not one.
 */
function readFolderChoices(value: unknown): readonly FolderChoice[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const folders: FolderChoice[] = []
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined
    const record = entry as Record<string, unknown>
    if (typeof record.id !== "string" || typeof record.cloudId !== "string") return undefined
    if (record.name !== undefined && typeof record.name !== "string") return undefined
    if (record.cloudName !== undefined && typeof record.cloudName !== "string") return undefined
    folders.push({
      id: record.id,
      cloudId: record.cloudId,
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      ...(typeof record.cloudName === "string" ? { cloudName: record.cloudName } : {}),
    })
  }
  return folders
}
