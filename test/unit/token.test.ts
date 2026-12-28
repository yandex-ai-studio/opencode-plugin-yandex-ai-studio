import { afterAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, rmSync } from "node:fs"
import { unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_SAFETY_MS,
  DEFAULT_TOKEN_TTL_MS,
  redact,
  SignInStoppedError,
  SIGN_IN_ATTEMPTS_LIMIT,
  SIGN_OUT_WATCH_MS,
  TokenManager,
  type TokenManagerHost,
  type TokenManagerOptions,
  type TokenAccount,
  type TokenState,
} from "../../src/token.js"
import { TokenSourceError } from "../../src/token-source.js"
import { fakeSource, tempDir } from "./helpers/fake-source.js"
import { fakeHost, freshToken } from "./helpers/token-host.js"

const dir = tempDir("yandex-ai-studio-token-")
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const TOKEN = "t0ken-0123456789-abcdefghijklmnop"

/**
 * A manager with a fake source and short timeouts, so every scenario runs
 * in milliseconds. The source gets the same limit of the sign-in as the
 * manager, as the OAuth source does in the plugin.
 */
function managerWith(host: TokenManagerHost, options: Partial<TokenManagerOptions> = {}) {
  const interactiveTimeoutMs = options.interactiveTimeoutMs ?? 200
  const source = fakeSource({ interactiveTimeoutMs })
  const manager = new TokenManager(
    {
      lockPath: join(dir, `lock-${Math.random()}.lock`),
      source: source.source,
      interactiveTimeoutMs,
      tokenTtlMs: 3_600_000,
      safetyMs: 60_000,
      ...options,
    },
    host,
  )
  return { manager, source }
}

/** Waits until `predicate` holds, so a call that is still in flight has started its work. */
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("condition was not reached in time")
}

describe("redact", () => {
  test("keeps only the first six characters and the length", () => {
    expect(redact("t0ken-0123456789-abcdefghijklmnop")).toBe("t0ken-…(33)")
  })
})

