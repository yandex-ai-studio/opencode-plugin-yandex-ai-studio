import { spawn as nodeSpawn } from "node:child_process"
import type { Logger } from "./log.js"
import { redact, TokenSourceError, type TokenSource, type TokenSourceHandlers } from "./token-source.js"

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

export const DEFAULT_QUIET_TIMEOUT_MS = 10_000

/** stderr fragments that mean `yc` opened a browser and is waiting for login. */
const INTERACTIVE_MARKER = /web site will be opened|you are going to be authenticated/i

/** `yc` was killed because it did not produce a token in time. */
export class YcTimeoutError extends TokenSourceError {
  constructor(message: string, interactive: boolean, detail: string = message) {
    super(message, interactive, detail, true)
    this.name = "YcTimeoutError"
  }
}

/** `yc` exited with a non-zero code or empty stdout. */
export class YcExitError extends TokenSourceError {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
    /** true when `yc` had opened the browser before it exited. */
    interactive: boolean = false,
    /** What happened, without the advice to the user. */
    detail: string = message,
  ) {
    super(message, interactive, detail)
    this.name = "YcExitError"
  }
}

/** `yc` was stopped because the user cancelled the sign-in in its browser. */
export class YcCancelledError extends TokenSourceError {
  constructor() {
    super(
      "Yandex AI Studio: the sign-in was cancelled. To sign in run the /yc-auth command, or start opencode again.",
      true,
      "The sign-in was cancelled",
      false,
      true,
    )
    this.name = "YcCancelledError"
  }
}

export interface YcTokenSourceOptions {
  /** `yc` profile; when unset, `yc` runs without `--profile` (its active profile). */
  readonly profile?: string
  readonly ycBin?: string
  /** How long `yc` may take before it opens the browser. */
  readonly quietTimeoutMs?: number
  /** How long the browser sign-in may take. The manager owns the number and passes it here. */
  readonly interactiveTimeoutMs: number
  /** How `yc` is started (default: `child_process.spawn`). Tests inject a fake. */
  readonly spawn?: typeof nodeSpawn
}

/**
 * The token source that asks the Yandex Cloud CLI (`yc iam create-token`).
 * It knows nothing about the life of the sign-in: what to do when `yc` opens
 * the browser is decided by the manager through `browserOpen`.
 */
export function createYcTokenSource(options: YcTokenSourceOptions, log: Pick<Logger, "debug">): TokenSource {
  const profile = options.profile
  const ycBin = options.ycBin ?? "yc"
  const quietTimeoutMs = options.quietTimeoutMs ?? DEFAULT_QUIET_TIMEOUT_MS
  const interactiveTimeoutMs = options.interactiveTimeoutMs
  const spawn = options.spawn ?? nodeSpawn
  /** True once the user cancelled the attempt that is running. */
  let cancelled = false

  /**
   * With no `profile` option the CLI runs without `--profile`, i.e. against
   * yc's own active profile (`yc config profile get`), not an assumed "default".
   *
   * Two modes, distinguished by stderr markers:
   * - quiet: cached federation session, answers in ~1s; killed after quietTimeoutMs.
   * - interactive: `yc` opened a browser and blocks until login; the manager
   *   is told at once and allows up to interactiveTimeoutMs.
   */
  async function runYc(handlers: TokenSourceHandlers): Promise<string> {
    // Display/диагностика: команда ровно в том виде, в котором она запускается.
    const cli = profile === undefined ? `${ycBin} iam create-token` : `${ycBin} iam create-token --profile ${profile}`
    const args = profile === undefined ? ["iam", "create-token"] : ["iam", "create-token", "--profile", profile]
    log.debug("yc started", { command: cli, timeoutMs: quietTimeoutMs })
    const startedAt = Date.now()
    const child = spawn(ycBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: cleanYcEnv(process.env),
    })
    cancelled = false

    let stdout = ""
    let stderr = ""
    let killed = false
    let opened = false
    let timer: ReturnType<typeof setTimeout> = setTimeout(kill, quietTimeoutMs)

    function kill() {
      killed = true
      child.kill()
    }
    const extendToInteractive = () => {
      clearTimeout(timer)
      timer = setTimeout(kill, interactiveTimeoutMs)
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
      if (!opened && INTERACTIVE_MARKER.test(stderr)) {
        opened = true
        // From here the user may cancel the sign-in: the window of the
        // interface part stops `yc` through the function given here.
        handlers.browserOpen(() => {
          cancelled = true
          kill()
        })
        extendToInteractive()
      }
    })

    const code: number | null = await new Promise((resolve) => {
      child.on("error", (err) => {
        clearTimeout(timer)
        resolve(-1)
        stderr += String(err)
      })
      child.on("close", (exitCode) => {
        clearTimeout(timer)
        resolve(exitCode)
      })
    })

    // The user cancelled: whatever the exit code says, it is not a failure of `yc`.
    if (cancelled) throw new YcCancelledError()
    if (killed) {
      // A failure of the attempt only: the report and the state of the sign-in are made by the manager.
      if (opened) {
        throw new YcTimeoutError(
          `Yandex AI Studio: the browser sign-in was not completed within ${Math.round(interactiveTimeoutMs / 1000)} s. ` +
            `Sign in and try again (the /yc-auth command, or a new start of opencode). ` +
            `To check by hand: ${cli}`,
          true,
          `The browser sign-in was not completed within ${Math.round(interactiveTimeoutMs / 1000)} s`,
        )
      }
      throw new YcTimeoutError(
        `Yandex AI Studio: ${ycBin} iam create-token did not answer within ${Math.round(quietTimeoutMs / 1000)} s (quiet mode). ` +
          `Check that yc is installed and the network works: ${cli}`,
        false,
        `${cli} did not answer within ${Math.round(quietTimeoutMs / 1000)} s`,
      )
    }

    const token = stdout.trim()
    if (code !== 0 || !token) {
      const output = stderr.trim()
      // The token is printed on stdout, so the error output can be quoted.
      log.debug("yc finished without a token", { code, interactive: opened, tookMs: Date.now() - startedAt, output: output.slice(0, 300) })
      // -1 is the code of a `yc` that could not be started at all.
      const detail = code === -1 ? `${cli} could not be started: ${output}` : `${cli} exited with code ${code}${output ? `: ${output}` : ""}`
      // Once the browser was opened, the attempt was the user's to finish:
      // whatever the exit code says, the sign-in was not completed.
      const reason = opened
        ? `Yandex AI Studio: the browser sign-in did not end in a sign-in: ${detail}. ` +
          `Sign in and try again (the /yc-auth command, or a new start of opencode).`
        : `Yandex AI Studio: ${detail}. To try again run the /yc-auth command, or start opencode again.`
      throw new YcExitError(reason, code, stderr, opened, detail)
    }

    log.debug("yc returned a token", { token: redact(token), interactive: opened, tookMs: Date.now() - startedAt })
    return token
  }

  return {
    event: { profile },
    acquire: ({ browserOpen }) => runYc({ browserOpen }),
  }
}
