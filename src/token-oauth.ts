/**
 * The source of tokens that signs in through the browser (OAuth). It knows
 * how to ask for a token; what to do when there is none is decided by the
 * manager of the token (`src/token.ts`), which calls `acquire()`.
 *
 * One attempt goes like this:
 * 1. When a refresh token is saved, the token is asked for with it, silently.
 *    - A temporary refusal (no answer, a server in trouble) changes nothing:
 *      the refresh token stays, and the attempt ends without asking the user,
 *      so that it is repeated later.
 *    - A final refusal (`invalid_token`, `invalid_grant`) drops the refresh
 *      token: the account has to sign in again, and the attempt goes on with
 *      the next step.
 * 2. The sign-in in the browser: a listener on 127.0.0.1 waits for the
 *    browser to come back with the code, which is then exchanged for tokens.
 *    The manager is told before the browser opens and gets the function that
 *    stops the attempt, which is what the user's cancel does.
 *
 * The protocol itself (`src/oauth.ts`) is not decided here, only the order of
 * its steps. Nothing of the sign-in that is a secret reaches the log.
 */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Logger } from "./log.js"
import {
  CALLBACK_PATH,
  callbackUri,
  createOAuthClient,
  createPkce,
  type DpopKey,
  type OAuthEndpoints,
  OAuthError,
  readCallback,
} from "./oauth.js"
import { TokenSourceError, type TokenSource, type TokenSourceDetails, type TokenSourceHandlers } from "./token-source.js"

/**
 * What the source keeps between its attempts, in the storage of the plugin
 * (shared by every instance of it). Never a secret in the log.
 */
export interface OAuthSaved {
  readonly refreshToken?: string
  /** When the token was last refreshed with the refresh token. */
  readonly refreshedAt?: number
  /** True once the server refused the saved refresh token for good: the sign-in is repeated when the token ends. */
  readonly refreshRejected?: boolean
}

export interface OAuthStore {
  load(): Promise<OAuthSaved | undefined>
  save(saved: OAuthSaved): Promise<void>
}

export interface OAuthTokenSourceOptions {
  readonly endpoints: OAuthEndpoints
  readonly key: DpopKey
  /** How long the sign-in in the browser may take. The manager owns the number and passes it here. */
  readonly interactiveTimeoutMs: number
  readonly store: OAuthStore
  /** Opens the address in the browser of the user. Tests inject one that does not open anything. */
  readonly openBrowser: (address: string) => Promise<void> | void
  readonly log: Pick<Logger, "debug" | "info" | "warn">
}

/**
 * Whether a refusal of the refresh is final: the server refused the request
 * itself by name (RFC 6749: `invalid_token`, `invalid_grant`, …), which the
 * plugin would make the same way again. A server in trouble, a limit or no
 * answer at all is not final: the refresh token is kept and the request is
 * repeated later.
 */
export function isFinalRefusal(err: unknown): boolean {
  return err instanceof OAuthError && err.status === 400 && err.code !== undefined
}

