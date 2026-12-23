import { spawn as nodeSpawn } from "node:child_process"
import { open, readFile, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Logger } from "./log.js"
import { createYcTokenSource } from "./token-yc.js"
import { TokenSourceError, type SignOutResult, type TokenSource, type TokenSourceDetails } from "./token-source.js"

/** The way of the source in the log lines about the token: only when it is not `yc`. */
function sourceFields(source: TokenSource): { method?: "yc" | "oauth" } {
  return source.event.method === undefined || source.event.method === "yc" ? {} : { method: source.event.method }
}

export { redact } from "./token-source.js"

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
}

/**
 * Refresh is serialized across plugin instances with a lock file: OpenCode
 * instantiates the plugin once per location (and a second OpenCode process has
 * its own instances), while the token itself is shared through the plugin
 * storage. Without the lock an expired token makes every instance spawn
 * `yc iam create-token` at once — and `yc` opens a browser login tab per
 * invocation, so the user sees several tabs at startup.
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
  | { type: "auth.failed"; profile?: string; method?: "yc" | "oauth"; reason: string; timedOut: boolean }

/**
 * What became of the last attempt to get a token, once the plugin has stopped
 * asking for a sign-in by itself.
 */
export interface SignInFailure {
  /**
   * `signed-out`: the browser was opened for the user, who did not sign in.
   * `failed`: the attempt broke before the browser was opened (`yc` is not
   * installed, no network), so the user was not asked for anything.
   */
  readonly kind: "signed-out" | "failed"
  /** What happened, in full: for the window of `/yc-debug`. */
  readonly reason: string
}

/**
 * How many browser sign-ins in a row may end without a sign-in before the
 * plugin stops asking by itself, even with `autologin` on. Only attempts
 * that opened the browser are counted: they are the ones that bother the
 * user. The count lives in memory, so a new start of OpenCode begins again.
 */
export const SIGN_IN_ATTEMPTS_LIMIT = 3

/** The plugin does not ask for a sign-in by itself: `/yc-auth` or a new start of OpenCode starts a new attempt. */
export class SignInStoppedError extends Error {
  constructor(readonly failure: SignInFailure) {
    super(failure.reason)
    this.name = "SignInStoppedError"
  }
}

