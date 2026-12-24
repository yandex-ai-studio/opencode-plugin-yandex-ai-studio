import { spawn as nodeSpawn } from "node:child_process"
import { open, readFile, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Logger } from "./log.js"
import { SIGN_IN_ATTEMPTS_LIMIT } from "./rpc.js"
import { sameSignInStage, type StoredSignInStage } from "./signin-stage.js"

import { createYcTokenSource } from "./token-yc.js"
import { TokenSourceError, type SignOutResult, type TokenSource, type TokenSourceDetails } from "./token-source.js"

/** The way of the source in the log lines about the token: only when it is not `yc`. */
function sourceFields(source: TokenSource): { method?: "yc" | "oauth" } {
  return source.event.method === undefined || source.event.method === "yc" ? {} : { method: source.event.method }
}

export { redact } from "./token-source.js"

/**
 * The account of a token as the subscriptions named it: the folder of the
 * account and the subscription that has it. The manager keeps it with the
 * token and knows nothing about folders: what it is for is in `src/index.ts`.
 */
export interface TokenAccount {
  readonly folderId: string
  /** The subscription the folder comes from, with every field of the answer; the window of `/yc-debug` shows them. */
  readonly subscription: Readonly<Record<string, string>>
}

export interface TokenState {
  readonly token: string
  readonly expiresAt: number
  /**
   * The way the token was made, saved with it in the storage of the plugin:
   * `yc` or the OAuth sign-in. The plugin that signs in another way does not
   * take such a record: the account of the token decides the folder, the
   * models and the quota, and a token of one way must not work with what was
   * found for the other.
   */
  readonly method?: "yc" | "oauth"
  /**
   * What was found for the account of the token (`foundAccount`). A token
   * that only replaces another one without the browser keeps it: the account
   * is the same. A token made through the browser, or by the command of the
   * user (`force()`), has none: the account may be another one, and it is
   * looked for again.
   */
  readonly account?: TokenAccount
}

/**
 * Refresh is serialized across plugin instances with a lock file: OpenCode
 * instantiates the plugin once per location (and a second OpenCode process
 * has its own instances), while the token itself is shared through the
 * plugin storage. Without the lock an expired token makes every instance spawn
 * `yc iam create-token` at once — and `yc` opens a browser login tab per
 * invocation, so the user sees several tabs at startup.
 *
 * The lock tells only that an attempt is running somewhere. What became of it,
 * and the sign-out, are told through the storage (see `TokenMarks`): the
 * instances that waited for the attempt learn of it before they ask for a
 * sign-in themselves.
 */
function refreshLockPath(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user"
  return path.join(os.tmpdir(), `opencode-yandex-ai-studio-${uid}.refresh.lock`)
}

interface LockHolder {
  pid?: number
  startedAt?: number
}