/** The page the browser is shown when the sign-in is over: the tab can be closed. */
const page = (text: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Yandex AI Studio</title></head>` +
  `<body style="font-family: sans-serif; margin: 3em auto; max-width: 36em; line-height: 1.5"><h2>Yandex AI Studio</h2><p>${text}</p></body></html>`

/** The user cancelled the sign-in, or the server answered that it was cancelled. */
const cancelled = (): TokenSourceError =>
  new TokenSourceError(
    "Yandex AI Studio: the sign-in was cancelled. To sign in run the /yc-auth command, or start opencode again.",
    true,
    "The sign-in was cancelled",
  )

/**
 * The source of tokens of the OAuth sign-in. One instance serves every
 * attempt of one manager.
 */
export function createOAuthTokenSource(options: OAuthTokenSourceOptions): TokenSource {
  const { endpoints, key, store, log } = options
  const client = createOAuthClient({ endpoints, key, log })
  /** What is saved, as this source last saw it; read at every attempt, so that the instances of the plugin agree. */
  let saved: OAuthSaved | undefined
  /** Ends the sign-in whose browser is open, while there is one. */
  let stopOpen: (() => void) | undefined
  // What is saved is read at once too: the window of `/yc-debug` must know
  // about a saved refresh token while the token itself still works.
  void store
    .load()
    .then((stored) => {
      if (saved === undefined) saved = stored
    })
    .catch(() => {})

  /** Saves what the source keeps, here and in the storage of the plugin. */
  const keep = async (next: OAuthSaved): Promise<void> => {
    saved = next
    await store.save(next)
  }

  /** The token from the refresh token, when there is one that works. */
  async function refreshWith(): Promise<string | undefined> {
    const refreshToken = saved?.refreshToken
    if (refreshToken === undefined || refreshToken === "") return undefined
    try {
      const tokens = await client.refresh(refreshToken)
      // Seen live: a working refresh gives the same refresh token back; one that the answer does not name stays.
      await keep({ refreshToken: tokens.refreshToken ?? refreshToken, refreshedAt: Date.now() })
      log.debug("oauth token refreshed with the refresh token", { hasNewRefreshToken: tokens.refreshToken !== undefined })
      return tokens.accessToken
    } catch (err) {
      if (isFinalRefusal(err)) {
        const refusal = err as OAuthError
        log.warn("oauth refresh rejected", { final: true, status: refusal.status, code: refusal.code })
        // The account has to sign in again; the sign-in of this attempt goes on.
        await keep({ refreshRejected: true })
        return undefined
      }
      log.warn("oauth refresh rejected", { final: false, error: (err as Error).message })
      throw new TokenSourceError(
        "Yandex AI Studio: the IAM token could not be refreshed with the refresh token. " +
          "The plugin tries again later; the /yc-auth command asks now.",
        false,
        `The refresh token was not accepted: ${(err as Error).message}`,
      )
    }
  }

  /** The browser was open, but the sign-in did not end in a token; what the server said is quoted. */
  const signInFailed = (err: unknown): TokenSourceError => {
    const said = (err as Error).message
    return new TokenSourceError(
      `${said} Sign in and try again (the /yc-auth command, or a new start of OpenCode).`,
      true,
      `The browser sign-in did not end in a sign-in: ${said}`,
    )
  }

  /** The token came, but the refresh token could not be saved: the next attempt cannot use it. */
  const storageFailed = (err: unknown): TokenSourceError =>
    new TokenSourceError(
      `Yandex AI Studio: the sign-in could not be saved (${(err as Error).message}). Sign in again (the /yc-auth command).`,
      true,
      `The sign-in could not be saved: ${(err as Error).message}`,
    )

  /** The sign-in in the browser. */
  function signIn(browserOpen: (stop: () => void) => void): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      /** What the sign-in started with; the answer of the browser has to match it. */
      const pkce = createPkce()
      const state = randomBytes(32).toString("base64url")
      let redirectUri = ""
      let over = false
      let timer: ReturnType<typeof setTimeout> | undefined

      /** The attempt is over: the listener is closed, and nothing of it happens any more. */
      const finish = (outcome: () => void): void => {
        if (over) return
        over = true
        clearTimeout(timer)
        stopOpen = undefined
        server.close()
        outcome()
      }

      const server: Server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://localhost")
        const html = { "content-type": "text/html; charset=utf-8" }
        if (url.pathname !== CALLBACK_PATH) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found")
          return
        }
        let answer: ReturnType<typeof readCallback>
        try {
          answer = readCallback(url.searchParams, state)
        } catch (err) {
          // Not the answer to this sign-in: the listener stays, the right one may still come.
          log.warn("oauth sign-in callback rejected", { reason: (err as Error).name })
          response.writeHead(400, html).end(page("This is not the answer to the sign-in that is open. Close this tab."))
          return
        }
        log.debug("oauth callback received", { code: "code" in answer, refused: "error" in answer })
        if ("error" in answer) {
          response.writeHead(200, html).end(page("The sign-in was cancelled. You can close this tab."))
          finish(() => reject(cancelled()))
          return
        }
        const code = answer.code
        // The browser waits for the exchange of the code: its page then says how the sign-in ended.
        void client
          .exchangeCode({ code, redirectUri, verifier: pkce.verifier })
          .then(async (tokens) => {
            response.writeHead(200, html).end(page("Signed in to Yandex AI Studio. You can close this tab."))
            finish(() => {
              void keep(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken, refreshedAt: Date.now() })
                // The account gets no refresh token: the sign-in is needed again when this token ends.
                .then(() => {
                  if (tokens.refreshToken === undefined) log.warn("oauth server gives no refresh token", {})
                  resolve(tokens.accessToken)
                })
                .catch((err: unknown) => reject(storageFailed(err)))
            })
          })
          .catch((err: unknown) => {
            // The browser was open, so this was the user's attempt; what the server said is quoted.
            response.writeHead(200, html).end(page("The sign-in did not complete. Return to OpenCode and try again (the /yc-auth command)."))
            finish(() => reject(signInFailed(err)))
          })
      })

      // Another program holds the port: the user was asked for nothing.
      server.on("error", (err: NodeJS.ErrnoException) => {
        log.warn("oauth port is busy", { port: endpoints.callbackPort, error: err.message })
        finish(() =>
          reject(
            new TokenSourceError(
              `Yandex AI Studio: port ${endpoints.callbackPort} of the OAuth sign-in is taken by another program. ` +
                "Close that program, or set another port in the option oauthCallbackPort, then try again (the /yc-auth command).",
              false,
              `Port ${endpoints.callbackPort} of the OAuth sign-in is taken by another program (${err.message})`,
            ),
          ),
        )
      })

      // The manager logs the cancellation: from its side the attempt ends as cancelled.
      stopOpen = () => finish(() => reject(cancelled()))

      timer = setTimeout(() => {
        finish(() =>
          reject(
            new TokenSourceError(
              `Yandex AI Studio: the browser sign-in was not completed within ${Math.ceil(options.interactiveTimeoutMs / 1000)} s. ` +
                `Sign in and try again (the /yc-auth command, or a new start of OpenCode).`,
              true,
              `The browser sign-in was not completed within ${Math.ceil(options.interactiveTimeoutMs / 1000)} s`,
              true,
            ),
          ),
        )
      }, options.interactiveTimeoutMs)

      server.listen(endpoints.callbackPort, "127.0.0.1", () => {
        // With the port 0 the system chose one: the address of return is made from the real one.
        redirectUri = callbackUri((server.address() as { port: number }).port)
        const address = client.authorizeUrl({ redirectUri, challenge: pkce.challenge, state })
        // From here the user is asked to sign in, and may cancel it.
        browserOpen(() => stopOpen?.())
        log.debug("oauth authorize url built", { issuer: endpoints.issuer })
        Promise.resolve()
          .then(() => options.openBrowser(address))
          .catch((err: unknown) => {
            // The address of the sign-in is not written anywhere: it holds the state.
            const why = (err as Error).message
            log.warn("oauth browser could not be opened", { error: why })
            finish(() =>
              reject(
                new TokenSourceError(
                  `Yandex AI Studio: the browser could not be opened (${why}). ` +
                    "Set the environment variable BROWSER to a program that opens an address, then try again (the /yc-auth command).",
                  false,
                  `The browser could not be opened: ${why}`,
                ),
              ),
            )
          })
      })
    })
  }

  return {
    event: { method: "oauth" },
    details: (): TokenSourceDetails => ({
      refresh: saved?.refreshToken !== undefined ? "present" : saved?.refreshRejected === true ? "rejected" : "none",
      ...(saved?.refreshedAt === undefined ? {} : { refreshedAt: saved.refreshedAt }),
      key: "present",
    }),
    acquire: async ({ browserOpen }: TokenSourceHandlers): Promise<string> => {
      saved = await store.load().catch(() => undefined)
      const refreshed = await refreshWith()
      if (refreshed !== undefined) return refreshed
      return signIn(browserOpen)
    },
  }
}

/**
 * The file of the key of the sign-in: in the data directory of OpenCode,
 * beside the log of the plugin (`$XDG_DATA_HOME/opencode/plugin/yandex-ai-studio/`).
 */
export function dpopKeyFile(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "plugin", "yandex-ai-studio", "dpop-key.json")
}

/**
 * A source that has no way to get a token: an option of the OAuth sign-in
 * cannot be used, or the key of the sign-in cannot be read. Every attempt
 * ends with the reason, and the user is asked for nothing until it is fixed.
 */
export function unusableOAuthSource(error: Error, details: TokenSourceDetails): TokenSource {
  return {
    event: { method: "oauth" },
    details: () => details,
    acquire: async () => {
      throw new TokenSourceError(error.message, false, error.message)
    },
  }
}

/**
 * Opens the address in the browser of the user. The program named in the
 * environment variable `BROWSER` is started when it is set (a convention of
 * the desktop: the program gets the address as its only argument); otherwise
 * the program of the desktop opens it. The program is not waited for.
 */
/** How long the program that opens the browser may take to end well before it is taken to have opened the browser. */
export const BROWSER_START_MS = 3_000

export function openInBrowser(address: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const custom = env.BROWSER
  const [command, args] =
    custom !== undefined && custom !== ""
      ? [custom, [address]]
      : process.platform === "darwin"
        ? ["open", [address]]
        : process.platform === "win32"
          // Not through a shell: the address holds characters a shell reads as its own.
          ? ["rundll32", ["url.dll,FileProtocolHandler", address]]
          : ["xdg-open", [address]]
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore", detached: true })
    let settled = false
    /** The browser is taken to be open when the program ends well or keeps running: a browser that was started directly does not end. */
    const settle = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err === undefined) resolve()
      else reject(err)
    }
    const timer = setTimeout(() => settle(), BROWSER_START_MS)
    // The timer must not keep OpenCode alive.
    timer.unref()
    child.on("error", (err) => settle(err))
    child.on("spawn", () => child.unref())
    // A program that ends with an error at once found no browser to open.
    child.on("exit", (code) => settle(code === 0 ? undefined : new Error(`${command} exited with code ${code}`)))
  })
}
