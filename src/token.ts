import { spawn as nodeSpawn } from "node:child_process"
import { open, readFile, stat, unlink, utimes } from "node:fs/promises"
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
 * token and knows nothing about folders: what it is for is in `src/index.ts`,
 * which finds it (`account` of `TokenManagerHost`).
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
   * What was found for the account of the token. A sign-in is a token and
   * its account, so the record is written with it or not at all (see
   * `TokenManagerHost.account`). A token that only replaces another one
   * without the browser keeps it: the account is the same. A token made
   * through the browser, or by the command of the user (`force()`), has
   * none at first: the account may be another one, and it is looked for
   * again.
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
  /** Not an event of the contract: the token is there, and the account of it is looked for; the host makes the window of the sign-in follow. */
  | { type: "account.waiting" }
  /** Not an event of the contract: a request for the account failed and is asked again after `pauseMs`. */
  | { type: "account.retry"; reason: string; attempt: number; pauseMs: number }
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
   * whether the user stopped it (`cancelled`). `step` is `account` when the
   * attempt ended at the step of the account, after the token: the user
   * closed the window of the sign-in while the account was waited for, or
   * the account has no folder. The windows that did not make that attempt
   * ask for no sign-in by themselves from then, until `/yc-auth` or a new
   * start of OpenCode.
   */
  readonly failedAttempt?: {
    readonly at: number
    readonly browser: boolean
    readonly cancelled?: boolean
    readonly browserSignIns?: number
    readonly step?: "account"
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

/** The sign-in of another window of OpenCode ended at the step of the account: nobody asks for one here. */
const ACCOUNT_FAILED_ELSEWHERE =
  "Yandex AI Studio: the sign-in in another window of OpenCode did not get the account of its token. To sign in run the /yc-auth command, or start opencode again."

/** The user closed the window of the sign-in while the account of the token was looked for. */
const ACCOUNT_CANCELLED =
  "Yandex AI Studio: the sign-in was cancelled: the window of the sign-in was closed. To sign in run the /yc-auth command, or start opencode again."
/** What happened then, for the log (`detail` of the error). */
const ACCOUNT_CANCELLED_DETAIL = "the window of the sign-in was closed while the account of the token was looked for"

/** The browser sign-ins of every window of OpenCode ended without a sign-in, and this instance took no part in them. */
const LIMIT_ELSEWHERE = `Yandex AI Studio: ${LIMIT_REACHED}`

/** The text as one finished sentence, so that another one can follow it. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** Waits `ms`, and rejects as soon as the signal is aborted. */
function pausedFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * The pause before the request for the account of a token is asked again
 * after the attempt number `attempt` failed, in ms: it grows with every
 * attempt up to 15 s, and stays there. There is no limit to the number of
 * attempts: the user ends the wait by closing the window of the sign-in.
 */
export function accountRetryPauseMs(attempt: number): number {
  return [500, 1_000, 2_000, 4_000, 8_000][attempt - 1] ?? 15_000
}

/**
 * The attempt of another instance of the plugin that ended since `since`
 * and got as far as the user — its browser was open, its window was closed,
 * or the account of its token was asked for — without a sign-in. The window
 * that asked is the one to ask again (up to the limit); the windows that
 * only waited for it ask for nothing by themselves, or each of them would
 * open a browser of its own for the same sign-in.
 */
function signInFailedElsewhere(marks: TokenMarks | undefined, since: number): { readonly cancelled: boolean } | undefined {
  const failed = marks?.failedAttempt
  if (failed === undefined || !(failed.browser || failed.cancelled === true || failed.step === "account") || failed.at < since) return undefined
  return { cancelled: failed.cancelled === true }
}

/**
 * The attempt of another instance of the plugin that ended at the step of
 * the account since this instance started (`since`, in ms) and is newer
 * than the one taken into account last (`applied`, in ms): the sign-in did
 * not happen there, and nobody here asks for one by itself from then. Such
 * an attempt has nothing to wait for that changes by itself: the user
 * closed the window of the sign-in, or the account has no folder.
 */
function accountFailedSince(marks: TokenMarks | undefined, since: number, applied: number | undefined): { readonly at: number; readonly cancelled: boolean } | undefined {
  const failed = marks?.failedAttempt
  if (failed === undefined || failed.step !== "account" || failed.at < since || (applied !== undefined && failed.at <= applied)) return undefined
  return { at: failed.at, cancelled: failed.cancelled === true }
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
 *
 * A sign-in is a token and the account of it (the folder). When the folder
 * is not known without the account, the attempt goes on after the token
 * with the step of the account (`TokenManagerHost.account`), as long as the
 * window of the sign-in is open; the user may close it, and then the
 * attempt is cancelled and no token is saved.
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
   * one included; `undefined` when the host keeps no marks. `step` is
   * `account` when the attempt ended at the step of the account (see
   * `TokenMarks.failedAttempt`).
   */
  attemptFailed?(browser: boolean, cancelled: boolean, step?: "account"): Promise<number | undefined>
  /**
   * The user asked for a sign-in (`force()`): the count of the browser
   * sign-ins in a row starts again, in every window of OpenCode.
   */
  attemptsForgotten?(): Promise<void>
  /**
   * The account of a token: the folder of the account, which the host
   * finds (the subscriptions are asked for it). Called under the lock of
   * the refresh after the token is made, whenever the token may be of
   * another account than the one the manager knows. Answers `undefined`
   * when the account is not needed: the folder is known without it. A
   * request that failed and is to be asked again rejects with a
   * `TokenSourceError` whose `again` is true; any other rejection ends the
   * attempt. The signal is aborted when the user cancels the sign-in.
   *
   * The manager makes one request per attempt and waits between the
   * attempts itself: the retries belong to the life of the sign-in, like
   * the lock. Without the method the account is never looked for.
   */
  account?(token: string, signal: AbortSignal): Promise<TokenAccount | undefined>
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
  /** The attempt that ended at the step of the account, in ms — made by this instance or taken into account already: one such attempt stops the asking once. */
  private appliedAccount: number | undefined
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
  /**
   * Stops the running attempt while the user may cancel the sign-in: its
   * browser is open, or the account of its token is looked for; undefined
   * otherwise.
   */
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
   * Gives up the token in memory when it is the given one: the record of it
   * turned out to be incomplete (the plugin decides so, see `readStored` in
   * `src/index.ts`), and the next `ensure()` signs in anew. Nothing is
   * written: the sign-in that follows replaces the record. While an attempt
   * runs the token is its attempt's to say.
   */
  forget(token: string): void {
    if (this.inflight === undefined && this.state?.token === token) this.state = undefined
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
   * The account of the current token, as the subscriptions named it. It is
   * part of the record of the token, and no copy of the plugin asks for it
   * again: a token that only replaces another one keeps it. Undefined when
   * the folder is known without the account (an option, or the profile of
   * `yc`), and without a token.
   */
  account(): TokenAccount | undefined {
    return this.state?.account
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
   * Cancel the sign-in that the user may cancel: its browser is open (`yc`
   * is stopped), or the account of its token is looked for (the request and
   * the wait are stopped). The state becomes `signed-out`. An attempt that
   * only waits for another instance of the plugin stops waiting. Returns
   * false when there is no such attempt (nothing is running, or it is busy
   * in another way); then nothing happens.
   */
  cancel(): boolean {
    if (this.inflight === undefined) return false
    if (this.cancelOpen !== undefined) {
      this.stopOpen(this.browserOpen ? "the browser sign-in was cancelled by the user" : "the wait for the account of the token was cancelled by the user")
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
   * The sign-in this instance leads — its browser is open, or the account of
   * its token is looked for — is cancelled, like by `cancel()`; the attempt
   * reports itself as cancelled. An attempt that only waits for another
   * instance goes on waiting: under the lock it reads what became of the
   * sign-in it waited for, and asks for none.
   */
  windowClosedElsewhere(): void {
    if (this.cancelOpen === undefined) return
    this.stopOpen(
      this.browserOpen
        ? "the window of the sign-in was closed in another window of OpenCode: the browser sign-in is cancelled"
        : "the window of the sign-in was closed in another window of OpenCode: the wait for the account of the token is cancelled",
    )
  }

  /** Stops the sign-in that the user may cancel, once; from here the attempt is the source's to end. */
  private stopOpen(what: string): void {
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
    // A token that can be used goes on being used, whatever was stopped: a sign-in that was cancelled may have kept the token it was to replace.
    if (this.stopped !== undefined && !this.isValid()) return this.stopped.kind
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
    // The sign-in of another window ended at the step of the account — the window of the sign-in was closed, or the account has no folder: this window asks for no sign-in by itself either, until `/yc-auth` or a new start.
    const failedAccount = accountFailedSince(marks, this.startedAt, this.appliedAccount)
    if (failedAccount !== undefined) {
      this.appliedAccount = failedAccount.at
      this.stopped = { kind: "signed-out", reason: failedAccount.cancelled ? CANCELLED_ELSEWHERE : ACCOUNT_FAILED_ELSEWHERE }
      this.signedOut = true
      this.host.log.info("the sign-in ended at the step of the account in another instance of the plugin: this one asks for no sign-in by itself", {
        ...sourceFields(this.source),
      })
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
    let stop: { failure?: SignInFailure; signedOut?: boolean; handedOver?: boolean; account?: true } | undefined
    // The user signed out in another window while this one waited for the sign-in: in its browser, or for the account of its token.
    let signedOutElsewhere = false
    // When the browser of this window opened for the sign-in, or when the account of its token began to be looked for; a window of the sign-in closed before is not about this attempt.
    let openedAt = 0
    // Whether the attempt is at the step of the account: the token is made, and what follows is the account of it.
    let atAccount = false
    // While the user may cancel the sign-in of this window — its browser is
    // open, or the account of its token is looked for — it is looked whether
    // the user signed out in another window, or closed the window of the
    // sign-in there: then the sign-in ends here too, and the window that did
    // it does not come back to a sign-in it meant to get rid of.
    const signOutWatch = this.host.marks
      ? setInterval(() => {
          if (this.cancelOpen === undefined) return
          void this.host
            .marks!()
            .then((marks) => {
              if (this.cancelOpen === undefined) return
              if (this.signOutOfAnotherWindow(marks)) {
                signedOutElsewhere = true
                this.stopOpen("signed out in another window of OpenCode while the sign-in was waited for: the sign-in is cancelled")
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
      // The browser is not the user's to cancel any more. What may be
      // cancelled next is the account of the token, and only while it is
      // looked for.
      this.cancelOpen = undefined
      // A token that only replaces another one — not through the browser
      // and not by the command of the user — is of the same account: what
      // was found for it stays with it. Through the browser the person may
      // choose another account, and the command may follow a change of the
      // account outside of OpenCode.
      const kept = skipStorage || this.browserOpen ? undefined : this.state?.account
      // The sign-in is the token and the account of it: while the account is
      // not known, the attempt goes on, and nothing is saved before it is.
      atAccount = kept === undefined && this.host.account !== undefined
      const account = kept ?? (atAccount ? await this.lookForAccount(token, lock, () => (openedAt = Date.now())) : undefined)
      this.state = { token, expiresAt: Date.now() + this.tokenTtlMs, ...(account !== undefined ? { account } : {}) }
      await this.host.save(this.state)
      this.lastError = undefined
      this.stopped = undefined
      this.appliedAccount = undefined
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
      } else if (atAccount) {
        // The attempt ended at the step of the account: the user closed the window of the sign-in, or the account has no folder. What became of the sign-in follows from the error (`fail()`).
        stop = { account: true }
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
     * this window, so the attempt broke for nobody here. `account`: the
     * attempt ended at the step of the account, after the token; what became
     * of the sign-in follows from the error.
     */
    stop?: { failure?: SignInFailure; signedOut?: boolean; handedOver?: boolean; account?: true },
  ): Promise<never> {
    const stored = await this.storedUsable()
    const usable = this.isValid(stored) ? stored : undefined
    // Whether the user stopped the sign-in (see `TokenSourceError.cancelled`): the window of the sign-in was closed, the browser said so, or the user signed out.
    const cancelled = err instanceof TokenSourceError && err.cancelled
    // Only a browser sign-in counts: an attempt that broke before the browser did not ask the user for anything. The browser of this attempt was open when the account of its token was looked for, whatever the error of the request says.
    const interactive = this.browserOpen || (err instanceof TokenSourceError && err.interactive)
    const what = err instanceof TokenSourceError ? err.detail : err.message
    let signIns: number | undefined
    // A forced refresh discarded the token and failed: take the saved one back.
    if (usable) this.state ??= usable
    // What the caller decided about the state. Nothing when a token that can
    // still be used is kept — the attempt was a forced refresh that failed —,
    // except for a sign-in the user cancelled at the step of the account.
    // The decision of the caller, when there is one.
    const elsewhere =
      stop !== undefined && stop.account !== true && stop.failure !== undefined ? { failure: stop.failure, signedOut: stop.signedOut, handedOver: stop.handedOver } : undefined
    let decided: { failure: SignInFailure; signedOut?: boolean; handedOver?: boolean } | undefined = usable !== undefined ? undefined : elsewhere
    if (stop?.account === true) {
      // The other windows learn that the attempt ended at the step of the
      // account before this one lets the lock go (they read the marks under
      // the lock): for them it is as a sign-in that did not happen, and
      // none of them asks for one by itself from then.
      signIns = (await this.host.attemptFailed?.(interactive, cancelled, "account").catch(() => undefined)) ?? 0
      this.appliedAccount = Date.now()
      // The user closed the window of the sign-in: signed-out, even when the token that was to be replaced is kept. The account has no folder, and no token can be used: as an attempt that failed without a token.
      decided =
        cancelled
          ? { failure: { kind: "signed-out", reason: ACCOUNT_CANCELLED }, signedOut: true }
          : usable === undefined
            ? { failure: { kind: interactive ? "signed-out" : "failed", reason: what } }
            : undefined
    }
    if (decided !== undefined) {
      this.stopped = decided.failure
      this.signedOut = decided.signedOut === true
      this.handedOver = decided.handedOver === true
    } else if (usable === undefined) {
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
          interactive && this.autologin && signIns >= SIGN_IN_ATTEMPTS_LIMIT ? `${sentence(what)} ${LIMIT_REACHED}` : what,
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
      reason: stop?.failure?.reason ?? err.message,
      timedOut: err instanceof TokenSourceError && err.timedOut,
      cancelled,
    })
    throw err
  }

  /**
   * The account of the token is looked for by the host
   * (`TokenManagerHost.account`). A request that failed and is to be asked
   * again is asked again after a pause that grows (`accountRetryPauseMs`),
   * and there is no limit while the window of the sign-in is open: the user
   * ends the wait by closing the window (`cancel()`), which aborts the
   * request and the pause, and the sign-in is cancelled. The lock of the
   * refresh is held all along, and its file is touched meanwhile: its time
   * is what tells the other windows whether it is stale.
   */
  private async lookForAccount(token: string, lock: string, started: () => void): Promise<TokenAccount | undefined> {
    const controller = new AbortController()
    const cancelled = () => new TokenSourceError(ACCOUNT_CANCELLED, this.browserOpen, ACCOUNT_CANCELLED_DETAIL, false, true)
    // From here the user may cancel the sign-in: the window of the interface
    // part stops the attempt through this.
    this.cancelOpen = () => controller.abort()
    started()
    const touch = setInterval(() => void utimes(lock, new Date(), new Date()).catch(() => {}), this.lockGraceMs())
    try {
      await this.host.emit({ type: "account.waiting" })
      for (let attempt = 1; ; attempt++) {
        try {
          const account = await this.host.account!(token, controller.signal)
          if (controller.signal.aborted) throw cancelled()
          if (attempt > 1) this.host.log.info("the account of the token is found after the requests that failed", { attempt })
          return account
        } catch (err) {
          if (controller.signal.aborted) throw cancelled()
          // Only a request that is to be asked again is followed by another one; any other end is the end of the attempt.
          if (!(err instanceof TokenSourceError) || !err.again) throw err
          const pauseMs = accountRetryPauseMs(attempt)
          this.host.log.warn("the account of the token is asked for again", { attempt, pauseMs, reason: err.detail })
          await this.host.emit({ type: "account.retry", reason: err.detail, attempt, pauseMs })
          try {
            await pausedFor(pauseMs, controller.signal)
          } catch {
            throw cancelled()
          }
        }
      }
    } finally {
      clearInterval(touch)
      this.cancelOpen = undefined
    }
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
   * the time limit of the sign-in: the holder cannot be signing in for
   * longer — but for the step of the account of its token: while the stage
   * of the window of the sign-in is `account` or `retry`, the attempt there
   * is not over, and the limit starts anew at every look at the stage.
   * The stage of the window of the sign-in is looked at as well, and the
   * host is told when it is not the one seen last (`stageSeen`).
   */
  private async acquireLock(
    lock: string,
    replaced: string | undefined,
  ): Promise<{ kind: "acquired"; startedAt: number } | { kind: "borrowed"; state: TokenState } | { kind: "timeout" } | { kind: "cancelled" }> {
    let deadline = Date.now() + this.interactiveTimeoutMs + this.lockGraceMs()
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
      // The holder is at the step of the account, and the window of the sign-in is open: the sign-in there is waited for as long as that.
      if (stage?.stage === "account" || stage?.stage === "retry") deadline = Date.now() + this.interactiveTimeoutMs + this.lockGraceMs()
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

  /**
   * Runs `job` under the lock of the refresh when no attempt holds it, and
   * answers whether it ran. The lock is taken once, without waiting: an
   * attempt that is running — in this or in another process of OpenCode —
   * keeps the lock, and the job is not run. The lock of a process that is
   * gone is broken, as an attempt waiting for the lock breaks it. While the
   * job runs no attempt can begin or change what it waits for: every
   * attempt takes the lock first and keeps it as long as it runs.
   */
  async underFreeLock(job: () => Promise<void>): Promise<boolean> {
    const lock = this.lockPath ?? refreshLockPath()
    for (let tries = 0; tries < 2; tries++) {
      const startedAt = Date.now()
      try {
        const handle = await open(lock, "wx")
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt }))
        } finally {
          await handle.close()
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
        const holder = await readLockHolder(lock)
        const modified = (await stat(lock).catch(() => undefined))?.mtimeMs
        // A holder that is alive keeps the lock. So does a file made a
        // moment ago and not written into yet: its holder may be doing so now.
        if ((holder?.pid !== undefined && isProcessAlive(holder.pid)) || (holder === undefined && modified !== undefined && Date.now() - modified <= 5_000)) {
          return false
        }
        await unlink(lock).catch(() => {})
        continue
      }
      try {
        await job()
      } finally {
        await this.releaseLock(lock, startedAt)
      }
      return true
    }
    return false
  }
}