async function readLockHolder(lock: string): Promise<LockHolder | undefined> {
  try {
    return JSON.parse(await readFile(lock, "utf8")) as LockHolder
  } catch {
    return undefined
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

export type TokenEvent =
  | { type: "auth.waiting"; profile?: string; method?: "yc" | "oauth"; timeoutMs: number }
  | { type: "auth.succeeded"; profile?: string; method?: "yc" | "oauth"; expiresAt: number }
  | { type: "auth.failed"; profile?: string; method?: "yc" | "oauth"; reason: string; timedOut: boolean; cancelled: boolean }

/**
 * What became of the last attempt to get a token, once the plugin has stopped
 * asking for a sign-in by itself.
 */
export interface SignInFailure {
  /**
   * `signed-out`: there is no sign-in, and nobody is asked for one in this
   * window: the browser was opened and the sign-in did not happen, the user
   * signed out (in this or in another window), or another window was asked
   * for the sign-in and did not complete it.
   * `failed`: the attempt broke before the browser was opened (`yc` is not
   * installed, no network), so the user was not asked for anything.
   */
  readonly kind: "signed-out" | "failed"
  /** What happened, in full: for the window of `/yc-debug`. */
  readonly reason: string
}

/**
 * What the instances of the plugin (the windows of OpenCode) tell each other
 * through its storage. An instance takes a mark into account only when it
 * was running at the time: one that started later (a new start of OpenCode)
 * signs in by itself again.
 */
export interface TokenMarks {
  /** When the user signed out in an instance of the plugin, in ms. */
  readonly signedOutAt?: number
  /**
   * The last attempt of an instance of the plugin that ended without a
   * token: when, in ms; whether that attempt had opened the browser; and,
   * when it had, how many browser sign-ins in a row ended without a sign-in
   * up to this one (`browserSignIns`, in every window of OpenCode alike) and
   * whether the user stopped it (`cancelled`).
   */
  readonly failedAttempt?: {
    readonly at: number
    readonly browser: boolean
    readonly cancelled?: boolean
    readonly browserSignIns?: number
  }
  /**
   * The stage of the window of the sign-in as the storage holds it (see
   * `src/signin-stage.ts`). The window is closed by the user in any window
   * of OpenCode: the copy whose browser is open for the sign-in learns of it
   * from here and cancels the sign-in.
   */
  readonly window?: StoredSignInStage
}

/**
 * The limit of the browser sign-ins in a row that ended without a sign-in
 * is part of the contract (`src/rpc.ts`): the window of `/yc-debug` shows
 * the count against it. Only attempts that opened the browser are counted:
 * they are the ones that bother the user. The count is shared by every
 * window of OpenCode (it lives in the storage of the plugin, see
 * `TokenMarks`): a window that is opened later asks for no sign-in by
 * itself because of the failures of the others. A sign-in, the command
 * `/yc-auth` and a new start of OpenCode begin the count again.
 */
export { SIGN_IN_ATTEMPTS_LIMIT }

/** What comes after the count of the browser sign-ins that is full: how to go on. */
const ASK_AGAIN = "Run the /yc-auth command, or start opencode again."
const LIMIT_REACHED = `The browser sign-in did not end in a sign-in ${SIGN_IN_ATTEMPTS_LIMIT} times in a row: the plugin will not ask for a sign-in by itself again. ${ASK_AGAIN}`

/**
 * How often a copy whose browser is open for the sign-in looks whether the
 * user signed out in another window of OpenCode or closed the window of the
 * sign-in there, in ms.
 */
export const SIGN_OUT_WATCH_MS = 1_000

/** The plugin does not ask for a sign-in by itself: `/yc-auth` or a new start of OpenCode starts a new attempt. */
export class SignInStoppedError extends Error {
  constructor(readonly failure: SignInFailure) {
    super(failure.reason)
    this.name = "SignInStoppedError"
  }
}

/** A sign-in was asked for in another window of OpenCode and was not completed while this window waited for it. */
const NOT_COMPLETED_ELSEWHERE =
  "Yandex AI Studio: the sign-in was not completed in another window of OpenCode while this one waited for it. " +
  "Run the /yc-auth command to sign in here, or start opencode again."

/** The user signed out in another window of OpenCode. */
const SIGNED_OUT_ELSEWHERE =
  "Yandex AI Studio: signed out in another window of OpenCode. To sign in run the /yc-auth command, or start opencode again."

/** The window of the sign-in was closed in another window of OpenCode while this one waited for that sign-in: nobody asks for one here. */
const CANCELLED_ELSEWHERE =
  "Yandex AI Studio: the sign-in was cancelled in another window of OpenCode. To sign in run the /yc-auth command, or start opencode again."

/** The browser sign-ins of every window of OpenCode ended without a sign-in, and this instance took no part in them. */
const LIMIT_ELSEWHERE = `Yandex AI Studio: ${LIMIT_REACHED}`

/** The text as one finished sentence, so that another one can follow it. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/**
 * The attempt of another instance of the plugin that ended since `since`
 * opened the browser and did not end in a sign-in. The window that asked is
 * the one to ask again (up to the limit); the windows that only waited for it
 * ask for nothing by themselves, or each of them would open a browser of its
 * own for the same sign-in.
 */
function signInFailedElsewhere(marks: TokenMarks | undefined, since: number): { readonly cancelled: boolean } | undefined {
  const failed = marks?.failedAttempt
  if (failed === undefined || !failed.browser || failed.at < since) return undefined
  return { cancelled: failed.cancelled === true }
}

/**
 * The user closed the window of the sign-in in another window of OpenCode
 * since `since` (in ms): the sign-in this copy waits for in its browser is
 * cancelled.
 */
function windowClosedSince(marks: TokenMarks | undefined, since: number): boolean {
  const stage = marks?.window
  return stage !== undefined && stage.stage === "closed" && stage.cancelled === true && stage.at >= since
}

/**
 * The state of the sign-in, the single place where it is named. Everything
 * the plugin reports about the sign-in (`status`, the window of `/yc-debug`,
 * the indicator in the status line) speaks of one of these.
 *
 * | State | When |
 * |---|---|
 * | `valid` | there is a token that can be used |
 * | `interactive` | `yc` has opened the browser and waits for the sign-in |
 * | `refreshing` | a quiet attempt to get a token is running |
 * | `signed-out` | there is no token: the sign-in was cancelled or not completed in time, the user signed out (`signOut()`, in this or in another window), or another window was asked for the sign-in and did not complete it |
 * | `failed` | there is no token: the attempt broke before the browser was opened |
 * | `expired` | the saved token has expired and no attempt is running |
 * | `missing` | there is no token and no attempt is running |
 *
 * The two states without a sign-in remember the last attempt that failed.
 * What the plugin does next depends on the option `autologin`:
 * - `false`: it makes no attempt of its own. Only `force()` (the command
 *   `/yc-auth`) or a new start of OpenCode starts one.
 * - `true` (the default): a background cause (the periodic check, an answer
 *   401) starts a new attempt, which may open the browser again.
 * Two things make the plugin stop asking by itself before the count is full:
 * - the sign-out by the user (`signOut()`), in this window or in another one,
 *   which the other windows learn of from the storage. It ends with `/yc-auth`,
 *   a new start of OpenCode, or a token that another instance of the plugin
 *   makes meanwhile;
 * - a browser sign-in of another window that ended without a sign-in while
 *   this window waited for it: the asking stays with the window that asked.
 * While a token can still be used, a failed quiet refresh goes on being
 * retried, and none of the two states is ever entered.
 */
export type SignInState = "valid" | "interactive" | "signed-out" | "failed" | "refreshing" | "expired" | "missing"

export const DEFAULT_INTERACTIVE_TIMEOUT_MS = 300_000 // 5 minutes
export const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000 // IAM tokens live 12h
export const DEFAULT_SAFETY_MS = 60 * 60 * 1000 // refresh 1h before expiry
export const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60 * 1000

export interface TokenManagerOptions {
  /**
   * Where the token comes from. Without it the source is the Yandex Cloud CLI,
   * made from the options `profile`, `ycBin`, `quietTimeoutMs` and `spawn`.
   */
  readonly source?: TokenSource
  /** `yc` profile; when unset, `yc` runs without `--profile` (its active profile). */
  readonly profile?: string
  readonly ycBin?: string
  readonly quietTimeoutMs?: number
  readonly interactiveTimeoutMs?: number
  readonly tokenTtlMs?: number
  readonly safetyMs?: number
  /** Where the cross-instance refresh lock lives (default: the OS temp dir). */
  readonly lockPath?: string
  /** How `yc` is started (default: `child_process.spawn`). Tests inject a fake. */
  readonly spawn?: typeof nodeSpawn
  /**
   * The token state saved earlier. The manager takes it as its own from the
   * start, so its state is known before the first refresh: the first refresh
   * may wait for `yc`, and until then the manager would report no token.
   */
  readonly initial?: TokenState
  /**
   * Whether the plugin asks for a sign-in by itself again after an attempt
   * failed without a token (default: true). With `false` only `force()`
   * (the command `/yc-auth`) or a new start of OpenCode starts a new attempt.
   */
  readonly autologin?: boolean
}

export interface TokenManagerHost {
  /** Load the persisted token state, if any. */
  load(): Promise<TokenState | undefined>
  /** Persist the token state (plugin-scoped storage). */
  save(state: TokenState): Promise<void>
  /** Forget the token state in the storage (the sign-out). */
  remove(): Promise<void>
  /**
   * The marks that the instances of the plugin leave each other in the
   * storage (see `TokenMarks`). Without the method there are none to read,
   * and the plugin behaves as if it were the only instance.
   */
  marks?(): Promise<TokenMarks>
  /**
   * The attempt that held the refresh lock ended without a token. The other
   * instances learn of it through this (see `TokenMarks`). Answers with the
   * number of browser sign-ins in a row that ended without a sign-in, this
   * one included; `undefined` when the host keeps no marks.
   */
  attemptFailed?(browser: boolean, cancelled: boolean): Promise<number | undefined>
  /**
   * The user asked for a sign-in (`force()`): the count of the browser
   * sign-ins in a row starts again, in every window of OpenCode.
   */
  attemptsForgotten?(): Promise<void>
  /**
   * The account of a token was found (`foundAccount`): the host keeps it
   * where every copy of the plugin finds it with the token. Written for the
   * token it was found with, whatever the token of this manager is by then.
   */
  keepAccount?(token: string, account: TokenAccount): Promise<void>
  /**
   * While this instance waits for the sign-in of another one (see
   * `acquireLock`), it looks at the stage of the window of the sign-in in
   * the storage from time to time. When the stage is not the one this
   * instance saw last, it is said here: the stage is shared by every server
   * of OpenCode through the storage, while the event that announces it
   * travels within one server, so the host tells the stage to the windows of
   * this one.
   */
  stageSeen?(stage: StoredSignInStage): Promise<void>
  /** Emit a lifecycle event (RPC events, logs, ...). */
  emit(event: TokenEvent): Promise<void> | void
  /**
   * The log of the plugin; never pass the raw token here. The transitions
   * of the sign-in go to `info`, the steps in between to `debug`.
   */
  log: Pick<Logger, "debug" | "info" | "warn" | "error">
}

export class TokenManager {
  private readonly source: TokenSource
  private readonly interactiveTimeoutMs: number
  private readonly tokenTtlMs: number
  private readonly safetyMs: number
  private readonly lockPath: string | undefined
  private readonly autologin: boolean
  private readonly host: TokenManagerHost

  private state: TokenState | undefined
  private inflight: Promise<TokenState> | undefined
  private ignoreStorage = false
  /**
   * The token the API has just rejected (`renew()`). It is not taken from
   * the storage again: another window of OpenCode may have saved a new one
   * meanwhile, and that one is used instead of asking for a sign-in.
   */
  private rejected: string | undefined
  /**
   * The token a forced refresh (`force()`) replaces. While that attempt
   * waits for the lock of another instance of the plugin, the token is not
   * taken back from the storage: it may be the very one the API has just
   * rejected. Should the attempt fail, the token is kept as before.
   */
  private replaced: string | undefined
  /**
   * The token the requests keep while the attempt of a forced refresh goes
   * on (see `held()`); set when that attempt begins, and read only while it
   * goes on.
   */
  private standing: string | undefined
  /**
   * True after a sign-out, in this window or in another one: the plugin asks
   * for no sign-in by itself until `/yc-auth`, a new start of OpenCode, or a
   * token that another instance of the plugin makes meanwhile.
   */
  private signedOut = false
  /** When this instance started: a sign-out made before it does not count here (a new start of OpenCode signs in by itself again). */
  private readonly startedAt = Date.now()
  /** The sign-out this instance took into account already, its own or that of another window: it is told of one sign-out once. */
  private appliedSignOut: number | undefined
  private lastError: Error | undefined
  /**
   * The last attempt that failed without leaving a usable token. Whether the
   * plugin then asks for a sign-in by itself is decided by `autologin`.
   * It lives in memory on purpose: a new start tries to sign in again.
   */
  private stopped: SignInFailure | undefined
  /** True while the running attempt has its browser open. */
  private browserOpen = false
  /**
   * True once the running attempt has ended and its event is sent, while
   * only the release of the lock is still awaited. From then the state is
   * the one the event tells about.
   */
  private attemptOver = false
  /** Stops the running attempt while its browser is open; undefined otherwise. */
  private cancelOpen: (() => void) | undefined
  /**
   * The running attempt waits for the refresh lock of another instance of the
   * plugin right now: that one is signing in, perhaps in its browser. Such an
   * attempt asks the user for nothing in this window.
   */
  private waitingElsewhere = false
  /** This attempt waited for the lock of another instance of the plugin, for however short. */
  private waitedForAnother = false
  /** The wait for another instance is to end at once (the sign-out of this window). */
  private stopWaiting = false
  /**
   * The stage of the window of the sign-in as this instance saw it last
   * while waiting for another instance. It lives in memory for that wait
   * alone: it is what was told to the windows of this server, so that the
   * same stage is not told twice.
   */
  private stageSeen: StoredSignInStage | undefined
  /**
   * A browser sign-in was asked for in another window and was not completed
   * while this window waited for it. From then this window asks for no
   * sign-in by itself: the window that asks does so again (up to the limit),
   * and the others would open one browser after another for the same sign-in.
   */
  private handedOver = false
  /**
   * A forced refresh (`force()`) was asked while the attempt of this window
   * waited for another instance: then it asks for the sign-in here itself.
   */
  private askHere = false

  constructor(options: TokenManagerOptions, host: TokenManagerHost) {
    this.interactiveTimeoutMs = options.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
    this.safetyMs = options.safetyMs ?? DEFAULT_SAFETY_MS
    this.lockPath = options.lockPath
    this.autologin = options.autologin ?? true
    this.host = host
    this.state = options.initial
    // How long the browser sign-in may take belongs to the life of the
    // sign-in, so the source is told the number of the manager.
    this.source =
      options.source ??
      createYcTokenSource(
        {
          profile: options.profile,
          ycBin: options.ycBin,
          quietTimeoutMs: options.quietTimeoutMs,
          interactiveTimeoutMs: this.interactiveTimeoutMs,
          spawn: options.spawn,
        },
        host.log,
      )
  }

  /** True when the cached token is fresh enough to use. */
  isValid(state = this.state, now = Date.now()): boolean {
    return state !== undefined && now < state.expiresAt - this.safetyMs
  }

  /** True when the token is fully expired (requests will 401). */
  isExpired(now = Date.now()): boolean {
    return this.state === undefined || now >= this.state.expiresAt
  }

  /** Current token, without refreshing. Undefined when there is none. */
  peek(): string | undefined {
    return this.state?.token
  }

  /**
   * The token for the requests of the plugin (the settings of the provider,
   * the quota, the list of the models). The manager is the only memory of
   * the token in the plugin: the storage is read at every attempt and at
   * every `sync()`, so nothing has to be kept beside it. While a forced
   * refresh (`force()`) goes on, the memory is empty on purpose, and the
   * requests keep the token it replaces (`standing`): they went with it
   * until then.
   */
  held(): string | undefined {
    return this.state?.token ?? (this.inflight === undefined ? undefined : this.standing)
  }

  /**
   * The account of the token was found: the subscriptions named the folder
   * (`src/index.ts` asks them). From now it belongs to the token: the host
   * keeps it where every copy of the plugin finds it, and a token that only
   * replaces this one without the browser keeps it. The token may have
   * changed while the subscriptions were answering: the account is kept for
   * the token it was found with, and is the account of this manager only
   * while that is still its token.
   */
  async foundAccount(token: string, account: TokenAccount): Promise<void> {
    if (this.state?.token === token) this.state = { ...this.state, account }
    await this.host.keepAccount?.(token, account)
  }

  /**
   * Return a usable token. Single-flight: concurrent callers join the same
   * in-flight refresh instead of spawning competing `yc` processes (and
   * competing browser tabs).
   *
   * Once an attempt has failed without a token, this starts another one only
   * while the plugin asks for a sign-in by itself (`autologin` is on and
   * fewer than `SIGN_IN_ATTEMPTS_LIMIT` browser sign-ins in a row ended
   * without one, in every window of OpenCode). Otherwise it throws
   * `SignInStoppedError`, and only `force()` starts a new attempt.
   */
  async ensure(): Promise<TokenState> {
    if (this.isValid()) return this.state!
    if (this.signedOut) return this.pickUpOrStop()
    this.inflight ??= this.doEnsure().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  /**
   * Force a refresh even when the cache is still valid. Starts a new attempt
   * after a failure, and it is the user's doing: the count of the browser
   * sign-ins that ended without one starts again, and so does a sign-out.
   * The stored token is never reused: it may be the very one the API has
   * just rejected.
   */
  async force(): Promise<TokenState> {
    // An attempt whose outcome is already known may still be releasing its
    // lock. It is waited for before anything is forgotten: `ensure()` would
    // join it otherwise and bring back the very token that is being replaced,
    // and the attempt answers with the state it has at its end.
    if (this.inflight !== undefined && this.attemptOver) await this.inflight.catch(() => {})
    if (this.inflight !== undefined) {
      // The attempt of this window goes on, and this one waits for its end:
      // it may be the sign-in of this window, with its browser open. Only
      // when it waits for the sign-in of another window must it ask here.
      if (this.waitingElsewhere) this.askHere = true
      try {
        return await this.inflight
      } catch (err) {
        // It ended without a token, and the user has just asked for one: a
        // new attempt starts below. Not after a sign-out made meanwhile, in
        // this window or in another one: it is the later doing.
        if (this.signedOut) throw err
      }
    }
    this.stopped = undefined
    this.signedOut = false
    this.handedOver = false
    await this.host.attemptsForgotten?.().catch(() => {})
    // The token that is being replaced — the one this window had, or the one
    // in the storage — must not come back while the forced attempt waits for
    // the lock of another window: it may be the very token the API has just
    // rejected. A token another window makes meanwhile is taken; when the
    // attempt fails, the replaced token is kept as before (`fail()`).
    this.replaced = this.state?.token ?? (await this.host.load().catch(() => undefined))?.token
    this.state = undefined
    // The stored token may be the stale one we are rejecting right now:
    // skip the storage fallback once so ensure() really asks for a token.
    this.ignoreStorage = true
    this.host.log.debug("a forced refresh is requested")
    return this.ensure()
  }

  /**
   * A token the API has just rejected is replaced. The token of the storage
   * is taken when it is another one (another window of OpenCode signed in
   * meanwhile); otherwise a new attempt starts, which joins the one that
   * runs (it may be the sign-in of 5 minutes). Unlike `force()` it is a
   * background cause: it starts no attempt once the plugin has stopped
   * asking for a sign-in by itself, and the count of the browser sign-ins
   * goes on.
   */
  async renew(rejected: string): Promise<TokenState> {
    // The rejected token is never taken from the storage again: another
    // window of OpenCode may have saved a new one meanwhile, and that one
    // is used instead of asking for a sign-in.
    this.rejected = rejected
    // The token of this manager is not the one the API rejected: it was
    // renewed or replaced already, and it is used as it is.
    if (this.isValid() && this.state?.token !== rejected) return this.state!
    if (this.state?.token === rejected) this.state = undefined
    // Without a sign-in that the plugin may ask for by itself, the answer 401
    // is only a consequence of having no token: a token of another window is
    // taken when there is one, and otherwise the answer is the refusal.
    return this.ensure()
  }

  /**
   * Whether a background cause (the periodic check, an answer 401) may start
   * an attempt now. The plugin asks by itself while `autologin` is on and
   * fewer than `SIGN_IN_ATTEMPTS_LIMIT` browser sign-ins in a row ended
   * without a sign-in — counted in every window of OpenCode, for the count
   * is shared. An instance that did not fail itself asks for the first time
   * whatever `autologin` says, like a new start of OpenCode. The count is
   * read from the storage of the plugin, so the answer asks for it.
   */
  async asksByItself(): Promise<boolean> {
    // A browser sign-in of another window that ended without a sign-in while
    // this window waited for it: the asking stays with the window that asked.
    if (this.handedOver) return false
    const signIns = (await this.host.marks?.().catch(() => undefined))?.failedAttempt?.browserSignIns ?? 0
    if (signIns < SIGN_IN_ATTEMPTS_LIMIT) return this.stopped === undefined || this.autologin
    // The windows of OpenCode asked `SIGN_IN_ATTEMPTS_LIMIT` times in a row,
    // and nobody signed in. An instance that failed by itself keeps its own
    // reason; it says the same.
    this.stopped ??= { kind: "signed-out", reason: LIMIT_ELSEWHERE }
    return false
  }

  /**
   * The running attempt only waits for another instance of the plugin: the
   * sign-in is asked for there (perhaps in its browser), and nothing in this
   * window. A forced refresh asked meanwhile joins that wait.
   */
  isWaitingForAnother(): boolean {
    return this.inflight !== undefined && this.waitingElsewhere
  }

  /**
   * Cancel the sign-in whose browser is open: `yc` is stopped, and the state
   * becomes `signed-out`. An attempt that only waits for another instance of
   * the plugin stops waiting. Returns false when there is no such attempt
   * (nothing is running, or it is busy in another way); then nothing happens.
   */
  cancel(): boolean {
    if (this.inflight === undefined) return false
    if (this.browserOpen && this.cancelOpen !== undefined) {
      this.stopBrowser("the browser sign-in was cancelled by the user")
      return true
    }
    if (this.waitingElsewhere) {
      this.stopWaiting = true
      this.host.log.info("waiting for the sign-in of another window is stopped")
      return true
    }
    return false
  }

  /**
   * The user closed the window of the sign-in in another window of OpenCode.
   * The sign-in this instance leads — its browser is open — is cancelled,
   * like by `cancel()`; the attempt reports itself as cancelled. An attempt
   * that only waits for another instance goes on waiting: under the lock it
   * reads what became of the sign-in it waited for, and asks for none.
   */
  windowClosedElsewhere(): void {
    if (this.browserOpen) this.stopBrowser("the window of the sign-in was closed in another window of OpenCode: the browser sign-in is cancelled")
  }

  /** Stops the sign-in whose browser is open, once; from here the attempt is the source's to end. */
  private stopBrowser(what: string): void {
    const stop = this.cancelOpen
    this.cancelOpen = undefined
    this.host.log.info(what)
    stop?.()
  }

  /**
   * The user signs out: the token is forgotten here and in the storage, the
   * source revokes what it kept for the server, and from now the plugin asks
   * for no sign-in by itself. `/yc-auth` or a new start of OpenCode starts
   * one. The sign-out holds in the other windows of OpenCode too: they learn
   * of it from the storage, and a window that was waiting for a sign-in asks
   * for none. A source that keeps nothing has no sign-out: the result then
   * says that only the token was forgotten.
   */
  async signOut(): Promise<SignOutResult> {
    // A sign-in whose browser is open ends first; one that is running without it is waited for.
    const known = this.state?.token
    const forget = () => {
      this.stopped = {
        kind: "signed-out",
        reason: "Signed out by the user. To sign in run the /yc-auth command, or start opencode again.",
      }
      this.signedOut = true
    }
    // From here no new attempt starts by itself, whatever asks for a token while the sign-out goes on.
    forget()
    // The token is forgotten, and the mark is left, before the attempt of
    // this window ends and its lock is set free: the windows that wait for
    // that lock read the mark as soon as they get it, and ask for no sign-in.
    await this.host.remove()
    this.appliedSignOut = (await this.host.marks?.().catch(() => undefined))?.signedOutAt
    this.cancel()
    if (this.inflight !== undefined) await this.inflight.catch(() => {})
    // The token the manager knew, or the one another instance saved meanwhile.
    const token = known ?? (await this.host.load().catch(() => undefined))?.token
    this.state = undefined
    this.lastError = undefined
    this.rejected = undefined
    // Again, in case an attempt of this window that just ended saved a token.
    await this.host.remove()
    this.appliedSignOut = (await this.host.marks?.().catch(() => undefined))?.signedOutAt
    forget()
    this.state = undefined
    this.host.log.info("the user signed out", { ...sourceFields(this.source) })
    return (await this.source.signOut?.(token)) ?? { refresh: "none", access: "none", problems: [] }
  }

  /**
   * The state of the sign-in (see `SignInState`). An attempt whose outcome
   * was already reported counts as over, even while its lock is released:
   * an interface part asking for the state upon the event gets the state of
   * the event, not the one of the finished attempt.
   */
  phase(): SignInState {
    if (this.inflight !== undefined && !this.attemptOver) return this.browserOpen ? "interactive" : "refreshing"
    if (this.stopped !== undefined) return this.stopped.kind
    if (!this.isExpired()) return "valid"
    return this.state === undefined ? "missing" : "expired"
  }

  /** What the source knows about its way of signing in; nothing to show for `yc`. */
  async details(): Promise<TokenSourceDetails> {
    return (await this.source.details?.()) ?? {}
  }

  /** What made the plugin stop asking for a sign-in by itself; undefined while it goes on trying. */
  failure(): SignInFailure | undefined {
    return this.stopped
  }

  /**
   * The plugin does not ask for a sign-in by itself, but another instance of
   * it (another window of OpenCode) may have signed in since: the token is
   * shared through the storage. A usable token there is taken, and otherwise
   * the answer is the refusal, without `yc` being started.
   */
  private async pickUpOrStop(): Promise<TokenState> {
    const stored = await this.storedUsable()
    if (stored && this.isValid(stored)) return this.adopt(stored, "another instance")
    throw new SignInStoppedError(this.stopped!)
  }

  /**
   * Another instance of the plugin (another window of OpenCode) shares the
   * token through the storage and may have changed it meanwhile: signed in
   * again, with another account perhaps, or signed out. Says what this
   * instance did not know yet: a token it did not have (another window signed
   * in), or a sign-out of another window. An attempt that is running reads
   * the storage by itself.
   */
  async sync(): Promise<"adopted" | "signed-out" | undefined> {
    // An attempt that is running reads the storage by itself, and a forced
    // refresh that is about to start must not be anticipated by a token of the storage.
    if (this.inflight !== undefined || this.ignoreStorage) return undefined
    const marks = await this.host.marks?.().catch(() => undefined)
    if (this.signOutOfAnotherWindow(marks)) {
      this.state = undefined
      this.rejected = undefined
      this.lastError = undefined
      this.stopped = { kind: "signed-out", reason: SIGNED_OUT_ELSEWHERE }
      this.signedOut = true
      return "signed-out"
    }
    const stored = await this.storedUsable()
    // An attempt that began meanwhile is the one to say what the token is.
    if (this.inflight !== undefined) return undefined
    if (stored === undefined || stored.token === this.state?.token || !this.isValid(stored)) return undefined
    this.adopt(stored, "another instance")
    return "adopted"
  }

  /**
   * Takes the sign-out of another window into account: true when the marks
   * tell of one that this instance did not know of yet. A sign-out made
   * before this instance started is no news: a new start of OpenCode signs
   * in by itself again.
   */
  private signOutOfAnotherWindow(marks: TokenMarks | undefined): boolean {
    const at = marks?.signedOutAt
    if (at === undefined || at < this.startedAt || at === this.appliedSignOut) return false
    this.appliedSignOut = at
    this.host.log.info("signed out in another instance of the plugin: the token is forgotten", { ...sourceFields(this.source) })
    return true
  }

  /** The record of the storage when it can be used: not the token the API has just rejected, and not the one a forced refresh replaces while it looks for another one. */
  private async storedUsable(replaced?: string): Promise<TokenState | undefined> {
    const stored = await this.host.load().catch(() => undefined)
    return stored?.token && stored.token !== this.rejected && stored.token !== replaced ? stored : undefined
  }

  /**
   * A token that no attempt of this manager made is now the one to use: it
   * was saved by another instance of the plugin, or was found in the
   * storage. From then there is a sign-in, whatever was stopped before, and
   * the interface part is told as after an attempt of its own — unless this
   * window could work before: a token that only replaces another one is no
   * news for it.
   */
  private adopt(
    stored: TokenState,
    from: "concurrent refresh" | "under the refresh lock" | "storage" | "another instance",
  ): TokenState {
    // Whether this window is without a sign-in and learns that there is one
    // again. A token that only replaces another one is no news for a window
    // that could work, and one found at the start is the start.
    const news = this.stopped !== undefined || (from !== "storage" && !this.isValid())
    this.state = stored
    this.stopped = undefined
    this.signedOut = false
    this.handedOver = false
    this.lastError = undefined
    this.rejected = undefined
    if (from === "storage") {
      this.host.log.debug("token loaded from the storage", { expiresAt: stored.expiresAt })
    } else {
      const message =
        from === "concurrent refresh"
          ? "token picked up from a concurrent refresh"
          : from === "under the refresh lock"
            ? "token picked up from the storage under the refresh lock"
            : "token picked up from the storage: signed in from another instance"
      this.host.log.info(message, { expiresAt: stored.expiresAt })
    }
    if (news) {
      // The event tells of a state that is already reached (see `attemptOver`).
      this.attemptOver = true
      void this.host.emit({ type: "auth.succeeded", ...this.source.event, expiresAt: stored.expiresAt })
    }
    return stored
  }

  /** Is a refresh running now? An attempt whose outcome was already reported is over, even while its lock is released. */
  status(): { refreshing: boolean; expired: boolean; expiresAt?: number } {
    return {
      refreshing: this.inflight !== undefined && !this.attemptOver,
      expired: this.isExpired(),
      expiresAt: this.state?.expiresAt,
    }
  }

  private async doEnsure(): Promise<TokenState> {
    // A new attempt: the flags of the previous one say nothing about it.
    this.attemptOver = false
    this.browserOpen = false
    this.waitingElsewhere = false
    this.waitedForAnother = false
    this.stopWaiting = false
    this.askHere = false
    const skipStorage = this.ignoreStorage
    this.ignoreStorage = false
    // A background cause asks for a sign-in only while the plugin may by
    // itself (see `asksByItself()`); the user's `/yc-auth` (`force()`) always does.
    if (!skipStorage && !(await this.asksByItself())) return this.pickUpOrStop()
    // The token a forced refresh replaces is not taken from the storage during this attempt.
    const replaced = this.replaced
    this.replaced = undefined
    // The requests keep that token while this attempt goes on, and no longer.
    this.standing = skipStorage ? replaced : undefined
    if (this.state !== undefined) {
      if (this.isValid(this.state)) return this.state
    } else if (!skipStorage) {
      const stored = await this.storedUsable()
      if (stored) {
        if (this.isValid(stored)) return this.adopt(stored, "storage")
        this.state = undefined
        // Stored token is close to expiry: fall through to a fresh `yc` call
        // (it is cheap and silent while the yc session is alive).
      }
    }

    // Why `yc` is asked for a token: there is none, the old one is past its
    // time, it is close to it, the API has just rejected it, or the user asked.
    this.host.log.info("token refresh started", {
      reason:
        this.state === undefined
          ? skipStorage
            ? "forced"
            : this.rejected !== undefined
              ? "rejected"
              : "no token"
          : this.isExpired()
            ? "expired"
            : "expiring",
      ...sourceFields(this.source),
    })
    return this.refreshWithLock(skipStorage, replaced)
  }

  private async refreshWithLock(skipStorage: boolean, replaced: string | undefined): Promise<TokenState> {
    const lock = this.lockPath ?? refreshLockPath()
    const waitedFrom = Date.now()
    const acquired = await this.acquireLock(lock, replaced)
    if (acquired.kind === "borrowed") return this.adopt(acquired.state, "concurrent refresh")
    if (acquired.kind === "timeout") this.host.log.warn("gave up waiting for the sign-in of another window", { waitedMs: Date.now() - waitedFrom })
    else if (acquired.kind === "acquired") this.host.log.debug("refresh lock acquired")
    if (acquired.kind === "cancelled") {
      // The sign-out of this window stopped the wait. The state is `signed-out`
      // already, and nothing is reported: the sign-out reports itself.
      throw new SignInStoppedError(
        this.stopped ?? { kind: "signed-out", reason: "Yandex AI Studio: waiting for the sign-in of another window was cancelled." },
      )
    }
    if (acquired.kind === "timeout") {
      // Another window was asked for the sign-in (perhaps in its browser),
      // and it was not completed while this window waited: nobody was asked
      // for anything here. The asking stays with the window that asks.
      return this.fail(new TokenSourceError(NOT_COMPLETED_ELSEWHERE, false, undefined, true), {
        failure: { kind: "signed-out", reason: NOT_COMPLETED_ELSEWHERE },
        handedOver: true,
      })
    }
    // What another window made of the sign-in or the sign-out is decided
    // here, and `fail()` is told: the attempt broke for nobody in this window.
    let stop: { failure: SignInFailure; signedOut?: boolean; handedOver?: boolean } | undefined
    // The user signed out in another window while the browser of this one was open for the sign-in.
    let signedOutElsewhere = false
    // When the browser of this window opened for the sign-in; a window of the sign-in closed before is not about this attempt.
    let openedAt = 0
    // While the browser of this window is open for the sign-in, it is looked
    // whether the user signed out in another window, or closed the window
    // of the sign-in there: then the sign-in ends here too, and the window
    // that did it does not come back to a sign-in it meant to get rid of.
    const signOutWatch = this.host.marks
      ? setInterval(() => {
          if (!this.browserOpen) return
          void this.host
            .marks!()
            .then((marks) => {
              if (!this.browserOpen) return
              if (this.signOutOfAnotherWindow(marks)) {
                signedOutElsewhere = true
                this.stopBrowser("signed out in another window of OpenCode while the browser sign-in was waited for: the sign-in is cancelled")
              } else if (windowClosedSince(marks, openedAt)) {
                this.windowClosedElsewhere()
              }
            })
            .catch(() => {})
        }, SIGN_OUT_WATCH_MS)
      : undefined
    try {
      // The user signed out in this window while its attempt waited for the
      // lock of another one: no token is asked for. (`cancel()` stops that
      // wait, but the lock may have come free in the meantime.)
      if (this.signedOut) throw new SignInStoppedError(this.stopped!)
      // What the other windows did meanwhile is read under the lock, so that
      // it is the truth at the moment this window takes over from them.
      const marks = await this.host.marks?.().catch(() => undefined)
      if (this.signOutOfAnotherWindow(marks)) {
        // The sign-out of another window holds here too: the attempt began
        // before this instance knew of it.
        stop = { failure: { kind: "signed-out", reason: SIGNED_OUT_ELSEWHERE }, signedOut: true }
        throw new TokenSourceError(SIGNED_OUT_ELSEWHERE, false)
      }
      // A forced refresh never reuses the stored token: it may be the very
      // token the API has just rejected as stale.
      if (!skipStorage) {
        // Someone could have refreshed between our storage read and the lock.
        const stored = await this.storedUsable(replaced)
        if (stored && this.isValid(stored)) return this.adopt(stored, "under the refresh lock")
      }
      // This window waited for the sign-in another window was asked for, and
      // that one did not end in a sign-in after the browser was opened: this
      // window asks for nothing now. That window asks again by itself (up to
      // the limit), and the windows that only waited would otherwise open
      // one browser after another for the same sign-in. The user's `/yc-auth`
      // is the exception: it asks here.
      const failedElsewhere = this.waitedForAnother && !skipStorage && !this.askHere ? signInFailedElsewhere(marks, waitedFrom) : undefined
      if (failedElsewhere !== undefined) {
        // The sign-in was cancelled (the window was closed) or simply not completed in the other window.
        const reason = failedElsewhere.cancelled ? CANCELLED_ELSEWHERE : NOT_COMPLETED_ELSEWHERE
        stop = { failure: { kind: "signed-out", reason }, handedOver: true }
        throw new TokenSourceError(reason, false, undefined, !failedElsewhere.cancelled, failedElsewhere.cancelled)
      }
      this.askHere = false
      const token = await this.source.acquire({
        browserOpen: (stop) => {
          this.browserOpen = true
          openedAt = Date.now()
          // From here the user may cancel the sign-in: the window of the
          // interface part stops the attempt through this.
          this.cancelOpen = stop
          this.host.log.info("the browser sign-in is waiting for the user", {
            timeoutMs: this.interactiveTimeoutMs,
          })
          void this.host.emit({
            type: "auth.waiting",
            ...this.source.event,
            timeoutMs: this.interactiveTimeoutMs,
          })
        },
      })
      // A token that only replaces another one — not through the browser
      // and not by the command of the user — is of the same account: what
      // was found for it stays with it. Through the browser the person may
      // choose another account, and the command may follow a change of the
      // account outside of OpenCode.
      const account = skipStorage || this.browserOpen ? undefined : this.state?.account
      this.state = { token, expiresAt: Date.now() + this.tokenTtlMs, ...(account !== undefined ? { account } : {}) }
      await this.host.save(this.state)
      this.lastError = undefined
      this.stopped = undefined
      this.rejected = undefined
      this.host.log.info("token refreshed", {
        expiresAt: this.state.expiresAt,
        interactive: this.browserOpen,
        tookMs: Date.now() - waitedFrom,
        ...sourceFields(this.source),
      })
      this.attemptOver = true
      await this.host.emit({ type: "auth.succeeded", ...this.source.event, expiresAt: this.state.expiresAt })
      return this.state
    } catch (err) {
      // The sign-out of this window reports itself (`signOut()`): the end of
      // the attempt it stopped is no failure to tell of.
      if (err instanceof SignInStoppedError) {
        this.attemptOver = true
        throw err
      }
      if (signedOutElsewhere) {
        stop = { failure: { kind: "signed-out", reason: SIGNED_OUT_ELSEWHERE }, signedOut: true }
      }
      // `await`, not `return`: while the `finally` below releases the lock,
      // a returned promise would be left without a handler. The promise is
      // not returned from inside the `try` either, for the same reason: the
      // `finally` awaits before the caller gets it.
      throw await this.fail(err as Error, stop)
    } finally {
      if (signOutWatch !== undefined) clearInterval(signOutWatch)
      await this.releaseLock(lock, acquired.startedAt)
    }
  }

  /**
   * A failed attempt. The event tells the interface part. Without a usable
   * token (here or in the storage shared by all the instances of the plugin)
   * the attempt is remembered as the failure of the sign-in: the state
   * becomes `signed-out` or `failed`. Whether the background causes (the
   * periodic check, an answer 401) then ask for a sign-in again is decided
   * by `autologin` and by the count of the browser sign-ins that ended
   * without one (`asksByItself()`). While a token can still be used, the
   * quiet refresh goes on being retried as before, so a working sign-in is
   * never lost to one failure.
   */
  private async fail(
    err: Error,
    /**
     * The state is decided by the caller: nobody was asked for a sign-in in
     * this window, so the attempt broke for nobody here.
     */
    stop?: { failure: SignInFailure; signedOut?: boolean; handedOver?: boolean },
  ): Promise<never> {
    const stored = await this.storedUsable()
    const usable = this.isValid(stored) ? stored : undefined
    // Whether the user stopped the sign-in (see `TokenSourceError.cancelled`): the window of the sign-in was closed, the browser said so, or the user signed out.
    const cancelled = err instanceof TokenSourceError && err.cancelled
    let signIns: number | undefined
    if (usable) {
      // A forced refresh discarded the token and failed: take the saved one back.
      this.state ??= usable
    } else if (stop !== undefined) {
      this.stopped = stop.failure
      this.signedOut = stop.signedOut === true
      this.handedOver = stop.handedOver === true
    } else {
      // Only a browser sign-in counts: an attempt that broke before the
      // browser did not ask the user for anything.
      const interactive = err instanceof TokenSourceError && err.interactive
      // The other windows learn of the attempt before this one lets the lock
      // go (they read the marks under the lock). The answer is how many
      // browser sign-ins in a row ended without a sign-in, in every window
      // of OpenCode alike.
      signIns = (await this.host.attemptFailed?.(interactive, cancelled).catch(() => undefined)) ?? 0
      this.stopped = {
        kind: interactive ? "signed-out" : "failed",
        reason:
          // With `autologin` on, only the count can make the plugin stop
          // asking by itself: then the reason says how to try again.
          interactive && this.autologin && signIns >= SIGN_IN_ATTEMPTS_LIMIT
            ? `${sentence(err.detail)} ${LIMIT_REACHED}`
            : err instanceof TokenSourceError
              ? err.detail
              : err.message,
      }
    }
    this.lastError = err
    this.attemptOver = true
    this.host.log.warn(usable ? "token refresh failed; the previous token is kept" : "sign-in attempt failed", {
      state: this.stopped?.kind ?? "valid",
      ...(signIns !== undefined ? { browserSignIns: signIns } : {}),
      cancelled,
      error: err.message,
    })
    void this.host.emit({
      type: "auth.failed",
      ...this.source.event,
      // The reason the state names: when nobody was asked for a sign-in in this window, it is not the error of the attempt.
      reason: stop?.failure.reason ?? err.message,
      timedOut: err instanceof TokenSourceError && err.timedOut,
      cancelled,
    })
    throw err
  }

  /** Remove the lock only if it is still ours (another instance may have
   * broken it as stale after a long interactive login). */
  private async releaseLock(lock: string, startedAt: number): Promise<void> {
    const holder = await readLockHolder(lock)
    if (holder !== undefined && (holder.pid !== process.pid || holder.startedAt !== startedAt)) return
    await unlink(lock).catch(() => {})
  }

  /**
   * Wait for the cross-instance refresh lock. While waiting, poll the shared
   * storage: the lock holder publishes a fresh token there, so the waiters
   * reuse it instead of opening yet another browser tab. The wait ends with
   * the time limit of the sign-in: the holder cannot be signing in for longer.
   * The stage of the window of the sign-in is looked at as well, and the
   * host is told when it is not the one seen last (`stageSeen`).
   */
  private async acquireLock(
    lock: string,
    replaced: string | undefined,
  ): Promise<{ kind: "acquired"; startedAt: number } | { kind: "borrowed"; state: TokenState } | { kind: "timeout" } | { kind: "cancelled" }> {
    const deadline = Date.now() + this.interactiveTimeoutMs + this.lockGraceMs()
    const staleMs = this.interactiveTimeoutMs + 2 * this.lockGraceMs()
    this.stopWaiting = false
    for (;;) {
      if (this.stopWaiting) {
        this.stopWaiting = false
        return { kind: "cancelled" }
      }
      try {
        const startedAt = Date.now()
        const handle = await open(lock, "wx")
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt }))
        } finally {
          await handle.close()
        }
        this.waitingElsewhere = false
        return { kind: "acquired", startedAt }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      }

      // Held by another instance of the plugin.
      this.waitingElsewhere = true
      this.waitedForAnother = true
      // The stage of the window of the sign-in is shared by every server of
      // OpenCode through the storage, while its event travels within one
      // server: the windows of this server learn of the stage from here.
      const stage = (await this.host.marks?.().catch(() => undefined))?.window
      if (stage !== undefined && !sameSignInStage(stage, this.stageSeen)) {
        this.stageSeen = stage
        await this.host.stageSeen?.(stage).catch(() => {})
      }
      const info = await stat(lock).catch(() => undefined)
      if (info === undefined) continue
      const holder = await readLockHolder(lock)
      const age = Date.now() - info.mtimeMs
      // A missing/empty/corrupt lock file that has existed for a few seconds
      // belongs to nobody (the holder writes it right after `open`).
      if (age > staleMs || (holder === undefined && age > 5_000) || (holder?.pid !== undefined && !isProcessAlive(holder.pid))) {
        await unlink(lock).catch(() => {})
        continue
      }

      // A token the holder of the lock published is used instead of asking
      // for one more sign-in — never the one a forced refresh replaces.
      const stored = await this.storedUsable(replaced)
      if (stored && this.isValid(stored)) {
        this.waitingElsewhere = false
        return { kind: "borrowed", state: stored }
      }
      if (Date.now() > deadline) {
        this.waitingElsewhere = false
        return { kind: "timeout" }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, this.lockGraceMs())))
    }
  }

  /**
   * How long after the time limit of the sign-in the lock of another
   * instance may still be kept: 30 s with the limit of 5 minutes. A tenth of
   * the limit, so that a short limit (in tests) makes the wait short too.
   */
  private lockGraceMs(): number {
    return Math.min(30_000, this.interactiveTimeoutMs / 10)
  }
}
