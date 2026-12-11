import { spawn as nodeSpawn } from "node:child_process"
import { open, readFile, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * `yc` prioritizes credential env vars (`YC_API_KEY`, `YC_TOKEN`, …) over the
 * profile config. OpenCode servers often inherit such vars (e.g. the API key
 * configured for another provider), which silently switches `iam create-token`
 * to a service-account token. Strip credential vars so the token always comes
 * from the requested `--profile`.
 */
export function cleanYcEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = { ...env }
  for (const key of ["YC_API_KEY", "YC_TOKEN", "YC_IAM_TOKEN", "YC_SERVICE_ACCOUNT_KEY_FILE", "YC_SERVICE_ACCOUNT_KEY"]) {
    delete out[key]
  }
  return out as NodeJS.ProcessEnv
}

export interface TokenState {
  readonly token: string
  readonly expiresAt: number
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
  | { type: "auth.waiting"; profile?: string; timeoutMs: number }
  | { type: "auth.succeeded"; profile?: string; expiresAt: number }
  | { type: "auth.failed"; profile?: string; reason: string; timedOut: boolean }

/** `yc` was killed because it did not produce a token in time. */
export class YcTimeoutError extends Error {
  constructor(
    message: string,
    /** true when the browser re-auth flow was detected before the timeout */
    readonly interactive: boolean,
  ) {
    super(message)
    this.name = "YcTimeoutError"
  }
}

/** `yc` exited with a non-zero code or empty stdout. */
export class YcExitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {
    super(message)
    this.name = "YcExitError"
  }
}

/** Never log a raw IAM token; use this instead. */
export function redact(token: string): string {
  return `${token.slice(0, 6)}…(${token.length})`
}

/** stderr fragments that mean `yc` opened a browser and is waiting for login. */
const INTERACTIVE_MARKER = /web site will be opened|you are going to be authenticated/i
export const DEFAULT_QUIET_TIMEOUT_MS = 10_000
export const DEFAULT_INTERACTIVE_TIMEOUT_MS = 300_000 // 5 minutes
export const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000 // IAM tokens live 12h
export const DEFAULT_SAFETY_MS = 60 * 60 * 1000 // refresh 1h before expiry
export const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60 * 1000

export interface TokenManagerOptions {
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
}

export interface TokenManagerHost {
  /** Load the persisted token state, if any. */
  load(): Promise<TokenState | undefined>
  /** Persist the token state (plugin-scoped storage). */
  save(state: TokenState): Promise<void>
  /** Emit a lifecycle event (RPC events, logs, ...). */
  emit(event: TokenEvent): Promise<void> | void
  /** Structured log sink; never pass the raw token here. */
  log(message: string, data?: Record<string, unknown>): void
}

export class TokenManager {
  private readonly profile: string | undefined
  private readonly ycBin: string
  private readonly quietTimeoutMs: number
  private readonly interactiveTimeoutMs: number
  private readonly tokenTtlMs: number
  private readonly safetyMs: number
  private readonly lockPath: string | undefined
  private readonly spawn: NonNullable<TokenManagerOptions["spawn"]>
  private readonly host: TokenManagerHost

  private state: TokenState | undefined
  private inflight: Promise<TokenState> | undefined
  private ignoreStorage = false
  private lastError: Error | undefined

