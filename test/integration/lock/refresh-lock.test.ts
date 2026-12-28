/**
 * The refresh lock: several plugin instances (one OpenCode per project
 * directory) share one token through the plugin storage and must sign in
 * once. These tests use a real lock file; the source of tokens is a stub
 * (`test/unit/helpers/fake-source.ts`), so they run on every platform.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TokenManager, type TokenManagerOptions, type TokenState } from "../../../src/token.js"
import { fakeSource, tempDir, type FakeAttempt } from "../../unit/helpers/fake-source.js"
import { fakeHost } from "../../unit/helpers/token-host.js"

const dir = tempDir("yandex-ai-studio-lock-")
const lock = join(dir, "refresh.lock")
beforeEach(() => rmSync(lock, { force: true }))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type Store = Map<string, TokenState>

interface Instance {
  readonly manager: TokenManager
  /** The attempts to get a token of this instance, in order. */
  readonly attempts: FakeAttempt[]
  readonly logs: string[]
}

/** One plugin instance: its own source of tokens and cache, the shared storage and lock. */
function instance(store: Store, options: Partial<TokenManagerOptions> = {}): Instance {
  const fake = fakeHost(store)
  const { source, calls } = fakeSource()
  const manager = new TokenManager({ lockPath: lock, interactiveTimeoutMs: 2_000, ...options, source }, fake.host)
  return {
    manager,
    get attempts() {
      return calls
    },
    get logs() {
      return fake.logs.map((log) => log.message)
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(what: string, predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`${what} did not happen`)
}

const lockHolder = () => JSON.parse(readFileSync(lock, "utf8")) as { pid: number; startedAt: number }

describe("refresh lock", () => {
  test("a second instance waits for the running refresh and never asks for a token itself", async () => {
    const store: Store = new Map()
    const first = instance(store)
    const second = instance(store)

    const running = first.manager.ensure()
    await until("the first instance asks for a token", () => first.attempts.length === 1)
    expect(lockHolder().pid).toBe(process.pid)

    const waiting = second.manager.ensure()
    await sleep(100)
    // The lock is held by a live process: the second instance asks for no token of its own.
    expect(second.attempts).toHaveLength(0)
    expect(second.manager.status()).toEqual({ refreshing: true, expired: true })

    first.attempts[0].succeed("t0ken-from-the-first-instance")
    const [fromFirst, fromSecond] = await Promise.all([running, waiting])
    expect(fromFirst.token).toBe("t0ken-from-the-first-instance")
    expect(fromSecond).toEqual(fromFirst)
    expect(second.attempts).toHaveLength(0)
    // It either sees the published token while polling or takes the lock after
    // the first instance released it and finds the token in the storage.
    expect(second.logs.some((line) => line.startsWith("token picked up"))).toBe(true)
    expect(existsSync(lock)).toBe(false)
    expect(store.get("iam-token")).toEqual(fromFirst)
  })

  test("the lock is released when the refresh fails", async () => {
    const store: Store = new Map()
    const first = instance(store)
    const second = instance(store)

    const failing = first.manager.ensure().catch((err: unknown) => err)
    await until("the first instance asks for a token", () => first.attempts.length === 1)
    first.attempts[0].fail("the sign-in server did not answer")
    expect(((await failing) as Error).name).toBe("TokenSourceError")
    expect(existsSync(lock)).toBe(false)

    // The next instance is not blocked by the failure.
    const next = second.manager.ensure()
    await until("the second instance asks for a token", () => second.attempts.length === 1)
    second.attempts[0].succeed("t0ken-after-the-failure")
    expect((await next).token).toBe("t0ken-after-the-failure")
  })

  test("a lock left behind by a dead process is broken", async () => {
    const dead = spawnSync(process.execPath, ["--version"]).pid
    writeFileSync(lock, JSON.stringify({ pid: dead, startedAt: Date.now() }))
    const only = instance(new Map())
    const pending = only.manager.ensure()
    await until("a token is asked for", () => only.attempts.length === 1)
    only.attempts[0].succeed("t0ken-after-a-dead-lock")
    expect((await pending).token).toBe("t0ken-after-a-dead-lock")
  })

  test("an unreadable lock older than a few seconds is broken", async () => {
    writeFileSync(lock, "not json")
    const tenSecondsAgo = new Date(Date.now() - 10_000)
    utimesSync(lock, tenSecondsAgo, tenSecondsAgo)
    const only = instance(new Map())
    const pending = only.manager.ensure()
    await until("a token is asked for", () => only.attempts.length === 1)
    only.attempts[0].succeed("t0ken-after-an-old-lock")
    expect((await pending).token).toBe("t0ken-after-an-old-lock")
  })

  test("a fresh lock that is never completed is waited for", async () => {
    // The holder writes its pid right after creating the file; a file that stays
    // empty for a few seconds is broken as stale, but not before.
    writeFileSync(lock, "")
    const only = instance(new Map())
    const pending = only.manager.ensure()
    await sleep(150)
    expect(only.attempts).toHaveLength(0)
    expect(existsSync(lock)).toBe(true)
    rmSync(lock)
    await until("a token is asked for", () => only.attempts.length === 1)
    only.attempts[0].succeed("t0ken-after-a-vanished-lock")
    expect((await pending).token).toBe("t0ken-after-a-vanished-lock")
  })

  test("waiting for a lock gives up after the time limit of the sign-in: the window is signed out and asks for no sign-in by itself", async () => {
    // The lock belongs to a live process (this one) that never finishes.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    // The wait lasts the time limit of the sign-in and a tenth of it more.
    const only = instance(new Map(), { interactiveTimeoutMs: 1_000 })
    const err = (await only.manager.ensure().catch((e: unknown) => e)) as Error
    // Not a failure of the sign-in: nobody was asked, and the time of waiting is over.
    expect(err.name).toBe("TokenSourceError")
    expect(err.message).toContain("the sign-in was not completed in another window of OpenCode")
    expect(only.attempts).toHaveLength(0)
    expect(only.manager.status().refreshing).toBe(false)
    expect(existsSync(lock)).toBe(true)
    // Nobody was asked for a sign-in in this window: it is signed out, and
    // the asking stays with the window that holds the lock.
    expect(only.manager.phase()).toBe("signed-out")
    expect(await only.manager.asksByItself()).toBe(false)
    expect(only.manager.isWaitingForAnother()).toBe(false)
  })

  test("a finished refresh leaves a lock that now belongs to someone else alone", async () => {
    const only = instance(new Map())
    const pending = only.manager.ensure()
    await until("the lock is taken", () => only.attempts.length === 1)
    expect(lockHolder().pid).toBe(process.pid)
    // Another instance decided this lock is stale and replaced it with its own.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: lockHolder().startedAt + 1 }))
    only.attempts[0].succeed("t0ken-keeps-the-lock")
    await pending
    expect(existsSync(lock)).toBe(true)
  })
})
