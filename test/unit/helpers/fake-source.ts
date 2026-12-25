/**
 * A fake source of tokens for the tests of TokenManager: every attempt is
 * recorded, and the test scripts what an attempt does — answers with a token
 * at once, opens the browser and answers later or never, or fails. What the
 * manager is told is what a real source tells it: the browser opens through
 * `browserOpen`, and the function given there stops the attempt (the user
 * cancelled it, or its time was over).
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TokenSourceError, type TokenSource, type TokenSourceHandlers } from "../../../src/token-source.js"

/** Why an attempt ended when its browser was closed before the sign-in: the user stopped it. */
const CANCELLED = "The sign-in was cancelled"
/** The limit of the sign-in of the fake source, the way the OAuth source limits it. */
const BROWSER_LIMIT_MS = 300_000

/**
 * The error of an attempt that broke: with the advice the sources of the
 * plugin give, so that the messages to the user say how to try again.
 */
export function failure(detail: string): TokenSourceError {
  return new TokenSourceError(
    `Yandex AI Studio: ${detail}. To try again run the /yc-auth command, or start opencode again.`,
    false,
    detail,
  )
}

/** One attempt to get a token, as the test scripts it. */
export class FakeAttempt {
  /** The token the attempt ends with; rejects with its error. */
  readonly outcome: Promise<string>
  /** True once the browser was announced to the manager. */
  opened = false
  /** True when the attempt was stopped through the function given at `browserOpen`: the user cancelled it, or its time was over. */
  stopped = false
  #handlers: TokenSourceHandlers | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  #settle!: { resolve: (token: string) => void; reject: (err: Error) => void }

  /** `timeoutMs`: how long the browser may stay open before the attempt fails on its own, as a real source decides it. */
  constructor(readonly timeoutMs = BROWSER_LIMIT_MS) {
    this.outcome = new Promise<string>((resolve, reject) => {
      this.#settle = { resolve, reject }
    })
  }

  /** The manager asked for a token: what it is told from now on goes through these. */
  begin(handlers: TokenSourceHandlers): void {
    this.#handlers = handlers
  }

  /** Ends the attempt with a token; the browser was never opened. */
  succeed(token = "t0ken-quiet-0123456789"): this {
    return this.end(() => this.#settle.resolve(token))
  }

  /**
   * The browser opens for the sign-in, and the attempt ends with a token
   * `delayMs` later — or goes on until something else ends it, when no delay
   * is given.
   */
  interactiveLogin(token: string, delayMs?: number): this {
    this.openBrowser()
    if (delayMs !== undefined) this.#timer = setTimeout(() => this.succeed(token), delayMs)
    return this
  }

  /** The browser opens for the sign-in and nobody signs in: the attempt ends when the user cancels it or its time is over. */
  openBrowser(): this {
    if (this.opened) return this
    this.opened = true
    this.#handlers!.browserOpen(() => this.stop(true))
    this.#timer = setTimeout(() => this.stop(false), this.timeoutMs)
    return this
  }

  /** The attempt breaks with the error; a string is the reason of a failure of the source, without the browser. */
  fail(error: string | Error = failure("the sign-in server did not answer")): this {
    return this.end(() => this.#settle.reject(typeof error === "string" ? failure(error) : error))
  }

  /** The attempt is stopped while its browser is open: by the user, or because its time was over. */
  private stop(cancelledByUser: boolean): void {
    this.stopped = true
    const seconds = Math.ceil(this.timeoutMs / 1000)
    const timedOut = !cancelledByUser
    // The texts are those of the OAuth source, which the tests of the interface part repeat.
    this.#settle.reject(
      timedOut
        ? new TokenSourceError(
            `Yandex AI Studio: the browser sign-in was not completed within ${seconds} s. Sign in and try again (the /yc-auth command, or a new start of OpenCode).`,
            true,
            `The browser sign-in was not completed within ${seconds} s`,
            true,
          )
        : new TokenSourceError("Yandex AI Studio: the sign-in was cancelled. To sign in run the /yc-auth command, or start opencode again.", true, CANCELLED, false, true),
    )
  }

  private end(what: () => void): this {
    clearTimeout(this.#timer)
    this.#timer = undefined
    what()
    return this
  }
}

/** The options of the fake source: the same as the manager is given for the sign-in. */
export interface FakeSourceOptions {
  /** How long the browser may stay open; the manager is told as if the sign-in had this limit. */
  readonly interactiveTimeoutMs?: number
}

/** A source whose every attempt is recorded in `calls`, in order. */
export function fakeSource(options: FakeSourceOptions = {}): { source: TokenSource; calls: FakeAttempt[] } {
  const calls: FakeAttempt[] = []
  const source: TokenSource = {
    acquire: (handlers) => {
      const attempt = new FakeAttempt(options.interactiveTimeoutMs)
      attempt.begin(handlers)
      calls.push(attempt)
      return attempt.outcome
    },
    details: async () => ({}),
    signOut: async () => ({ refresh: "none", access: "none", problems: [] }),
  }
  return { source, calls }
}

/** A fresh directory per test file, removed when the file is done. */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}