  constructor(options: TokenManagerOptions, host: TokenManagerHost) {
    this.profile = options.profile
    this.ycBin = options.ycBin ?? "yc"
    this.quietTimeoutMs = options.quietTimeoutMs ?? DEFAULT_QUIET_TIMEOUT_MS
    this.interactiveTimeoutMs = options.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS
    this.safetyMs = options.safetyMs ?? DEFAULT_SAFETY_MS
    this.lockPath = options.lockPath
    this.spawn = options.spawn ?? nodeSpawn
    this.host = host
    this.state = options.initial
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
   */
  async ensure(): Promise<TokenState> {
    if (this.isValid()) return this.state!
    this.inflight ??= this.doEnsure().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  /** Force a refresh even when the cache is still valid. */
  async force(): Promise<TokenState> {
    this.state = undefined
    // The stored token may be the stale one we are rejecting right now:
    // skip the storage fallback once so ensure() really calls `yc`.
    this.ignoreStorage = true
    return this.ensure()
  }

  /** Is a refresh currently running (and is it the interactive browser flow)? */
  status(): { refreshing: boolean; expired: boolean; expiresAt?: number } {
    return {
      refreshing: this.inflight !== undefined,
      expired: this.isExpired(),
      expiresAt: this.state?.expiresAt,
    }
  }

  private async doEnsure(): Promise<TokenState> {
    const skipStorage = this.ignoreStorage
    this.ignoreStorage = false
    if (this.state !== undefined) {
      if (this.isValid(this.state)) return this.state
    } else if (!skipStorage) {
      const stored = await this.host.load()
      if (stored && stored.token) {
        this.state = stored
        if (this.isValid(stored)) {
          this.host.log("token loaded from storage", { expiresAt: stored.expiresAt })
          return stored
        }
        this.state = undefined
        // Stored token is close to expiry: fall through to a fresh `yc` call
        // (it is cheap and silent while the yc session is alive).
      }
    }

    return this.refreshWithLock(skipStorage)
  }

  private async refreshWithLock(skipStorage: boolean): Promise<TokenState> {
    const lock = this.lockPath ?? refreshLockPath()
    const acquired = await this.acquireLock(lock)
    if (acquired.kind === "borrowed") {
      this.state = acquired.state
      this.host.log("token picked up from a concurrent refresh", { expiresAt: acquired.state.expiresAt })
      return acquired.state
    }
    if (acquired.kind === "timeout") {
      throw new YcTimeoutError(
        "Yandex AI Studio: the IAM token is already being refreshed in another instance of opencode. " +
          "Finish the sign-in in the browser or try later (the /yc-auth command).",
        false,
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
          this.host.log("token picked up from storage under the refresh lock", { expiresAt: stored.expiresAt })
          return stored
        }
      }
      const token = await this.runYc()
      this.state = { token, expiresAt: Date.now() + this.tokenTtlMs }
      await this.host.save(this.state)
      this.lastError = undefined
      this.host.log("token refreshed", { expiresAt: this.state.expiresAt })
      await this.host.emit({ type: "auth.succeeded", profile: this.profile, expiresAt: this.state.expiresAt })
      return this.state
    } finally {
      await this.releaseLock(lock, acquired.startedAt)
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

  /**
   * Run `yc iam create-token` and return the raw token. With no `profile`
   * option the CLI runs without `--profile`, i.e. against yc's own active
   * profile (`yc config profile get`), not an assumed "default".
   *
   * Two modes, distinguished by stderr markers:
   * - quiet: cached federation session, answers in ~1s; killed after quietTimeoutMs.
   * - interactive: `yc` opened a browser and blocks until login; we emit
   *   `auth.waiting` immediately and allow up to interactiveTimeoutMs.
   */
  private async runYc(): Promise<string> {
    const quietMs = this.quietTimeoutMs
    // Display/диагностика: команда ровно в том виде, в котором она запускается.
    const cli = this.profile === undefined ? `${this.ycBin} iam create-token` : `${this.ycBin} iam create-token --profile ${this.profile}`
    const args = this.profile === undefined ? ["iam", "create-token"] : ["iam", "create-token", "--profile", this.profile]
    const child = this.spawn(this.ycBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanYcEnv(process.env),
    })

    let stdout = ""
    let stderr = ""
    let interactive = false
    let killed = false
    let timer: ReturnType<typeof setTimeout> = setTimeout(kill, quietMs)

    function kill() {
      killed = true
      child.kill()
    }
    const extendToInteractive = () => {
      clearTimeout(timer)
      timer = setTimeout(kill, this.interactiveTimeoutMs)
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
      if (!interactive && INTERACTIVE_MARKER.test(stderr)) {
        interactive = true
        this.host.log("interactive re-auth: browser opened, waiting for login", {
          timeoutMs: this.interactiveTimeoutMs,
        })
        void this.host.emit({
          type: "auth.waiting",
          profile: this.profile,
          timeoutMs: this.interactiveTimeoutMs,
        })
        extendToInteractive()
      }
    })

    const code: number | null = await new Promise((resolve) => {
      child.on("error", (err) => {
        clearTimeout(timer)
        this.lastError = err
        resolve(-1)
        stderr += String(err)
      })
      child.on("close", (exitCode) => {
        clearTimeout(timer)
        resolve(exitCode)
      })
    })

    if (killed) {
      const reason = interactive
        ? `Yandex AI Studio: the browser sign-in was not completed within ${Math.round(this.interactiveTimeoutMs / 1000)} s. ` +
          `Sign in and try again (the /yc-auth command, or a new start of opencode). ` +
          `To check by hand: ${cli}`
        : `Yandex AI Studio: ${this.ycBin} iam create-token did not answer within ${Math.round(quietMs / 1000)} s (quiet mode). ` +
          `Check that yc is installed and the network works: ${cli}`
      this.lastError = new YcTimeoutError(reason, interactive)
      this.host.emit({
        type: "auth.failed",
        profile: this.profile,
        reason,
        timedOut: true,
      })
      throw this.lastError
    }

    const token = stdout.trim()
    if (code !== 0 || !token) {
      const reason =
        `Yandex AI Studio: ${cli} ` +
        `exited with code ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : ""}`
      this.lastError = new YcExitError(reason, code, stderr)
      this.host.emit({ type: "auth.failed", profile: this.profile, reason, timedOut: false })
      throw this.lastError
    }

    this.host.log("yc returned a token", { token: redact(token), interactive })
    return token
  }
}
