import { afterAll, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"
import {
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_SAFETY_MS,
  DEFAULT_TOKEN_TTL_MS,
  redact,
  SignInStoppedError,
  SIGN_IN_ATTEMPTS_LIMIT,
  TokenManager,
  type TokenManagerHost,
  type TokenManagerOptions,
  type TokenState,
} from "../../src/token.js"
import { cleanYcEnv, DEFAULT_QUIET_TIMEOUT_MS, YcCancelledError, YcExitError, YcTimeoutError } from "../../src/token-yc.js"
import { fakeYc, tempDir } from "./helpers/fake-yc.js"
import { fakeHost, freshToken } from "./helpers/token-host.js"

const dir = tempDir("yandex-ai-studio-token-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const TOKEN = "t0ken-0123456789-abcdefghijklmnop"

/** A manager with a fake `yc` and short timeouts, so every scenario runs in milliseconds. */
function managerWith(host: TokenManagerHost, options: Partial<TokenManagerOptions> = {}) {
  const yc = fakeYc()
  const manager = new TokenManager(
    {
      lockPath: join(dir, `lock-${Math.random()}.lock`),
      spawn: yc.spawn,
      quietTimeoutMs: 40,
      interactiveTimeoutMs: 200,
      tokenTtlMs: 3_600_000,
      safetyMs: 60_000,
      ...options,
    },
    host,
  )
  return { manager, yc }
}

/** Waits until `predicate` holds, so a call that is still in flight has started its work. */
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was not reached in time")
}

describe("cleanYcEnv", () => {
  test("removes the yc credential variables and keeps the rest", () => {
    const env = { PATH: "/bin", YC_API_KEY: "k", YC_TOKEN: "t", YC_IAM_TOKEN: "i", YC_SERVICE_ACCOUNT_KEY: "s", YC_SERVICE_ACCOUNT_KEY_FILE: "/f" }
    expect(cleanYcEnv(env)).toEqual({ PATH: "/bin" })
  })

  test("does not mutate the environment it was given", () => {
    const env = { PATH: "/bin", YC_TOKEN: "t" }
    cleanYcEnv(env)
    expect(env).toEqual({ PATH: "/bin", YC_TOKEN: "t" })
  })
})

describe("redact", () => {
  test("keeps only the first six characters and the length", () => {
    expect(redact("t0ken-0123456789-abcdefghijklmnop")).toBe("t0ken-…(33)")
  })
})

describe("TokenManager", () => {
  test("default timings", () => {
    expect([DEFAULT_QUIET_TIMEOUT_MS, DEFAULT_REFRESH_INTERVAL_MS, DEFAULT_SAFETY_MS, DEFAULT_TOKEN_TTL_MS]).toEqual([
      10_000, 30 * 60_000, 60 * 60_000, 12 * 60 * 60_000,
    ])
  })

  test("a valid stored token is used without calling yc", async () => {
    const { host, store } = fakeHost()
    store.set("iam-token", freshToken())
    const { manager, yc } = managerWith(host)
    expect((await manager.ensure()).token).toBe("t0ken-fresh-0123456789")
    expect(yc.calls).toHaveLength(0)
    expect(manager.isValid()).toBe(true)
    expect(manager.isExpired()).toBe(false)
  })

  test("the initial state is the manager's from the start, before any refresh", async () => {
    // The first refresh may wait for `yc`; the state of the token is known before it.
    const saved = freshToken("t0ken-saved-0123456789")
    const { manager, yc } = managerWith(fakeHost().host, { initial: saved })

    expect(manager.peek()).toBe("t0ken-saved-0123456789")
    expect(manager.status()).toEqual({ refreshing: false, expired: false, expiresAt: saved.expiresAt })
    // The saved token is used as the one loaded from the storage would be.
    expect((await manager.ensure()).token).toBe("t0ken-saved-0123456789")
    expect(yc.calls).toHaveLength(0)
  })

  test("an expired initial token is reported as expired, not as missing", () => {
    const expired = { token: "t0ken-old-0123456789", expiresAt: Date.now() - 1_000 }
    const { manager } = managerWith(fakeHost().host, { initial: expired })

    expect(manager.status()).toEqual({ refreshing: false, expired: true, expiresAt: expired.expiresAt })
  })

  test("without an initial state nothing is reported as present", () => {
    const { manager } = managerWith(fakeHost().host)

    expect(manager.peek()).toBeUndefined()
    expect(manager.status()).toEqual({ refreshing: false, expired: true })
  })

  test("without a token it runs `yc iam create-token`, saves the token and reports success", async () => {
    const { host, store, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    expect(yc.calls[0]).toMatchObject({ command: "yc", args: ["iam", "create-token"] })
    expect(manager.status()).toMatchObject({ refreshing: true, expired: true })
    yc.calls[0].child.succeed(TOKEN)
    const state = await pending
    expect(state.token).toBe(TOKEN)
    expect(state.expiresAt).toBeGreaterThan(Date.now() + 3_500_000)
    expect(store.get("iam-token")).toEqual(state)
    expect(events).toEqual([{ type: "auth.succeeded", profile: undefined, expiresAt: state.expiresAt }])
  })

  test("the profile option adds `--profile` and is reported in events", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host, { profile: "sandbox" })
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    expect(yc.calls[0].args).toEqual(["iam", "create-token", "--profile", "sandbox"])
    yc.calls[0].child.succeed(TOKEN)
    await pending
    expect(events).toEqual([expect.objectContaining({ type: "auth.succeeded", profile: "sandbox" })])
  })

  test("concurrent ensure() calls share one `yc` run", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    const calls = [manager.ensure(), manager.ensure(), manager.ensure()]
    await until(() => yc.calls.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(yc.calls).toHaveLength(1)
    yc.calls[0].child.succeed(TOKEN)
    const states = await Promise.all(calls)
    expect(states.map((s) => s.token)).toEqual([TOKEN, TOKEN, TOKEN])
  })

  test("a stored token close to expiry is replaced", async () => {
    const { host, store } = fakeHost()
    store.set("iam-token", { token: "t0ken-old-0123456789", expiresAt: Date.now() + 30_000 })
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
  })

  test("force() replaces a token that is still valid and skips the storage fallback", async () => {
    const { host, store } = fakeHost()
    store.set("iam-token", freshToken())
    const { manager, yc } = managerWith(host)
    const pending = manager.force()
    await until(() => yc.calls.length === 1)
    expect(store.get("iam-token")?.token).toBe("t0ken-fresh-0123456789")
    yc.calls[0].child.succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
    expect(store.get("iam-token")?.token).toBe(TOKEN)
  })

  test("isValid and isExpired follow the expiry time and the safety margin", () => {
    const { host } = fakeHost()
    const { manager } = managerWith(host)
    const state = { token: "t", expiresAt: 1_000_000 }
    // The safety margin (60 s) keeps a token from being used right up to its expiry.
    expect(manager.isValid(state, 1_000_000 - 60_000)).toBe(false)
    expect(manager.isValid(state, 1_000_000 - 60_001)).toBe(true)
    // Nothing was loaded yet: there is no token and it counts as expired.
    expect(manager.peek()).toBeUndefined()
    expect(manager.isExpired(999_999)).toBe(true)
  })

  test("a missing `yc` binary is reported as YcExitError", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.failWith(new Error("spawn yc ENOENT"))
    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(YcExitError)
    expect((err as YcExitError).exitCode).toBe(-1)
    expect(events).toEqual([{ type: "auth.failed", profile: undefined, reason: expect.stringContaining("ENOENT"), timedOut: false }])
  })

  test("a non-zero exit code is reported with the stderr tail", async () => {
    const { host, events, logs } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.stderrAfter("EWRONGPROFILE\n").closeAfter(1)
    const err = (await pending.catch((e: unknown) => e)) as YcExitError
    expect(err).toBeInstanceOf(YcExitError)
    expect(err.exitCode).toBe(1)
    expect(err.message).toContain("EWRONGPROFILE")
    expect(events[0]).toMatchObject({ type: "auth.failed", timedOut: false })
    // No token was obtained, so nothing sensitive can reach the logs.
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("an empty token on a zero exit is still an error", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.closeAfter(0)
    expect(await pending.catch((e: unknown) => e)).toBeInstanceOf(YcExitError)
  })

  test("a silent `yc` is killed after the quiet timeout", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    const err = (await pending.catch((e: unknown) => e)) as YcTimeoutError
    expect(err).toBeInstanceOf(YcTimeoutError)
    expect(err.interactive).toBe(false)
    expect(yc.calls[0].child.killed).toBe(true)
    expect(err.message).toContain("quiet")
    expect(events).toEqual([{ type: "auth.failed", profile: undefined, reason: expect.stringContaining("quiet"), timedOut: true }])
  })

  test("the browser login is announced and may take longer than the quiet timeout", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    // 80 ms is past the 40 ms quiet timeout but well inside the 5 s default.
    yc.calls[0].child.interactiveLogin(TOKEN, 80)
    expect((await pending).token).toBe(TOKEN)
    expect(yc.calls[0].child.killed).toBe(false)
    expect(events.map((e) => e.type)).toEqual(["auth.waiting", "auth.succeeded"])
    expect(events[0]).toMatchObject({ type: "auth.waiting", timeoutMs: 200 })
  })

  test("an unfinished browser login times out as interactive", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    const err = (await pending.catch((e: unknown) => e)) as YcTimeoutError
    expect(err).toBeInstanceOf(YcTimeoutError)
    expect(err.interactive).toBe(true)
    expect(err.message).toContain("/yc-auth")
    expect(events.map((e) => e.type)).toEqual(["auth.waiting", "auth.failed"])
  })

  test("`yc` never receives yc credentials from the environment", async () => {
    const { host } = fakeHost()
    const saved = process.env.YC_API_KEY
    process.env.YC_API_KEY = "must-not-leak"
    try {
      const { manager, yc } = managerWith(host)
      const pending = manager.ensure()
      await until(() => yc.calls.length === 1)
      yc.calls[0].child.succeed(TOKEN)
      await pending
      const env = yc.calls[0].env ?? {}
      // Windows spells the variable `Path`; names there are case-insensitive.
      const value = (name: string) => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
      expect(value("YC_API_KEY")).toBeUndefined()
      expect(value("PATH")).toBe(process.env.PATH)
    } finally {
      if (saved === undefined) delete process.env.YC_API_KEY
      else process.env.YC_API_KEY = saved
    }
  })

  test("logs never contain the raw token", async () => {
    const { host, logs } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.succeed(TOKEN)
    await pending
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
    expect(JSON.stringify(logs)).toContain(redact(TOKEN))
  })

  test("with autologin off a failed attempt without a token stops the plugin: ensure() starts nothing, force() starts a new attempt", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host, { autologin: false })
    const first = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.stderrAfter("EWRONGPROFILE\n").closeAfter(1)
    const err = (await first.catch((e: unknown) => e)) as YcExitError
    expect(err.message).toContain("EWRONGPROFILE")

    expect(manager.phase()).toBe("failed")
    expect(manager.failure()).toEqual({ kind: "failed", reason: "yc iam create-token exited with code 1: EWRONGPROFILE" })
    // The event tells what to do.
    expect(events).toEqual([
      { type: "auth.failed", profile: undefined, reason: expect.stringContaining("/yc-auth"), timedOut: false },
    ])
    // The state is settled: a background cause starts no new attempt.
    const second = manager.ensure().catch((e: unknown) => e)
    expect(await second).toBeInstanceOf(SignInStoppedError)
    expect((await second as SignInStoppedError).message).toContain("EWRONGPROFILE")
    expect(await manager.renew().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(yc.calls).toHaveLength(1)
    expect(manager.phase()).toBe("failed")

    // The command /yc-auth starts a new attempt.
    const third = manager.force()
    await until(() => yc.calls.length === 2)
    yc.calls[1].child.succeed(TOKEN)
    expect((await third).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("by default the plugin asks for a sign-in again after a failed attempt", async () => {
    // The option `autologin` is on: a background cause starts a new attempt,
    // as the plugin did before the states without a sign-in were named.
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    const first = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.closeAfter(1)
    await first.catch(() => {})
    expect(manager.phase()).toBe("failed")

    // The periodic check comes: a new attempt, and the state still tells of the failure until it ends.
    const second = manager.ensure()
    await until(() => yc.calls.length === 2)
    expect(manager.phase()).toBe("refreshing")
    yc.calls[1].child.succeed(TOKEN)
    expect((await second).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("cancel() stops the sign-in whose browser is open and leaves the state signed-out", async () => {
    const { host, events } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")

    expect(manager.cancel()).toBe(true)
    expect(await pending.catch((e: unknown) => e)).toBeInstanceOf(YcCancelledError)
    expect(yc.calls[0].child.killed).toBe(true)
    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The sign-in was cancelled" })
    // The event tells the interface part; it is not a timeout, so no notification about the time is needed.
    expect(events.at(-1)).toEqual({
      type: "auth.failed",
      profile: undefined,
      reason: expect.stringContaining("cancelled"),
      timedOut: false,
    })
    // Afterwards there is nothing to cancel, and the state does not change.
    expect(manager.cancel()).toBe(false)
    expect(manager.phase()).toBe("signed-out")
  })

  test("cancel() with no browser sign-in to cancel does nothing", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    expect(manager.cancel()).toBe(false)

    // A quiet attempt is not the user's to cancel: it ends by itself.
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    expect(manager.cancel()).toBe(false)
    yc.calls[0].child.succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
  })

  test("an unfinished browser login leaves the state signed-out with the reason", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host, { interactiveTimeoutMs: 100 })
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    // The state while the browser is open.
    await until(() => manager.phase() === "interactive")
    await pending.catch(() => {})

    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The browser sign-in was not completed within 0 s" })
    // The new attempt, in a test of milliseconds.
    const again = manager.force()
    await until(() => yc.calls.length === 2)
    yc.calls[1].child.succeed(TOKEN)
    expect((await again).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
  })

  /**
   * One attempt whose browser opens and never gets the sign-in: by a timeout,
   * or by a cancel. It is started by a background cause, or by the user
   * (`force`) when a usable token is already there.
   */
  const failsInBrowser = async (manager: TokenManager, yc: ReturnType<typeof fakeYc>, { cancel = false, force = false } = {}) => {
    const call = yc.calls.length
    const pending = (force ? manager.force() : manager.ensure()).catch((e: unknown) => e)
    await until(() => yc.calls.length === call + 1)
    yc.calls[call].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    if (cancel) manager.cancel()
    await pending
  }

  test("three browser sign-ins in a row without a sign-in stop the plugin asking by itself; /yc-auth starts again", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host, { interactiveTimeoutMs: 100 })

    await failsInBrowser(manager, yc)
    await failsInBrowser(manager, yc)
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The browser sign-in was not completed within 0 s" })
    expect(yc.calls).toHaveLength(2)

    // The third one is the last the plugin starts by itself; the reason says what to do.
    await failsInBrowser(manager, yc)
    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({
      kind: "signed-out",
      reason:
        "The browser sign-in was not completed within 0 s. The browser sign-in did not end in a sign-in 3 times in a row: " +
        "the plugin will not ask for a sign-in by itself again. Run the /yc-auth command, or start opencode again.",
    })

    // A background cause starts nothing now.
    const refused = (await manager.ensure().catch((e: unknown) => e)) as SignInStoppedError
    expect(refused).toBeInstanceOf(SignInStoppedError)
    expect(yc.calls).toHaveLength(3)

    // The user asks: the count starts again.
    const again = manager.force()
    await until(() => yc.calls.length === 4)
    yc.calls[3].child.succeed(TOKEN)
    expect((await again).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("a cancelled sign-in counts like one that was not completed", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)

    await failsInBrowser(manager, yc, { cancel: true })
    await failsInBrowser(manager, yc, { cancel: true })
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The sign-in was cancelled" })
    await failsInBrowser(manager, yc, { cancel: true })
    expect(manager.failure()?.reason).toContain("3 times in a row")
    expect(await manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
  })

  test("a sign-in that ends well starts the count again", async () => {
    // The token lives for a moment only, so that the plugin asks again soon after the success.
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host, { interactiveTimeoutMs: 100, tokenTtlMs: 400, safetyMs: 100 })

    await failsInBrowser(manager, yc)
    await failsInBrowser(manager, yc)
    const signedIn = manager.ensure()
    await until(() => yc.calls.length === 3)
    yc.calls[2].child.succeed(TOKEN)
    await signedIn
    expect(manager.phase()).toBe("valid")
    await Bun.sleep(500)

    // Two more are not the third in a row: had the count gone on, the first of them would have been the third.
    await failsInBrowser(manager, yc)
    expect(manager.failure()?.reason).not.toContain("3 times in a row")
    await failsInBrowser(manager, yc)
    expect(manager.failure()?.reason).not.toContain("3 times in a row")
    await failsInBrowser(manager, yc)
    expect(manager.failure()?.reason).toContain("3 times in a row")
    expect(yc.calls).toHaveLength(6)
    expect(await manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(yc.calls).toHaveLength(6)
  })

  test("attempts that broke before the browser was opened are not counted", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    // Each attempt fails at once; the user is asked for nothing.
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_LIMIT + 2; attempt++) {
      const pending = manager.ensure().catch((e: unknown) => e)
      await until(() => yc.calls.length === attempt + 1)
      yc.calls[attempt].child.closeAfter(1)
      await pending
    }
    expect(manager.failure()).toEqual({ kind: "failed", reason: "yc iam create-token exited with code 1" })

    // The plugin goes on asking by itself, and the next attempt may succeed.
    const next = manager.ensure()
    await until(() => yc.calls.length === SIGN_IN_ATTEMPTS_LIMIT + 3)
    yc.calls.at(-1)!.child.succeed(TOKEN)
    expect((await next).token).toBe(TOKEN)
  })

  test("at the moment an attempt is reported ended, the state already says what became of it", async () => {
    // The interface part asks for the state when it gets an event. The answer
    // must agree with the event: a state of an attempt that is already over
    // would be shown as if the sign-in were still waited for.
    const { host } = fakeHost()
    // The attempts are given a whole second here, so that the waiting state
    // is seen whatever the load is.
    const { manager, yc } = managerWith(host, { interactiveTimeoutMs: 1_000 })
    const at: Record<string, string | undefined> = {}
    const emit = host.emit
    host.emit = async (event) => {
      at[event.type] = manager.phase()
      await emit(event)
    }

    // A browser sign-in that is cancelled.
    const first = manager.ensure().catch((e: unknown) => e)
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    manager.cancel()
    await first
    expect(at["auth.waiting"]).toBe("interactive")
    expect(at["auth.failed"]).toBe("signed-out")

    // A sign-in that ends well.
    const second = manager.ensure()
    await until(() => yc.calls.length === 2)
    yc.calls[1].child.succeed(TOKEN)
    await second
    expect(at["auth.succeeded"]).toBe("valid")

    // A sign-in that is not completed in time.
    manager.force().catch(() => {})
    await until(() => yc.calls.length === 3)
    yc.calls[2].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    await until(() => manager.phase() !== "interactive")
    expect(at["auth.failed"]).toBe(manager.phase())
  })

  test("force() asked while the finished attempt still holds its lock waits for it and starts a new one", async () => {
    // The event of a successful attempt is sent before its lock is released. A
    // forced refresh asked at that moment (the API has just rejected the new
    // token) must not join the finished attempt: it would bring the same token back.
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host, { interactiveTimeoutMs: 1_000 })
    const FIRST = "t0ken-first-0123456789-abcdef"
    const SECOND = "t0ken-second-0123456789-abcdef"
    let asked: Promise<TokenState> | undefined
    const emit = host.emit
    host.emit = async (event) => {
      if (event.type === "auth.succeeded" && asked === undefined) asked = manager.force()
      await emit(event)
    }

    const first = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.succeed(FIRST)
    expect((await first).token).toBe(FIRST)

    // The forced refresh is its own attempt, with its own token.
    await until(() => yc.calls.length === 2)
    yc.calls[1].child.succeed(SECOND)
    expect((await asked!).token).toBe(SECOND)
    expect(manager.peek()).toBe(SECOND)
  })

  test("a failure after the browser was opened is a signed-out state, whatever the exit code says", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    yc.calls[0].child.closeAfter(1)
    const err = (await pending.catch((e: unknown) => e)) as YcExitError
    expect(err.interactive).toBe(true)
    expect(err.message).toContain("/yc-auth")
    expect(manager.phase()).toBe("signed-out")
  })

  test("a failure while a usable token is saved does not stop the plugin", async () => {
    // A working sign-in is not lost to one failed check: the quiet refresh is retried as before.
    const saved = freshToken()
    const { host, store } = fakeHost(new Map([["iam-token", saved]]))
    store.set("iam-token", saved)
    const { manager, yc } = managerWith(host)
    // /yc-auth discards the saved token and fails.
    const forced = manager.force()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.closeAfter(1)
    await forced.catch(() => {})
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
    expect(manager.peek()).toBe(saved.token)
    // The next check needs no `yc`.
    expect((await manager.ensure()).token).toBe(saved.token)
    expect(yc.calls).toHaveLength(1)
  })

  test("with autologin off, while the plugin has stopped, a token signed in from another instance is taken from the storage", async () => {
    const { host, store } = fakeHost()
    const { manager, yc } = managerWith(host, { autologin: false })
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.closeAfter(1)
    await pending.catch(() => {})
    expect(manager.phase()).toBe("failed")

    // Another window of OpenCode signed in: the token is shared through the storage.
    store.set("iam-token", freshToken("t0ken-elsewhere-0123456789"))
    const token = await manager.ensure()
    expect(token.token).toBe("t0ken-elsewhere-0123456789")
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
    expect(yc.calls).toHaveLength(1)
  })

  test("the state of the sign-in follows the token and the attempt", async () => {
    const { host } = fakeHost()
    const { manager, yc } = managerWith(host)
    expect(manager.phase()).toBe("missing")

    // An expired token that was never replaced.
    const expired = managerWith(fakeHost().host, { initial: { token: "t0ken-old-0123456789", expiresAt: Date.now() - 1 } })
    expect(expired.manager.phase()).toBe("expired")

    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    expect(manager.phase()).toBe("refreshing")
    yc.calls[0].child.succeed(TOKEN)
    await pending
    expect(manager.phase()).toBe("valid")
  })
})