describe("TokenManager", () => {
  test("default timings", () => {
    expect([DEFAULT_REFRESH_INTERVAL_MS, DEFAULT_SAFETY_MS, DEFAULT_TOKEN_TTL_MS]).toEqual([
      30 * 60_000, 60 * 60_000, 12 * 60 * 60_000,
    ])
  })

  test("a forced refresh that waits for the lock of another window does not take the old token back from the storage", async () => {
    const { host, store } = fakeHost()
    const OLD = "t0ken-old-0123456789"
    const lockPath = join(dir, `lock-${Math.random()}.lock`)
    const { manager, source } = managerWith(host, { lockPath })
    store.set("iam-token", freshToken(OLD))
    expect((await manager.ensure()).token).toBe(OLD)

    // Another window holds the lock of the refresh; this process stands for it.
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    const forced = manager.force()
    await until(() => manager.isWaitingForAnother())

    // That window is done, and nobody signed in: the token is asked for here.
    await unlink(lockPath)
    const NEW = "t0ken-new-0123456789"
    await until(() => source.calls.length === 1)
    source.calls[0].succeed(NEW)
    expect((await forced).token).toBe(NEW)
    expect(manager.peek()).toBe(NEW)
  })

  test("a forced refresh that waits for the lock of another window takes the token that window signed in with", async () => {
    const { host, store } = fakeHost()
    const OLD = "t0ken-old-0123456789"
    const lockPath = join(dir, `lock-${Math.random()}.lock`)
    const { manager, source } = managerWith(host, { lockPath })
    store.set("iam-token", freshToken(OLD))
    await manager.ensure()

    await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    const forced = manager.force()
    await until(() => manager.isWaitingForAnother())

    // The other window signed in while this one waited for its lock.
    const OTHER = "t0ken-signed-in-elsewhere-0123456789"
    store.set("iam-token", freshToken(OTHER))
    expect((await forced).token).toBe(OTHER)
    expect(source.calls).toHaveLength(0)
  })

  describe("a job under the lock of the refresh that is free", () => {
    const lockOf = () => join(dir, `lock-${Math.random()}.lock`)

    test("runs when no attempt holds the lock, and the lock is free again afterwards", async () => {
      const lockPath = lockOf()
      const { manager } = managerWith(fakeHost().host, { lockPath })
      const ran: string[] = []
      expect(await manager.underFreeLock(async () => void ran.push("job"))).toBe(true)
      expect(ran).toEqual(["job"])
      expect(existsSync(lockPath)).toBe(false)
    })

    test("does not run while a process that is alive holds the lock: an attempt may be running there", async () => {
      const lockPath = lockOf()
      const { manager } = managerWith(fakeHost().host, { lockPath })
      // Another process of OpenCode holds the lock with its sign-in; this process stands for it.
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      expect(await manager.underFreeLock(async () => { throw new Error("the job must not run") })).toBe(false)
      expect(existsSync(lockPath)).toBe(true)
    })

    test("the lock of a process that is gone is broken, and the job runs", async () => {
      const lockPath = lockOf()
      const { manager } = managerWith(fakeHost().host, { lockPath })
      // A process of OpenCode that was signing in and is gone now.
      const gone = spawn(process.execPath, ["-e", ""])
      await once(gone, "exit")
      await writeFile(lockPath, JSON.stringify({ pid: gone.pid, startedAt: Date.now() }))
      expect(await manager.underFreeLock(async () => {})).toBe(true)
      expect(existsSync(lockPath)).toBe(false)
    })

    test("the lock is free again when the job fails", async () => {
      const lockPath = lockOf()
      const { manager } = managerWith(fakeHost().host, { lockPath })
      await expect(manager.underFreeLock(async () => { throw new Error("the job failed") })).rejects.toThrow("the job failed")
      expect(existsSync(lockPath)).toBe(false)
    })
  })

  test("a valid stored token is used without asking the source", async () => {
    const { host, store, events } = fakeHost()
    store.set("iam-token", freshToken())
    const { manager, source } = managerWith(host)
    expect((await manager.ensure()).token).toBe("t0ken-fresh-0123456789")
    expect(source.calls).toHaveLength(0)
    expect(manager.isValid()).toBe(true)
    expect(manager.isExpired()).toBe(false)
    // A token that was there from the start is no news: nothing is told to the interface part.
    expect(events).toEqual([])
  })

  test("the initial state is the manager's from the start, before any refresh", async () => {
    // The first refresh may wait for the sign-in; the state of the token is known before it.
    const saved = freshToken("t0ken-saved-0123456789")
    const { manager, source } = managerWith(fakeHost().host, { initial: saved })

    expect(manager.peek()).toBe("t0ken-saved-0123456789")
    expect(manager.status()).toEqual({ refreshing: false, expired: false, expiresAt: saved.expiresAt })
    // The saved token is used as the one loaded from the storage would be.
    expect((await manager.ensure()).token).toBe("t0ken-saved-0123456789")
    expect(source.calls).toHaveLength(0)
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

  test("without a token it asks the source, saves the token and reports success", async () => {
    const { host, store, events } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    expect(source.calls).toHaveLength(1)
    expect(manager.status()).toMatchObject({ refreshing: true, expired: true })
    source.calls[0].succeed(TOKEN)
    const state = await pending
    expect(state.token).toBe(TOKEN)
    expect(state.expiresAt).toBeGreaterThan(Date.now() + 3_500_000)
    expect(store.get("iam-token")).toEqual(state)
    expect(events).toEqual([{ type: "auth.succeeded", expiresAt: state.expiresAt }])
  })

  test("concurrent ensure() calls share one attempt", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    const calls = [manager.ensure(), manager.ensure(), manager.ensure()]
    await until(() => source.calls.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(source.calls).toHaveLength(1)
    source.calls[0].succeed(TOKEN)
    const states = await Promise.all(calls)
    expect(states.map((s) => s.token)).toEqual([TOKEN, TOKEN, TOKEN])
  })

  test("a stored token close to expiry is replaced", async () => {
    const { host, store } = fakeHost()
    store.set("iam-token", { token: "t0ken-old-0123456789", expiresAt: Date.now() + 30_000 })
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
  })

  test("force() replaces a token that is still valid and skips the storage fallback", async () => {
    const { host, store } = fakeHost()
    store.set("iam-token", freshToken())
    const { manager, source } = managerWith(host)
    const pending = manager.force()
    await until(() => source.calls.length === 1)
    expect(store.get("iam-token")?.token).toBe("t0ken-fresh-0123456789")
    source.calls[0].succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
    expect(store.get("iam-token")?.token).toBe(TOKEN)
  })

  test("held(): the requests keep the token a forced refresh replaces while it goes on, and get the new one after it", async () => {
    const { host, store } = fakeHost()
    const OLD = "t0ken-old-0123456789"
    store.set("iam-token", freshToken(OLD))
    const { manager, source } = managerWith(host)
    expect((await manager.ensure()).token).toBe(OLD)
    expect(manager.held()).toBe(OLD)

    // The forced refresh goes on: the memory of the manager is empty on purpose.
    const pending = manager.force()
    await until(() => source.calls.length === 1)
    expect(manager.peek()).toBeUndefined()
    expect(manager.held()).toBe(OLD)

    source.calls[0].succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
    expect(manager.held()).toBe(TOKEN)
  })

  describe("the account of the token", () => {
    const OLD = "t0ken-old-0123456789"
    const ACCOUNT: TokenAccount = { folderId: "b1gfolder00000000", subscription: { id: "sub-1", folder_id: "b1gfolder00000000" } }
    /** A manager whose token is over and that knows what was found for the account of it. */
    const expiredWithAccount = (host: TokenManagerHost, options: Partial<TokenManagerOptions> = {}) =>
      managerWith(host, { initial: { token: OLD, expiresAt: Date.now() - 1, account: ACCOUNT }, ...options })

    test("a token that replaces another one without the browser keeps the account found for it, and so does the next one", async () => {
      const { host, store } = fakeHost()
      const { manager, source } = expiredWithAccount(host, { tokenTtlMs: 20 })
      const first = manager.ensure()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed("t0ken-one-0123456789")
      expect((await first).account).toEqual(ACCOUNT)
      expect(store.get("iam-token")?.account).toEqual(ACCOUNT)

      // The next token is asked for without the browser too: the account goes on.
      await until(() => manager.status().expired)
      const second = manager.ensure()
      await until(() => source.calls.length === 2)
      source.calls[1].succeed("t0ken-two-0123456789")
      expect((await second).token).toBe("t0ken-two-0123456789")
      expect((await second).account).toEqual(ACCOUNT)
    })

    test("switchAccount(): the chosen folder is saved with the token as one record, and the token that replaces this one keeps it", async () => {
      const { host, store, logs } = fakeHost()
      const { manager, source } = expiredWithAccount(host, { tokenTtlMs: 20 })
      const first = manager.ensure()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed("t0ken-one-0123456789")
      await first
      const OTHER: TokenAccount = { folderId: "b1gotherfolder00000", subscription: { id: "sub-2", folder_id: "b1gotherfolder00000" } }

      expect(await manager.switchAccount(OTHER)).toBe(true)
      expect(manager.account()).toEqual(OTHER)
      // The record is written as a whole: the token with its new account.
      expect(store.get("iam-token")).toMatchObject({ token: "t0ken-one-0123456789", account: OTHER })
      expect(logs.filter((line) => line.message === "the folder of the account is switched")).toHaveLength(1)

      // The token that replaces this one keeps the switched folder.
      await until(() => manager.status().expired)
      const second = manager.ensure()
      await until(() => source.calls.length === 2)
      source.calls[1].succeed("t0ken-two-0123456789")
      expect((await second).account).toEqual(OTHER)

      // Without a token there is no account to switch.
      const { manager: empty } = managerWith(fakeHost().host)
      expect(await empty.switchAccount(OTHER)).toBe(false)
    })

    test("switchAccount(): while an attempt holds the lock of the refresh the switch is refused, and the record is left to the attempt", async () => {
      const { shared, first, second } = windows({ interactiveTimeoutMs: 300 })
      shared.store.set("iam-token", { ...freshToken(TOKEN), account: ACCOUNT })
      expect((await second.manager.ensure()).account).toEqual(ACCOUNT)

      // The first window is signing in through the browser and holds the lock; the second is asked to switch.
      const pending = first.manager.force()
      await until(() => first.source.calls.length === 1)
      first.source.calls[0].interactiveLogin(TOKEN, 50)
      expect(await second.manager.switchAccount({ folderId: "b1gotherfolder00000", subscription: {} })).toBe(false)
      expect(shared.store.get("iam-token")).toMatchObject({ token: TOKEN, account: ACCOUNT })
      expect(second.manager.account()).toEqual(ACCOUNT)

      // The sign-in in the browser is not completed in time, the attempt is over, and nothing was written over it: the switch goes through.
      await pending
      expect(await second.manager.switchAccount({ folderId: "b1gotherfolder00000", subscription: {} })).toBe(true)
      expect(shared.store.get("iam-token")?.account?.folderId).toBe("b1gotherfolder00000")
    })
    /** A host that finds the account of a token by `find`, and remembers the tokens it was asked for. */
    const withAccount = (find: (token: string, signal: AbortSignal) => Promise<TokenAccount | undefined>) => {
      const fake = fakeHost()
      const asked: string[] = []
      fake.host.account = async (token, signal) => {
        asked.push(token)
        return find(token, signal)
      }
      return { ...fake, asked }
    }
    /** A request for the account that is never answered until it is cancelled. */
    const neverAnswered = (_token: string, signal: AbortSignal) =>
      new Promise<TokenAccount | undefined>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })

    test("a token made through the browser looks for the account anew: the person may have chosen another one", async () => {
      const { host, asked } = withAccount(async () => ACCOUNT)
      const { manager, source } = expiredWithAccount(host)
      const pending = manager.ensure()
      await until(() => source.calls.length === 1)
      source.calls[0].interactiveLogin(TOKEN, 10)
      expect((await pending).account).toEqual(ACCOUNT)
      expect(asked).toEqual([TOKEN])
      expect(manager.account()).toEqual(ACCOUNT)
    })

    test("the token of /yc-auth looks for the account anew too: the account outside of OpenCode may have changed", async () => {
      const { host, asked } = withAccount(async () => ACCOUNT)
      const { manager, source } = expiredWithAccount(host)
      const pending = manager.force()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed(TOKEN)
      expect((await pending).account).toEqual(ACCOUNT)
      expect(asked).toEqual([TOKEN])
    })

    test("a request for the account that failed and may pass is asked again after a pause; the token is saved only with the account", async () => {
      let calls = 0
      const { host, store, events } = withAccount(async () => {
        if (++calls === 1) throw new TokenSourceError("the subscriptions did not answer", false, "HTTP 500", false, false, true)
        return ACCOUNT
      })
      const { manager, source } = managerWith(host)
      const pending = manager.ensure()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed(TOKEN)
      // The first request failed: nothing is saved yet, and the host is told what is asked again.
      await until(() => events.some((event) => event.type === "account.retry"))
      expect(store.get("iam-token")).toBeUndefined()
      expect(manager.phase()).toBe("refreshing")
      expect(events.filter((event) => event.type === "account.waiting" || event.type === "account.retry")).toEqual([
        { type: "account.waiting" },
        { type: "account.retry", reason: "HTTP 500", attempt: 1, pauseMs: 500 },
      ])
      // The request is asked again, and the sign-in ends with the token and its account.
      const state = await pending
      expect(calls).toBe(2)
      expect(state.account).toEqual(ACCOUNT)
      expect(store.get("iam-token")).toEqual(state)
    })

    test("an answer that is final ends the attempt: the token is not saved, and the mark of the failed attempt tells of the step of the account", async () => {
      const noFolder = () => new TokenSourceError("Yandex AI Studio: the account has no subscription with a folder", false, "the account has no subscription with a folder")
      for (const [way, state] of [
        ["succeed", "failed"],
        ["interactiveLogin", "signed-out"],
      ] as const) {
        const { host, store, marks, events } = withAccount(async () => {
          throw noFolder()
        })
        const { manager, source } = managerWith(host)
        const pending = manager.ensure()
        await until(() => source.calls.length === 1)
        if (way === "succeed") source.calls[0].succeed(TOKEN)
        else source.calls[0].interactiveLogin(TOKEN, 10)
        await expect(pending).rejects.toThrow("no subscription with a folder")
        expect(store.get("iam-token")).toBeUndefined()
        expect(marks.failedAttempt).toMatchObject({ step: "account", browser: way === "interactiveLogin" })
        expect(manager.phase()).toBe(state)
        expect(events.at(-1)).toMatchObject({ type: "auth.failed", cancelled: false })
      }
    })

    test("the user closes the window while the account is waited for: the sign-in is cancelled, and the token is not saved", async () => {
      const { host, store, marks, events } = withAccount(neverAnswered)
      const { manager, source } = managerWith(host)
      const pending = manager.ensure()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed(TOKEN)
      await until(() => events.some((event) => event.type === "account.waiting"))
      expect(manager.cancel()).toBe(true)
      await expect(pending).rejects.toThrow("the sign-in was cancelled")
      expect(store.get("iam-token")).toBeUndefined()
      expect(marks.failedAttempt).toMatchObject({ step: "account", cancelled: true })
      expect(manager.phase()).toBe("signed-out")
      expect(manager.failure()?.kind).toBe("signed-out")
      expect(events.at(-1)).toMatchObject({ type: "auth.failed", cancelled: true })
      // From now the plugin asks for no sign-in by itself.
      await expect(manager.ensure()).rejects.toBeInstanceOf(SignInStoppedError)
      expect(source.calls).toHaveLength(1)
    })

    test("after a cancelled step of the account the token that was to be replaced goes on being used", async () => {
      const { host, store, events } = withAccount(neverAnswered)
      store.set("iam-token", freshToken(OLD))
      const { manager, source } = managerWith(host)
      expect((await manager.ensure()).token).toBe(OLD)
      const forced = manager.force()
      await until(() => source.calls.length === 1)
      source.calls[0].succeed(TOKEN)
      await until(() => events.some((event) => event.type === "account.waiting"))
      manager.cancel()
      await expect(forced).rejects.toThrow("the sign-in was cancelled")
      expect(manager.peek()).toBe(OLD)
      expect(manager.phase()).toBe("valid")
      expect(manager.failure()?.kind).toBe("signed-out")
    })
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

  test("an attempt that fails before the browser was opened is reported as failed, with the reason of the source", async () => {
    const { host, events, logs } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].fail("EWRONGPROFILE")
    const err = (await pending.catch((e: unknown) => e)) as TokenSourceError
    expect(err).toBeInstanceOf(TokenSourceError)
    expect(err.interactive).toBe(false)
    expect(err.message).toContain("/yc-auth")
    expect(manager.phase()).toBe("failed")
    expect(manager.failure()).toEqual({ kind: "failed", reason: "EWRONGPROFILE" })
    expect(events).toEqual([{ type: "auth.failed", reason: expect.stringContaining("EWRONGPROFILE"), timedOut: false, cancelled: false }])
    // No token was obtained, so nothing sensitive can reach the logs.
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("the browser login is announced to the manager, and a slow one is not cut short", async () => {
    const { host, events } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 80)
    expect((await pending).token).toBe(TOKEN)
    expect(source.calls[0].stopped).toBe(false)
    expect(events.map((e) => e.type)).toEqual(["auth.waiting", "auth.succeeded"])
    expect(events[0]).toMatchObject({ type: "auth.waiting", timeoutMs: 200 })
  })

  test("an unfinished browser login times out as interactive", async () => {
    const { host, events } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    const err = (await pending.catch((e: unknown) => e)) as TokenSourceError
    expect(err).toBeInstanceOf(TokenSourceError)
    expect(err.timedOut).toBe(true)
    expect(err.interactive).toBe(true)
    expect(err.message).toContain("/yc-auth")
    expect(events.map((e) => e.type)).toEqual(["auth.waiting", "auth.failed"])
  })

  test("logs never contain the raw token", async () => {
    const { host, logs } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].succeed(TOKEN)
    await pending
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("with autologin off a failed attempt without a token stops the plugin: ensure() starts nothing, force() starts a new attempt", async () => {
    const { host, events } = fakeHost()
    const { manager, source } = managerWith(host, { autologin: false })
    const first = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].fail("EWRONGPROFILE")
    const err = (await first.catch((e: unknown) => e)) as TokenSourceError
    expect(err.message).toContain("EWRONGPROFILE")

    expect(manager.phase()).toBe("failed")
    expect(manager.failure()).toEqual({ kind: "failed", reason: "EWRONGPROFILE" })
    // The event tells what to do.
    expect(events).toEqual([
      { type: "auth.failed", reason: expect.stringContaining("/yc-auth"), timedOut: false, cancelled: false },
    ])
    // The state is settled: a background cause starts no new attempt.
    const second = manager.ensure().catch((e: unknown) => e)
    expect(await second).toBeInstanceOf(SignInStoppedError)
    expect((await second as SignInStoppedError).message).toContain("EWRONGPROFILE")
    expect(await manager.renew("t0ken-rejected-0123456789").catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(source.calls).toHaveLength(1)
    expect(manager.phase()).toBe("failed")

    // The command /yc-auth starts a new attempt.
    const third = manager.force()
    await until(() => source.calls.length === 2)
    source.calls[1].succeed(TOKEN)
    expect((await third).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("by default the plugin asks for a sign-in again after a failed attempt", async () => {
    // The option `autologin` is on: a background cause starts a new attempt,
    // as the plugin did before the states without a sign-in were named.
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    const first = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].fail("the sign-in server did not answer")
    await first.catch(() => {})
    expect(manager.phase()).toBe("failed")
    expect(manager.failure()).toEqual({ kind: "failed", reason: "the sign-in server did not answer" })

    // The periodic check comes: a new attempt, and the state still tells of the failure until it ends.
    const second = manager.ensure()
    await until(() => source.calls.length === 2)
    expect(manager.phase()).toBe("refreshing")
    source.calls[1].succeed(TOKEN)
    expect((await second).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("cancel() stops the sign-in whose browser is open and leaves the state signed-out", async () => {
    const { host, events } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")

    expect(manager.cancel()).toBe(true)
    const err = (await pending.catch((e: unknown) => e)) as TokenSourceError
    expect(err).toBeInstanceOf(TokenSourceError)
    expect(err.cancelled).toBe(true)
    expect(source.calls[0].stopped).toBe(true)
    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The sign-in was cancelled" })
    // The event tells the interface part; it is not a timeout, so no notification about the time is needed.
    expect(events.at(-1)).toEqual({
      type: "auth.failed",
      reason: expect.stringContaining("cancelled"),
      timedOut: false,
      // The user stopped the sign-in: the interface part has nothing to report.
      cancelled: true,
    })
    // Afterwards there is nothing to cancel, and the state does not change.
    expect(manager.cancel()).toBe(false)
    expect(manager.phase()).toBe("signed-out")
  })

  test("cancel() with no browser sign-in to cancel does nothing", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    expect(manager.cancel()).toBe(false)

    // An attempt that opened no browser is not the user's to cancel: it ends by itself.
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    expect(manager.cancel()).toBe(false)
    source.calls[0].succeed(TOKEN)
    expect((await pending).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
  })

  test("an unfinished browser login leaves the state signed-out with the reason", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 100 })
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    // The state while the browser is open.
    await until(() => manager.phase() === "interactive")
    await pending.catch(() => {})

    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The browser sign-in was not completed within 1 s" })
    // The new attempt, in a test of milliseconds.
    const again = manager.force()
    await until(() => source.calls.length === 2)
    source.calls[1].succeed(TOKEN)
    expect((await again).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
  })

  /**
   * One attempt whose browser opens and never gets the sign-in: by a timeout,
   * or by a cancel. It is started by a background cause, or by the user
   * (`force`) when a usable token is already there.
   */
  const failsInBrowser = async (manager: TokenManager, source: ReturnType<typeof fakeSource>, { cancel = false, force = false } = {}) => {
    const call = source.calls.length
    const pending = (force ? manager.force() : manager.ensure()).catch((e: unknown) => e)
    await until(() => source.calls.length === call + 1)
    source.calls[call].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    if (cancel) manager.cancel()
    await pending
  }

  test("three browser sign-ins in a row without a sign-in stop the plugin asking by itself; /yc-auth starts again", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 100 })

    await failsInBrowser(manager, source)
    await failsInBrowser(manager, source)
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The browser sign-in was not completed within 1 s" })
    expect(source.calls).toHaveLength(2)

    // The third one is the last the plugin starts by itself; the reason says what to do.
    await failsInBrowser(manager, source)
    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({
      kind: "signed-out",
      reason:
        "The browser sign-in was not completed within 1 s. The browser sign-in did not end in a sign-in 3 times in a row: " +
        "the plugin will not ask for a sign-in by itself again. Run the /yc-auth command, or start opencode again.",
    })

    // A background cause starts nothing now.
    const refused = (await manager.ensure().catch((e: unknown) => e)) as SignInStoppedError
    expect(refused).toBeInstanceOf(SignInStoppedError)
    expect(source.calls).toHaveLength(3)

    // The user asks: the count starts again.
    const again = manager.force()
    await until(() => source.calls.length === 4)
    source.calls[3].succeed(TOKEN)
    expect((await again).token).toBe(TOKEN)
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
  })

  test("a cancelled sign-in counts like one that was not completed", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)

    await failsInBrowser(manager, source, { cancel: true })
    await failsInBrowser(manager, source, { cancel: true })
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "The sign-in was cancelled" })
    await failsInBrowser(manager, source, { cancel: true })
    expect(manager.failure()?.reason).toContain("3 times in a row")
    expect(await manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
  })

  test("a sign-in that ends well starts the count again", async () => {
    // The token lives for a moment only, so that the plugin asks again soon after the success.
    const { host } = fakeHost()
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 100, tokenTtlMs: 400, safetyMs: 100 })

    await failsInBrowser(manager, source)
    await failsInBrowser(manager, source)
    const signedIn = manager.ensure()
    await until(() => source.calls.length === 3)
    source.calls[2].succeed(TOKEN)
    await signedIn
    expect(manager.phase()).toBe("valid")
    await Bun.sleep(500)

    // Two more are not the third in a row: had the count gone on, the first of them would have been the third.
    await failsInBrowser(manager, source)
    expect(manager.failure()?.reason).not.toContain("3 times in a row")
    await failsInBrowser(manager, source)
    expect(manager.failure()?.reason).not.toContain("3 times in a row")
    await failsInBrowser(manager, source)
    expect(manager.failure()?.reason).toContain("3 times in a row")
    expect(source.calls).toHaveLength(6)
    expect(await manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(source.calls).toHaveLength(6)
  })

  test("the count of the browser sign-ins is shared by the windows: a window that failed nothing itself asks no more once it is full, and /yc-auth there starts again", async () => {
    const lockPath = join(dir, `lock-${Math.random()}.lock`)
    const { shared, first } = windows({ interactiveTimeoutMs: 100, lockPath })
    await failsInBrowser(first.manager, first.source)
    await failsInBrowser(first.manager, first.source)
    expect(shared.marks.failedAttempt).toMatchObject({ browser: true, browserSignIns: 2 })

    // A copy that failed nothing itself (a window of OpenCode that opened later) takes the count of the others for its own.
    const later = managerWith(shared.host, { lockPath, interactiveTimeoutMs: 100 })
    expect(await later.manager.asksByItself()).toBe(true)
    await failsInBrowser(later.manager, later.source)
    expect(shared.marks.failedAttempt).toMatchObject({ browser: true, browserSignIns: 3 })

    // The count is full: a new window asks for no sign-in by itself, although it failed nothing itself.
    const newest = managerWith(shared.host, { lockPath })
    expect(await newest.manager.asksByItself()).toBe(false)
    expect(await newest.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(newest.source.calls).toHaveLength(0)
    expect(newest.manager.phase()).toBe("signed-out")
    expect(newest.manager.failure()?.reason).toContain("3 times in a row")
    expect(newest.manager.failure()?.reason).toContain("/yc-auth")

    // The user asks in that window: the count starts again, in every window.
    const again = newest.manager.force()
    await until(() => newest.source.calls.length === 1)
    newest.source.calls[0].succeed(TOKEN)
    expect((await again).token).toBe(TOKEN)
    expect(shared.marks.failedAttempt).toBeUndefined()
    expect(await first.manager.asksByItself()).toBe(true)
  })

  test("attempts that broke before the browser was opened are not counted", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    // Each attempt fails at once; the user is asked for nothing.
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS_LIMIT + 2; attempt++) {
      const pending = manager.ensure().catch((e: unknown) => e)
      await until(() => source.calls.length === attempt + 1)
      source.calls[attempt].fail("the sign-in server did not answer")
      await pending
    }
    expect(manager.failure()).toEqual({ kind: "failed", reason: "the sign-in server did not answer" })

    // The plugin goes on asking by itself, and the next attempt may succeed.
    const next = manager.ensure()
    await until(() => source.calls.length === SIGN_IN_ATTEMPTS_LIMIT + 3)
    source.calls.at(-1)!.succeed(TOKEN)
    expect((await next).token).toBe(TOKEN)
  })

  test("at the moment an attempt is reported ended, the state already says what became of it", async () => {
    // The interface part asks for the state when it gets an event. The answer
    // must agree with the event: a state of an attempt that is already over
    // would be shown as if the sign-in were still waited for.
    const { host } = fakeHost()
    // The attempts are given a whole second here, so that the waiting state
    // is seen whatever the load is.
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 1_000 })
    const at: Record<string, string | undefined> = {}
    const emit = host.emit
    host.emit = async (event) => {
      at[event.type] = manager.phase()
      await emit(event)
    }

    // A browser sign-in that is cancelled.
    const first = manager.ensure().catch((e: unknown) => e)
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    manager.cancel()
    await first
    expect(at["auth.waiting"]).toBe("interactive")
    expect(at["auth.failed"]).toBe("signed-out")

    // A sign-in that ends well.
    const second = manager.ensure()
    await until(() => source.calls.length === 2)
    source.calls[1].succeed(TOKEN)
    await second
    expect(at["auth.succeeded"]).toBe("valid")

    // A sign-in that is not completed in time.
    manager.force().catch(() => {})
    await until(() => source.calls.length === 3)
    source.calls[2].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    await until(() => manager.phase() !== "interactive")
    expect(at["auth.failed"]).toBe(manager.phase())
  })

  test("force() asked while the finished attempt still holds its lock waits for it and starts a new one", async () => {
    // The event of a successful attempt is sent before its lock is released. A
    // forced refresh asked at that moment (the API has just rejected the new
    // token) must not join the finished attempt: it would bring the same token back.
    const { host } = fakeHost()
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 1_000 })
    const FIRST = "t0ken-first-0123456789-abcdef"
    const SECOND = "t0ken-second-0123456789-abcdef"
    let asked: Promise<TokenState> | undefined
    const emit = host.emit
    host.emit = async (event) => {
      if (event.type === "auth.succeeded" && asked === undefined) asked = manager.force()
      await emit(event)
    }

    const first = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].succeed(FIRST)
    expect((await first).token).toBe(FIRST)

    // The forced refresh is its own attempt, with its own token.
    await until(() => source.calls.length === 2)
    source.calls[1].succeed(SECOND)
    expect((await asked!).token).toBe(SECOND)
    expect(manager.peek()).toBe(SECOND)
  })

  test("a failure after the browser was opened is a signed-out state, whatever the reason of the source says", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    source.calls[0].fail("the browser came back without the code")
    const err = (await pending.catch((e: unknown) => e)) as TokenSourceError
    expect(err.timedOut).toBe(false)
    expect(manager.phase()).toBe("signed-out")
    expect(manager.failure()).toEqual({ kind: "signed-out", reason: "the browser came back without the code" })
  })

  test("a failure while a usable token is saved does not stop the plugin", async () => {
    // A working sign-in is not lost to one failed check: the next refresh is asked for as before.
    const saved = freshToken()
    const { host, store } = fakeHost(new Map([["iam-token", saved]]))
    store.set("iam-token", saved)
    const { manager, source } = managerWith(host)
    // /yc-auth discards the saved token and fails.
    const forced = manager.force()
    await until(() => source.calls.length === 1)
    source.calls[0].fail()
    await forced.catch(() => {})
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
    expect(manager.peek()).toBe(saved.token)
    // The next check needs no new token.
    expect((await manager.ensure()).token).toBe(saved.token)
    expect(source.calls).toHaveLength(1)
  })

  test("with autologin off, while the plugin has stopped, a token signed in from another instance is taken from the storage", async () => {
    const { host, store, events } = fakeHost()
    const { manager, source } = managerWith(host, { autologin: false })
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].fail()
    await pending.catch(() => {})
    expect(manager.phase()).toBe("failed")

    // Another window of OpenCode signed in: the token is shared through the storage.
    store.set("iam-token", freshToken("t0ken-elsewhere-0123456789"))
    const token = await manager.ensure()
    expect(token.token).toBe("t0ken-elsewhere-0123456789")
    expect(manager.phase()).toBe("valid")
    expect(manager.failure()).toBeUndefined()
    expect(source.calls).toHaveLength(1)
    // The interface part is told as after a sign-in of this window: its state
    // line leaves the error, which it would keep without the event.
    expect(events.at(-1)).toMatchObject({ type: "auth.succeeded", expiresAt: token.expiresAt })
  })

  /** Two windows of OpenCode: two managers with one storage, one set of marks and one refresh lock. */
  const windows = (options: Partial<TokenManagerOptions> = {}) => {
    const shared = fakeHost()
    const lockPath = join(dir, `lock-${Math.random()}.lock`)
    return {
      shared,
      first: managerWith(shared.host, { lockPath, ...options }),
      second: managerWith(shared.host, { lockPath, ...options }),
    }
  }

  /**
   * The first window is asked for the sign-in: its browser is open. The
   * second window asks for a token meanwhile, and waits for that attempt.
   */
  const askedElsewhere = async (first: ReturnType<typeof managerWith>, second: ReturnType<typeof managerWith>) => {
    const pending = first.manager.ensure().catch((e: unknown) => e)
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => first.manager.phase() === "interactive")
    const waiting = second.manager.ensure().catch((e: unknown) => e)
    await until(() => second.manager.isWaitingForAnother())
    return { pending, waiting }
  }

  test("a window that waited for the browser sign-in of another window opens no browser of its own when that sign-in is not completed", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 300 })
    const { pending, waiting } = await askedElsewhere(first, second)

    // The sign-in of the first window is not completed in time.
    await pending
    const err = (await waiting) as Error
    expect(err.message).toContain("the sign-in was not completed in another window of OpenCode while this one waited for it")
    expect(second.source.calls).toHaveLength(0)
    expect(second.manager.phase()).toBe("signed-out")
    expect(await second.manager.asksByItself()).toBe(false)
    expect(shared.marks.failedAttempt).toMatchObject({ browser: true })
    // The window that only waited is told the same as the one that asked.
    expect(shared.events.at(-1)).toMatchObject({ type: "auth.failed", timedOut: true })

    // A background cause of the second window starts no attempt: the asking stays with the window that asked.
    expect(await second.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(second.source.calls).toHaveLength(0)
    const again = first.manager.ensure()
    await until(() => first.source.calls.length === 2)

    // That sign-in ends well: the second window takes the token, is told of it, and may ask again.
    first.source.calls[1].succeed(TOKEN)
    await again
    expect(await second.manager.sync()).toBe("adopted")
    expect(second.manager.peek()).toBe(TOKEN)
    expect(second.manager.phase()).toBe("valid")
    expect(await second.manager.asksByItself()).toBe(true)
    expect(shared.events.at(-1)).toMatchObject({ type: "auth.succeeded" })
  })

  test("a window that waits for the sign-in of another window is told the stage of the window of the sign-in as the storage holds it, once per stage", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 2_000 })
    const { pending, waiting } = await askedElsewhere(first, second)
    // Nothing is written yet: nothing is told.
    expect(shared.stages).toEqual([])

    // The leading window writes the stage of its browser; the waiting window reads it in the storage.
    shared.marks.window = { stage: "browser",  timeoutMs: 2_000, at: Date.now() }
    await until(() => shared.stages.length === 1)
    expect(shared.stages[0]).toMatchObject({ stage: "browser", timeoutMs: 2_000 })

    // The same stage written anew is not told a second time.
    shared.marks.window = { ...shared.marks.window!, at: Date.now() + 1 }
    await Bun.sleep(700)
    expect(shared.stages).toHaveLength(1)

    // The stage changes while the sign-in is still waited for: the window was closed without cancelling
    // anything, as when the attempt is over. The waiting window is told.
    shared.marks.window = { stage: "closed",  at: Date.now() }
    await until(() => shared.stages.length === 2)
    expect(shared.stages[1]).toMatchObject({ stage: "closed" })

    // The attempts end.
    first.manager.cancel()
    await Promise.allSettled([pending, waiting])
  })

  test("/yc-auth asked in a window that waits for the sign-in of another window makes it ask in its own right", async () => {
    const { first, second } = windows({ interactiveTimeoutMs: 300 })
    const { pending, waiting } = await askedElsewhere(first, second)

    const forced = second.manager.force()
    await pending

    // The second window does not leave the asking to the first one: it asks itself.
    await until(() => second.source.calls.length === 1)
    const OWN = "t0ken-own-window-0123456789"
    second.source.calls[0].succeed(OWN)
    expect((await forced).token).toBe(OWN)
    expect(((await waiting) as TokenState).token).toBe(OWN)
    expect(second.manager.phase()).toBe("valid")
  })

  test("/yc-auth in a window that gave up asking starts a new attempt there", async () => {
    const { first, second } = windows({ interactiveTimeoutMs: 300 })
    const { pending, waiting } = await askedElsewhere(first, second)
    await pending
    await waiting
    expect(await second.manager.asksByItself()).toBe(false)

    const forced = second.manager.force()
    await until(() => second.source.calls.length === 1)
    second.source.calls[0].succeed(TOKEN)
    expect((await forced).token).toBe(TOKEN)
  })

  test("the sign-out in one window ends the attempt another window was waiting for, and that window asks for no sign-in", async () => {
    const { shared, first, second } = windows()
    const { pending, waiting } = await askedElsewhere(first, second)

    await first.manager.signOut()
    await pending
    await waiting

    expect(second.source.calls).toHaveLength(0)
    expect(second.manager.phase()).toBe("signed-out")
    expect(second.manager.failure()?.reason).toContain("signed out in another window of OpenCode")
    expect(await second.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(second.source.calls).toHaveLength(0)
    expect(shared.store.has("iam-token")).toBe(false)
  })

  test("the sign-out in another window ends the browser sign-in of the window that asked, and that window asks for no more", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 5_000 })
    const pending = first.manager.ensure().catch((e: unknown) => e)
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => first.manager.phase() === "interactive")

    // The user signs out in the second window while the browser of the first one is open.
    await second.manager.signOut()
    await until(() => first.manager.phase() === "signed-out")
    await pending
    // The state and the event name the sign-out of the other window, not the cancellation it caused.
    expect(first.manager.failure()?.reason).toContain("signed out in another window of OpenCode")
    expect(await first.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    // The browser tab is of no use: its sign-in is not kept, even if it were completed now.
    expect(shared.store.has("iam-token")).toBe(false)
    expect(first.source.calls).toHaveLength(1)
    expect(shared.events.filter((event) => event.type === "auth.failed").at(-1)).toMatchObject({
      type: "auth.failed",
      reason: expect.stringContaining("signed out in another window of OpenCode"),
    })
  })

  test("the window of the sign-in closed in another window of OpenCode cancels the browser sign-in of the window that leads it", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 60_000 })
    const pending = first.manager.ensure().catch((e: unknown) => e)
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => first.manager.phase() === "interactive")
    const logCount = shared.logs.length

    // The event of the contract tells the copy at once: the stage is read from the storage by the copy itself.
    second.manager.windowClosedElsewhere()
    expect(first.manager.phase()).toBe("interactive")

    shared.marks.window = { stage: "closed",  cancelled: true, at: Date.now() }
    first.manager.windowClosedElsewhere()
    const err = (await pending.catch((e: unknown) => e)) as TokenSourceError
    expect(err.cancelled).toBe(true)
    expect(first.source.calls[0].stopped).toBe(true)
    expect(first.manager.phase()).toBe("signed-out")
    expect(first.manager.failure()).toEqual({ kind: "signed-out", reason: "The sign-in was cancelled" })
    expect(shared.events.at(-1)).toMatchObject({ type: "auth.failed", reason: expect.stringContaining("cancelled"), cancelled: true })
    // The other windows learn that the user stopped the attempt.
    expect(shared.marks.failedAttempt).toMatchObject({ browser: true, cancelled: true })
    expect(shared.logs.slice(logCount).map((line) => line.message)).toContain(
      "the window of the sign-in was closed in another window of OpenCode: the browser sign-in is cancelled",
    )
  })

  test("the copy that leads the sign-in reads the stage of the window from the storage by itself: a window closed after its browser opened cancels the sign-in, one closed before does not", async () => {
    const { shared, first } = windows({ interactiveTimeoutMs: 60_000 })
    const pending = first.manager.ensure().catch((e: unknown) => e)
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => first.manager.phase() === "interactive")
    // A closed window written before the browser opened belongs to an earlier attempt.
    shared.marks.window = { stage: "closed",  cancelled: true, at: 1 }
    await Bun.sleep(SIGN_OUT_WATCH_MS + 300)
    expect(first.manager.phase()).toBe("interactive")

    // The window is closed in another window now (the event may not have come: the watch of the attempt sees it).
    shared.marks.window = { stage: "closed",  cancelled: true, at: Date.now() }
    await pending
    expect(first.manager.phase()).toBe("signed-out")
    expect(shared.events.at(-1)).toMatchObject({ type: "auth.failed", cancelled: true })
  })

  test("a window that waits for the sign-in of another window whose account is looked for does not give up while that window is open", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 200 })
    const ACCOUNT: TokenAccount = { folderId: "b1gfolder00000000", subscription: {} }
    let answer: (() => void) | undefined
    shared.host.account = async () => {
      await new Promise<void>((resolve) => (answer = resolve))
      return ACCOUNT
    }
    const pending = first.manager.ensure()
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].succeed(TOKEN)
    await until(() => answer !== undefined)
    // The server part writes the stage of the window while the account is looked for.
    shared.marks.window = { stage: "account",  at: Date.now() }
    const waiting = second.manager.ensure()
    await until(() => second.manager.isWaitingForAnother())

    // Longer than the time limit of the sign-in: the limit starts anew while the stage is `account`.
    await Bun.sleep(350)
    expect(second.manager.isWaitingForAnother()).toBe(true)
    expect(second.source.calls).toHaveLength(0)
    expect(shared.stages.map((stage) => stage.stage)).toContain("account")

    // The account is found: that sign-in ends, and this window takes its token with the account.
    answer!()
    expect((await pending).account).toEqual(ACCOUNT)
    expect((await waiting).account).toEqual(ACCOUNT)
    expect(second.manager.account()).toEqual(ACCOUNT)
    expect(second.source.calls).toHaveLength(0)
  })

  test("a window that waited for a sign-in that ended at the step of the account in another window asks for no sign-in by itself", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 200 })
    let fail: ((err: Error) => void) | undefined
    shared.host.account = async () =>
      new Promise<TokenAccount | undefined>((_resolve, reject) => (fail = reject))
    const pending = first.manager.ensure()
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].succeed(TOKEN)
    await until(() => fail !== undefined)
    shared.marks.window = { stage: "account",  at: Date.now() }
    const waiting = second.manager.ensure().catch((e: unknown) => e)
    await until(() => second.manager.isWaitingForAnother())

    // The account of the token has no folder: the attempt there ends, and this one asked the user for nothing.
    fail!(new TokenSourceError("the account has no subscription with a folder", false))
    await expect(pending).rejects.toThrow("no subscription with a folder")
    const err = (await waiting) as Error
    expect(err.message).toContain("another window of OpenCode")
    expect(second.source.calls).toHaveLength(0)
    expect(second.manager.phase()).toBe("signed-out")
    expect(await second.manager.asksByItself()).toBe(false)
  })

  test("a window that asked for nothing takes into account a sign-in that ended at the step of the account in another window, and /yc-auth asks anew there", async () => {
    const { shared, first, second } = windows()
    const ACCOUNT: TokenAccount = { folderId: "b1gfolder00000000", subscription: {} }
    shared.host.account = async () => {
      throw new TokenSourceError("the account has no subscription with a folder", false)
    }
    const failed = first.manager.ensure()
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].succeed(TOKEN)
    await expect(failed).rejects.toThrow("no subscription with a folder")
    expect(shared.marks.failedAttempt).toMatchObject({ step: "account" })

    // The check that every copy makes from time to time.
    await second.manager.sync()
    expect(second.manager.phase()).toBe("signed-out")
    await expect(second.manager.ensure()).rejects.toBeInstanceOf(SignInStoppedError)
    expect(second.source.calls).toHaveLength(0)
    // The copy that failed by itself keeps asking again, like after any other final failure.
    expect(await first.manager.asksByItself()).toBe(true)

    // The command of the user asks anew, in the window where it is run.
    shared.host.account = async () => ACCOUNT
    const forced = second.manager.force()
    await until(() => second.source.calls.length === 1)
    second.source.calls[0].succeed(TOKEN)
    expect((await forced).account).toEqual(ACCOUNT)
  })

  test("a window that waited for a sign-in cancelled in another window opens no browser of its own, and is told that the sign-in was cancelled", async () => {
    const { shared, first, second } = windows({ interactiveTimeoutMs: 60_000 })
    const { pending, waiting } = await askedElsewhere(first, second)

    // The user closes the window of the sign-in in a third window: the copy that leads the sign-in cancels it.
    first.manager.windowClosedElsewhere()
    await pending
    const err = (await waiting) as Error
    expect(err.message).toContain("the sign-in was cancelled in another window of OpenCode")
    expect(second.source.calls).toHaveLength(0)
    expect(second.manager.phase()).toBe("signed-out")
    expect(await second.manager.asksByItself()).toBe(false)
    // The interface part is told that the user stopped it: there is nothing to report.
    expect(shared.events.at(-1)).toMatchObject({ type: "auth.failed", cancelled: true })
    expect(await second.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(second.source.calls).toHaveLength(0)
  })

  test("after an attempt of another window that broke before the browser, the window that waited asks as before", async () => {
    // Only a browser sign-in that was not completed is left to the window that asked.
    const { first, second } = windows()
    const pending = first.manager.ensure().catch((e: unknown) => e)
    await until(() => first.source.calls.length === 1)
    const waiting = second.manager.ensure().catch((e: unknown) => e)
    await until(() => second.manager.isWaitingForAnother())
    first.source.calls[0].fail()
    await pending

    await until(() => second.source.calls.length === 1)
    second.source.calls[0].succeed(TOKEN)
    expect(((await waiting) as TokenState).token).toBe(TOKEN)
    expect(second.manager.phase()).toBe("valid")
  })

  test("sync(): a token another window made is taken without a word in a window that could work; a sign-out of another window is taken into account once", async () => {
    const { shared, first, second } = windows()
    const FIRST = "t0ken-first-window-0123456789"
    shared.store.set("iam-token", freshToken(FIRST))
    expect((await first.manager.ensure()).token).toBe(FIRST)
    expect((await second.manager.ensure()).token).toBe(FIRST)

    // Another token is in the storage: another window signed in again (with another account, perhaps, or renewed it).
    const OTHER = "t0ken-other-window-0123456789"
    shared.store.set("iam-token", freshToken(OTHER))
    expect(await second.manager.sync()).toBe("adopted")
    expect(second.manager.peek()).toBe(OTHER)
    // The window could work before and goes on working: nothing is announced.
    expect(shared.events).toEqual([])
    // Nothing changed since: nothing is said.
    expect(await second.manager.sync()).toBeUndefined()

    // The sign-out in the first window: the token of the second one is no good any more.
    await first.manager.signOut()
    expect(await second.manager.sync()).toBe("signed-out")
    expect(second.manager.peek()).toBeUndefined()
    expect(second.manager.phase()).toBe("signed-out")
    expect(second.manager.failure()?.reason).toContain("signed out in another window of OpenCode")
    expect(await second.manager.ensure().catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(second.source.calls).toHaveLength(0)
    // It is told of the sign-out once; the log says it once too.
    expect(await second.manager.sync()).toBeUndefined()
    expect(shared.logs.filter((line) => line.message === "signed out in another instance of the plugin: the token is forgotten")).toHaveLength(1)

    // A sign-in in the first window ends the sign-out in the second one too.
    const signedIn = first.manager.force()
    await until(() => first.source.calls.length === 1)
    first.source.calls[0].succeed(OTHER)
    await signedIn
    expect(await second.manager.sync()).toBe("adopted")
    expect(second.manager.phase()).toBe("valid")
  })

  test("sync(): the same token with another folder was switched in another window (`/yc-switch-folder` there), and the window follows", async () => {
    const { shared, first, second } = windows()
    const FIRST = "t0ken-first-window-0123456789"
    const ONE: TokenAccount = { folderId: "b1gfolder000000001", subscription: { id: "sub-1", folder_id: "b1gfolder000000001" } }
    const TWO: TokenAccount = { folderId: "b1gfolder000000002", subscription: { id: "sub-2", folder_id: "b1gfolder000000002" } }
    shared.store.set("iam-token", { ...freshToken(FIRST), account: ONE })
    expect((await first.manager.ensure()).account).toEqual(ONE)
    expect((await second.manager.ensure()).account).toEqual(ONE)

    // The folder was switched in the first window: the token is the same, and the account is another one.
    expect(await first.manager.switchAccount(TWO)).toBe(true)
    expect(await second.manager.sync()).toBe("account")
    expect(second.manager.peek()).toBe(FIRST)
    expect(second.manager.account()).toEqual(TWO)
    // Nothing is announced: the window could work before and goes on working.
    expect(shared.events).toEqual([])
    expect(shared.logs.filter((line) => line.message === "the folder of the account was switched in another window of OpenCode")).toHaveLength(1)
    // Nothing changed since: nothing is said.
    expect(await second.manager.sync()).toBeUndefined()
  })

  test("renew(): a token the API rejected is replaced by another one of the storage, or by a new attempt that all callers share", async () => {
    const { shared } = windows()
    const REJECTED = "t0ken-rejected-0123456789"
    shared.store.set("iam-token", freshToken(REJECTED))
    const { manager, source } = managerWith(shared.host)
    expect((await manager.ensure()).token).toBe(REJECTED)

    // Another window signed in meanwhile: its token is used, and nothing is asked.
    const NEWER = "t0ken-newer-0123456789"
    shared.store.set("iam-token", freshToken(NEWER))
    expect((await manager.renew(REJECTED)).token).toBe(NEWER)
    expect(source.calls).toHaveLength(0)
    // The token the manager has is not the one the API rejected: it is used as it is.
    expect((await manager.renew(REJECTED)).token).toBe(NEWER)

    // The API rejects that one too, and the storage holds no other: the rejected one is not taken again.
    const one = manager.renew(NEWER)
    const two = manager.renew(NEWER)
    await until(() => source.calls.length === 1)
    expect(manager.peek()).toBeUndefined()
    const THIRD = "t0ken-third-0123456789"
    source.calls[0].succeed(THIRD)
    expect((await one).token).toBe(THIRD)
    expect((await two).token).toBe(THIRD)
    expect(source.calls).toHaveLength(1)
    expect(shared.logs.find((line) => line.message === "token refresh started")?.data).toMatchObject({ reason: "rejected" })
  })

  test("renew() is a background cause: the browser sign-ins go on being counted, and after the sign-out it starts nothing", async () => {
    const { host, store } = fakeHost()
    const { manager, source } = managerWith(host, { interactiveTimeoutMs: 100 })
    await failsInBrowser(manager, source)
    await failsInBrowser(manager, source)

    // An answer 401 of the API causes the third browser sign-in, which is the last the plugin starts by itself.
    const third = manager.renew("t0ken-rejected-0123456789").catch((e: unknown) => e)
    await until(() => source.calls.length === 3)
    source.calls[2].interactiveLogin(TOKEN, 5_000)
    await third
    expect(manager.failure()?.reason).toContain("3 times in a row")
    expect(await manager.renew("t0ken-rejected-0123456789").catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    expect(source.calls).toHaveLength(3)

    // After the sign-out of the user the answer 401 only tells that there is no token: nothing is started.
    const signedIn = manager.force()
    await until(() => source.calls.length === 4)
    source.calls[3].succeed(TOKEN)
    const token = (await signedIn).token
    await manager.signOut()
    expect(await manager.renew(token).catch((e: unknown) => e)).toBeInstanceOf(SignInStoppedError)
    // A token that another window made meanwhile is taken all the same.
    store.set("iam-token", freshToken("t0ken-elsewhere-0123456789"))
    expect((await manager.renew(token)).token).toBe("t0ken-elsewhere-0123456789")
  })

  test("the state of the sign-in follows the token and the attempt", async () => {
    const { host } = fakeHost()
    const { manager, source } = managerWith(host)
    expect(manager.phase()).toBe("missing")

    // An expired token that was never replaced.
    const expired = managerWith(fakeHost().host, { initial: { token: "t0ken-old-0123456789", expiresAt: Date.now() - 1 } })
    expect(expired.manager.phase()).toBe("expired")

    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    expect(manager.phase()).toBe("refreshing")
    source.calls[0].succeed(TOKEN)
    await pending
    expect(manager.phase()).toBe("valid")
  })
})

describe("the log of the token manager", () => {
  const at = (logs: ReturnType<typeof fakeHost>["logs"], level: string) => logs.filter((line) => level === "" || line.level === level).map((line) => line.message)

  test("a sign-in through the browser: the transitions go to info, the steps to debug, the token only as its beginning", async () => {
    const { host, logs } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 30)
    await pending
    expect(at(logs, "info")).toEqual(["token refresh started", "the browser sign-in is waiting for the user", "token refreshed"])
    expect(at(logs, "warn")).toEqual([])
    const refreshed = logs.find((line) => line.message === "token refreshed")!
    expect(refreshed.data).toMatchObject({ interactive: true })
    expect(typeof refreshed.data?.tookMs).toBe("number")
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("a failed attempt is a warning with the state it led to and the error", async () => {
    const { host, logs } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].fail("EWRONGPROFILE")
    await pending.catch(() => {})
    expect(logs.at(-1)).toMatchObject({
      level: "warn",
      message: "sign-in attempt failed",
      data: { state: "failed", browserSignIns: 0, error: expect.stringContaining("EWRONGPROFILE") },
    })
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })

  test("a cancelled sign-in is named", async () => {
    const { host, logs } = fakeHost()
    const { manager, source } = managerWith(host)
    const pending = manager.ensure()
    await until(() => source.calls.length === 1)
    source.calls[0].interactiveLogin(TOKEN, 5_000)
    await until(() => manager.phase() === "interactive")
    expect(manager.cancel()).toBe(true)
    await pending.catch(() => {})
    expect(at(logs, "info")).toContain("the browser sign-in was cancelled by the user")
    // The attempt ended without a sign-in: the warning says so with the state it led to.
    expect(logs.at(-1)).toMatchObject({ level: "warn", message: "sign-in attempt failed", data: { state: "signed-out" } })
    expect(JSON.stringify(logs)).not.toContain(TOKEN)
  })
})