/** The text as one finished sentence, so that another one can follow it. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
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
 * | `signed-out` | there is no token: the sign-in was cancelled or not completed in time, or the user signed out (`signOut()`) |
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
 * The sign-out by the user (`signOut()`) is the exception: the plugin asks
 * for no sign-in by itself until `/yc-auth`, a new start of OpenCode, or a
 * token that another instance of the plugin made meanwhile.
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
   * True after the sign-out by the user: the plugin asks for no sign-in by
   * itself until `/yc-auth`, a new start of OpenCode, or a token that another
   * instance of the plugin made meanwhile.
   */
  private signedOut = false
  private lastError: Error | undefined
  /**
   * The last attempt that failed without leaving a usable token. Whether the
   * plugin then asks for a sign-in by itself is decided by `autologin`.
   * It lives in memory on purpose: a new start tries to sign in again.
   */
  private stopped: SignInFailure | undefined
  /**
   * Browser sign-ins in a row that ended without a sign-in. Once there are
   * `SIGN_IN_ATTEMPTS_LIMIT`, the plugin asks no more by itself.
   */
  private browserFailures = 0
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
   * Return a usable token. Single-flight: concurrent callers join the same
   * in-flight refresh instead of spawning competing `yc` processes (and
   * competing browser tabs).
   *
   * Once an attempt has failed without a token, this starts another one only
   * while the plugin asks for a sign-in by itself (`autologin` is on and
   * fewer than `SIGN_IN_ATTEMPTS_LIMIT` browser sign-ins in a row ended
   * without one). Otherwise it throws `SignInStoppedError`, and only
   * `force()` starts a new attempt.
   */
  async ensure(): Promise<TokenState> {
    if (this.isValid()) return this.state!
    if (this.signedOut || (this.stopped !== undefined && !this.asksByItself())) return this.pickUpOrStop()
    this.inflight ??= this.doEnsure().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  /**
   * Force a refresh even when the cache is still valid. Starts a new attempt
   * after a failure, and it is the user's doing: the count of the browser
   * sign-ins that ended without one starts again.
   */
  async force(): Promise<TokenState> {
    // An attempt whose outcome is already known may still be releasing its
    // lock. It is waited for before anything is forgotten: `ensure()` would
    // join it otherwise and bring back the very token that is being replaced,
    // and the attempt answers with the state it has at its end.
    if (this.inflight !== undefined && this.attemptOver) await this.inflight.catch(() => {})
    this.stopped = undefined
    this.signedOut = false
    this.browserFailures = 0
    this.state = undefined
    // The stored token may be the stale one we are rejecting right now:
    // skip the storage fallback once so ensure() really calls `yc`.
    this.ignoreStorage = true
    this.host.log.debug("a forced refresh is requested")
    return this.ensure()
  }

  /**
   * A forced refresh for a token the API has just rejected. Unlike `force()`
   * it does not start an attempt once the plugin has stopped asking for a
   * sign-in by itself: the answer 401 is then only a consequence of having
   * no token.
   */
  async renew(): Promise<TokenState> {
    if (this.stopped !== undefined && (this.signedOut || !this.asksByItself())) return this.pickUpOrStop()
    return this.force()
  }

  /** Whether the plugin goes on asking for a sign-in by itself after a failed attempt. */
  private asksByItself(): boolean {
    return this.autologin && this.browserFailures < SIGN_IN_ATTEMPTS_LIMIT
  }

  /**
   * Cancel the sign-in whose browser is open: `yc` is stopped, and the state
   * becomes `signed-out`. Returns false when there is no such attempt (nothing
   * is running, or its browser is not open); then nothing happens.
   */
  cancel(): boolean {
    if (this.inflight === undefined || !this.browserOpen || this.cancelOpen === undefined) return false
    this.cancelOpen()
    this.host.log.info("the browser sign-in was cancelled by the user")
    return true
  }

  /**
   * The user signs out: the token is forgotten here and in the storage, the
   * source revokes what it kept for the server, and from now the plugin asks
   * for no sign-in by itself. `/yc-auth` or a new start of OpenCode starts
   * one. A source that keeps nothing has no sign-out: the result then says
   * that only the token was forgotten.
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
    this.cancel()
    if (this.inflight !== undefined) await this.inflight.catch(() => {})
    // The token the manager knew, or the one another instance saved meanwhile.
    const token = known ?? (await this.host.load().catch(() => undefined))?.token
    this.state = undefined
    this.lastError = undefined
    this.browserFailures = 0
    await this.host.remove()
    // Again, in case an attempt picked up the token of another instance meanwhile.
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

  /** How long the browser sign-in may take, in ms; for the window of the interface part. */
  signInTimeoutMs(): number {
    return this.interactiveTimeoutMs
  }

  /** What the source knows about its way of signing in; nothing to show for `yc`. */
  details(): TokenSourceDetails {
    return this.source.details?.() ?? {}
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
    const stored = await this.host.load().catch(() => undefined)
    if (stored?.token && this.isValid(stored)) {
      this.state = stored
      this.stopped = undefined
      this.signedOut = false
      this.browserFailures = 0
      this.host.log.info("token picked up from the storage: signed in from another instance", { expiresAt: stored.expiresAt })
      return stored
    }
    throw new SignInStoppedError(this.stopped!)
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
    const skipStorage = this.ignoreStorage
    this.ignoreStorage = false
    if (this.state !== undefined) {
      if (this.isValid(this.state)) return this.state
    } else if (!skipStorage) {
      const stored = await this.host.load()
      if (stored && stored.token) {
        this.state = stored
        if (this.isValid(stored)) {
          this.host.log.debug("token loaded from the storage", { expiresAt: stored.expiresAt })
          return stored
        }
        this.state = undefined
        // Stored token is close to expiry: fall through to a fresh `yc` call
        // (it is cheap and silent while the yc session is alive).
      }
    }

    // Why `yc` is asked for a token: there is none, the old one is past its
    // time, it is close to it, or the API has just rejected it.
    this.host.log.info("token refresh started", {
      reason: this.state === undefined ? (skipStorage ? "forced" : "no token") : this.isExpired() ? "expired" : "expiring",
      ...sourceFields(this.source),
    })
    return this.refreshWithLock(skipStorage)
  }

  private async refreshWithLock(skipStorage: boolean): Promise<TokenState> {
    const lock = this.lockPath ?? refreshLockPath()
    const waitedFrom = Date.now()
    const acquired = await this.acquireLock(lock)
    if (acquired.kind === "borrowed") {
      this.state = acquired.state
      this.host.log.info("token picked up from a concurrent refresh", { expiresAt: acquired.state.expiresAt })
      return acquired.state
    }
    if (acquired.kind === "timeout") this.host.log.warn("gave up waiting for the token refresh of another instance", { waitedMs: Date.now() - waitedFrom })
    else this.host.log.debug("refresh lock acquired")
    if (acquired.kind === "timeout") {
      // Another instance is refreshing (perhaps waiting for the browser): from here it is its attempt.
      return this.fail(
        // Not a failure of the source: nobody was asked for anything, and the time limit is over.
        new TokenSourceError(
          "Yandex AI Studio: the IAM token is already being refreshed in another instance of opencode. " +
            "Finish the sign-in in the browser or try later (the /yc-auth command).",
          false,
          undefined,
          true,
        ),
      )
    }
    try {
      // A forced refresh never reuses the stored token: it may be the very
      // token the API has just rejected as stale.
      if (!skipStorage) {
        // Someone could have refreshed between our storage read and the lock.
        const stored = await this.host.load()
        if (stored?.token && this.isValid(stored)) {
          this.state = stored
          this.host.log.info("token picked up from the storage under the refresh lock", { expiresAt: stored.expiresAt })
          return stored
        }
      }
      const token = await this.source.acquire({
        browserOpen: (stop) => {
          this.browserOpen = true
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
      this.state = { token, expiresAt: Date.now() + this.tokenTtlMs }
      await this.host.save(this.state)
      this.lastError = undefined
      this.stopped = undefined
      this.browserFailures = 0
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
      // `await`, not `return`: while the `finally` below releases the lock,
      // a returned promise would be left without a handler.
      throw await this.fail(err as Error)
    } finally {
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
  private async fail(err: Error): Promise<never> {
    const stored = await this.host.load().catch(() => undefined)
    const usable = stored?.token && this.isValid(stored) ? stored : undefined
    if (usable) {
      // A forced refresh discarded the token and failed: take the saved one back.
      this.state ??= usable
    } else {
      // Only a browser sign-in counts: an attempt that broke before the
      // browser did not ask the user for anything.
      const interactive = err instanceof TokenSourceError && err.interactive
      if (interactive) this.browserFailures++
      this.stopped = {
        kind: interactive ? "signed-out" : "failed",
        reason:
          // With `autologin` on, only the count can make the plugin stop
          // asking by itself: then the reason says how to try again.
          interactive && this.autologin && !this.asksByItself()
            ? `${sentence(err.detail)} The browser sign-in did not end in a sign-in ${SIGN_IN_ATTEMPTS_LIMIT} times in a row: the plugin will not ask for a sign-in by itself again. Run the /yc-auth command, or start opencode again.`
            : err instanceof TokenSourceError
              ? err.detail
              : err.message,
      }
    }
    this.lastError = err
    this.attemptOver = true
    this.host.log.warn(usable ? "token refresh failed; the previous token is kept" : "sign-in attempt failed", {
      state: this.stopped?.kind ?? "valid",
      browserSignIns: this.browserFailures,
      error: err.message,
    })
    void this.host.emit({
      type: "auth.failed",
      ...this.source.event,
      reason: err.message,
      timedOut: err instanceof TokenSourceError && err.timedOut,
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
   * storage: the lock holder publishes the fresh token there, so the waiters
   * reuse it instead of opening yet another browser tab.
   */
  private async acquireLock(
    lock: string,
  ): Promise<{ kind: "acquired"; startedAt: number } | { kind: "borrowed"; state: TokenState } | { kind: "timeout" }> {
    const deadline = Date.now() + this.interactiveTimeoutMs + 30_000
    const staleMs = this.interactiveTimeoutMs + 60_000
    for (;;) {
      try {
        const startedAt = Date.now()
        const handle = await open(lock, "wx")
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt }))
        } finally {
          await handle.close()
        }
        return { kind: "acquired", startedAt }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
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

      const stored = await this.host.load().catch(() => undefined)
      if (stored?.token && this.isValid(stored)) return { kind: "borrowed", state: stored }
      if (Date.now() > deadline) return { kind: "timeout" }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}