describe("the log of the token manager", () => {
  const at = (logs: ReturnType<typeof fakeHost>["logs"], level: string) => logs.filter((line) => level === "" || line.level === level).map((line) => line.message)

  test("a sign-in through the browser: the transitions go to info, the steps to debug, the token only as its beginning", async () => {
    const { host, logs } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 30)
    await pending
    expect(at(logs, "info")).toEqual(["token refresh started", "the browser sign-in is waiting for the user", "token refreshed"])
    expect(at(logs, "debug")).toEqual(["refresh lock acquired", "yc started", "yc returned a token"])
    expect(at(logs, "warn")).toEqual([])
    const refreshed = logs.find((line) => line.message === "token refreshed")!
    expect(refreshed.data).toMatchObject({ interactive: true })
    expect(typeof refreshed.data?.tookMs).toBe("number")
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
    expect(JSON.stringify(logs)).toContain(redact(TOKEN))
  })

  test("a failed attempt is a warning with the state it led to and the error", async () => {
    const { host, logs } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.stderrAfter("EWRONGPROFILE\n").closeAfter(1)
    await pending.catch(() => {})
    expect(logs.at(-1)).toMatchObject({
      level: "warn",
      message: "sign-in attempt failed",
      data: { state: "failed", browserSignIns: 0, error: expect.stringContaining("EWRONGPROFILE") },
    })
    expect(at(logs, "debug")).toContain("yc finished without a token")
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("a cancelled sign-in is named", async () => {
    const { host, logs } = fakeHost()
    const { manager, yc } = managerWith(host)
    const pending = manager.ensure()
    await until(() => yc.calls.length === 1)
    yc.calls[0].child.interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    expect(manager.cancel()).toBe(true)
    await pending.catch(() => {})
    expect(at(logs, "info")).toContain("the browser sign-in was cancelled by the user")
    // The attempt ended without a sign-in: the warning says so with the state it led to.
    expect(logs.at(-1)).toMatchObject({ level: "warn", message: "sign-in attempt failed", data: { state: "signed-out" } })
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })
})
