// The source of tokens of the OAuth sign-in (`src/token-oauth.ts`) against the fake sign-in server
// (`test/helpers/fake-oauth.ts`), with a real listener on a port the system chooses.
import { afterAll, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Logger } from "../../src/log.js"
import { createOAuthClient, loadOrCreateDpopKey } from "../../src/oauth.js"
import { createOAuthTokenSource, isFinalRefusal, openInBrowser, type OAuthSaved } from "../../src/token-oauth.js"
import { TokenSourceError } from "../../src/token-source.js"
import { TokenManager } from "../../src/token.js"
import { fakeHost } from "./helpers/token-host.js"
import { startFakeOAuth, type FakeOAuth, type FakeOAuthOptions } from "../helpers/fake-oauth.js"
import { FAKE_BROWSER } from "../integration/opencode-run/helpers.js"

/** What the person does in the browser that was opened with the address of the sign-in. */
type Browser = (address: string) => Promise<void>

/** The browser is open, and nobody signs in. */
const never: Browser = () => new Promise<void>(() => {})

interface Harness {
  readonly fake: FakeOAuth
  /** The addresses the plugin opened in the browser, and what the browser does with the next one. */
  readonly browser: {
    opens: string[]
    set(how: Browser): void
    /** The browser cannot be opened: the program of the browser fails with this reason, and the person is given nothing. */
    refuse(reason: string): void
  }
  /** What the source saved, in order. */
  readonly saved: OAuthSaved[]
  readonly logs: { level: string; message: string; fields: Record<string, unknown> }[]
  readonly source: ReturnType<typeof createOAuthTokenSource>
  /** The file of the key of the sign-in: the same for the instances that share a store. */
  readonly keyFile: string
}

const dir = mkdtempSync(join(tmpdir(), "opencode-yandex-ai-studio-token-oauth-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let made = 0

/** A fake server, a source over it and the browser the tests rule. */
/** A harness over the fake server and the store of another one: a new instance of the plugin after a reload. */
async function harness(
  options: Pick<FakeOAuthOptions, "login" | "account" | "answers"> & { port?: number; timeoutMs?: number; shared?: Harness } = {},
): Promise<Harness> {
  made++
  const fake =
    options.shared?.fake ??
    startFakeOAuth({
      redirectUris: ["http://localhost:*/auth/callback"],
      login: options.login,
      account: options.account,
      answers: options.answers,
    })
  // By default the browser signs in at once, the way a person would.
  const browser = {
    opens: [] as string[],
    how: personOf(fake) as Browser,
    refusal: undefined as Error | undefined,
    set(how: Browser) {
      this.how = how
      this.refusal = undefined
    },
    refuse(reason: string) {
      this.refusal = new Error(reason)
    },
  }
  const saved: OAuthSaved[] = options.shared?.saved ?? []
  const logs: Harness["logs"] = []
  const log = (level: string) => (message: string, fields?: Record<string, unknown>) => void logs.push({ level, message, fields: fields ?? {} })
  // The key of the sign-in is the same for every instance of the plugin: one file.
  const keyFile = options.shared?.keyFile ?? join(dir, `key-${made}.json`)
  await loadOrCreateDpopKey(keyFile)
  const source = createOAuthTokenSource({
    endpoints: { issuer: fake.issuer, iamBaseURL: fake.iamBaseURL, callbackPort: options.port ?? 0 },
    keyFile,
    interactiveTimeoutMs: options.timeoutMs ?? 5_000,
    // The storage of the plugin, as a list of what was saved.
    store: {
      load: async () => saved.at(-1),
      save: async (next) => {
        saved.push(next)
      },
    },
    openBrowser: async (address) => {
      if (browser.refusal !== undefined) throw browser.refusal
      browser.opens.push(address)
      // The program of the browser ends well at once, as the opener of the desktop does: what the person does in the browser is not waited for.
      void browser.how(address).catch(() => {})
    },
    log: { debug: log("debug"), info: log("info"), warn: log("warn") } as unknown as Pick<Logger, "debug" | "info" | "warn">,
  })
  return { fake, browser, saved, logs, source, keyFile }
}

/** The browser signs in the way a person does: opens the address and follows the redirect to the plugin. */
function personOf(fake: FakeOAuth, account?: string): Browser {
  return async (address) => {
    const back = await fake.signIn(address, account)
    await fetch(back)
  }
}

const caught = async (promise: Promise<unknown>): Promise<TokenSourceError> => {
  const err = await promise.catch((error: unknown) => error)
  expect(err).toBeInstanceOf(TokenSourceError)
  return err as TokenSourceError
}

/** One attempt without the manager: the handlers the manager would give. */
function attempt(source: Harness["source"]) {
  const opened: Array<() => void> = []
  const promise = source.acquire({ browserOpen: (stop) => void opened.push(stop) })
  return { promise, opened }
}

describe("the source of tokens of the OAuth sign-in", () => {
  test("the first sign-in opens the browser, waits for it and keeps the refresh token", async () => {
    const h = await harness()
    try {
      expect(await h.source.details!()).toEqual({ refresh: "none", key: "present" })
      const { promise, opened } = attempt(h.source)
      const token = await promise
      expect(h.fake.accepts(token)).toBe(true)
      // The manager was told before the browser opened, and got the way to stop the sign-in.
      expect(opened).toHaveLength(1)
      expect(h.browser.opens).toHaveLength(1)
      expect(h.browser.opens[0].startsWith(`${h.fake.issuer}/oauth/authorize?`)).toBe(true)
      // The listener asked the system for a port: the address of return is made from the real one.
      expect(h.fake.requests[0].query.redirect_uri).toMatch(/^http:\/\/localhost:\d+\/auth\/callback$/)
      // The refresh token is kept for the next attempt, and the window of `/yc-debug` says so.
      expect(h.saved.at(-1)).toMatchObject({ refreshToken: expect.any(String), refreshedAt: expect.any(Number) })
      const details = await h.source.details!()
      expect(details.refresh).toBe("present")
      expect(details.refreshedAt).toBe(h.saved.at(-1)!.refreshedAt)
    } finally {
      h.fake.close()
    }
  })

  test("a refresh token saved by an earlier instance is known before the first attempt, and it works", async () => {
    const first = await harness()
    try {
      await attempt(first.source).promise
      // A new instance of the plugin (after a reload) finds what the previous one saved.
      const next = await harness({ shared: first })
      // What is saved is read when the source is made.
      await Bun.sleep(20)
      expect(await next.source.details!()).toMatchObject({ refresh: "present" })
      expect(typeof (await next.source.details!()).refreshedAt).toBe("number")
      const token = await attempt(next.source).promise
      expect(next.browser.opens).toEqual([])
      expect(first.fake.accepts(token)).toBe(true)
    } finally {
      first.fake.close()
    }
  })

  test("what the source tells about the refresh token is what the storage holds, whoever saved it: the source keeps no memory of it", async () => {
    const first = await harness()
    try {
      await attempt(first.source).promise
      // Another copy of the plugin, the same storage: it sees the refresh token at once, without an attempt of its own.
      const next = await harness({ shared: first })
      expect(await next.source.details!()).toMatchObject({ refresh: "present" })

      // The other copy signs out, then signs in again.
      await first.source.signOut!(undefined)
      expect(await next.source.details!()).toMatchObject({ refresh: "none" })
      await attempt(first.source).promise
      expect(await next.source.details!()).toMatchObject({ refresh: "present" })
    } finally {
      first.fake.close()
    }
  })

  test("the key of the sign-in is the one of the file, whoever deleted it: the source keeps no state of the file", async () => {
    const first = await harness()
    try {
      const keyBefore = readFileSync(first.keyFile, "utf8")
      // Another copy of the plugin over the same file; it signed in itself, as a window that stays open does.
      const next = await harness({ shared: first })
      await attempt(next.source).promise
      expect(await next.source.details!()).toMatchObject({ key: "present" })

      // The other copy signs out: the file of the key is deleted.
      await first.source.signOut!(undefined)
      expect(existsSync(next.keyFile)).toBe(false)
      expect(await next.source.details!()).toMatchObject({ key: "not created yet" })

      // This copy signs in: the key comes from the file, so a new one is made there.
      await attempt(next.source).promise
      expect(await next.source.details!()).toMatchObject({ key: "present" })
      expect(readFileSync(next.keyFile, "utf8")).not.toBe(keyBefore)

      // A file that is no key is said to be unreadable, before any attempt.
      writeFileSync(next.keyFile, "not a key")
      expect(await next.source.details!()).toMatchObject({ key: "unreadable" })
    } finally {
      first.fake.close()
    }
  })

  test("with a saved refresh token the next token comes silently: no browser", async () => {
    const h = await harness()
    try {
      await attempt(h.source).promise
      h.browser.opens.length = 0
      const second = await attempt(h.source).promise
      expect(h.fake.accepts(second)).toBe(true)
      expect(h.browser.opens).toEqual([])
      expect(h.fake.requests.at(-1)!.body).toMatchObject({ grant_type: "refresh_token", refresh_token: h.saved[0].refreshToken })
      // Seen live: a working refresh gives the same refresh token back.
      expect(h.saved.at(-1)!.refreshToken).toBe(h.saved[0].refreshToken)
      expect(await h.source.details!()).toMatchObject({ refresh: "present" })
    } finally {
      h.fake.close()
    }
  })

  test("a temporary refusal of the refresh keeps the refresh token and asks the user for nothing", async () => {
    // The server is in trouble for a while.
    let troubled = true
    const h = await harness({
      answers: { "/oauth/token": (request) => (troubled && request.body?.grant_type === "refresh_token" ? new Response("busy", { status: 503 }) : undefined) },
    })
    try {
      await attempt(h.source).promise
      const refreshToken = h.saved[0].refreshToken
      h.browser.opens.length = 0
      const err = await caught(attempt(h.source).promise)
      expect(err).toBeInstanceOf(TokenSourceError)
      // Not the user's attempt: the browser was not opened.
      expect(err.interactive).toBe(false)
      expect(err.message).toMatch(/tries again later/)
      expect(h.browser.opens).toEqual([])
      expect(h.saved.at(-1)!.refreshToken).toBe(refreshToken)
      expect(await h.source.details!()).toMatchObject({ refresh: "present" })
      expect(h.logs.filter((line) => line.message === "oauth refresh rejected").map((line) => line.fields)).toEqual([
        { final: false, error: expect.stringContaining("503") },
      ])
      // When the server is well again, the same refresh token works.
      troubled = false
      expect(h.fake.accepts(await attempt(h.source).promise)).toBe(true)
      expect(h.browser.opens).toEqual([])
    } finally {
      h.fake.close()
    }
  })

  test("a final refusal of the refresh drops it, and the browser is opened for a new sign-in", async () => {
    const h = await harness()
    try {
      h.browser.set(personOf(h.fake))
      const first = await attempt(h.source).promise
      const old = h.saved[0].refreshToken!
      // The refresh token was revoked elsewhere, for example in the portal of the account.
      const revoked = await fetch(`${h.fake.iamBaseURL}/refreshTokens:revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${first}`, "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: old }),
      })
      expect(revoked.ok).toBe(true)
      h.browser.opens.length = 0
      h.browser.set(personOf(h.fake))
      const token = await attempt(h.source).promise
      // The sign-in was made again, and a new refresh token is kept.
      expect(h.browser.opens).toHaveLength(1)
      expect(h.fake.accepts(token)).toBe(true)
      expect(h.saved.at(-1)!.refreshToken).not.toBe(old)
      expect(h.logs.find((line) => line.message === "oauth refresh rejected")?.fields).toEqual({ final: true, status: 400, code: "invalid_token" })
      expect(await h.source.details!()).toMatchObject({ refresh: "present" })
    } finally {
      h.fake.close()
    }
  })

  test("the cancel of the user closes the listener: the attempt ends as cancelled, and a port is free for the next one", async () => {
    const h = await harness()
    try {
      h.browser.set(never)
      const { promise, opened } = attempt(h.source)
      await Bun.sleep(30)
      expect(opened).toHaveLength(1)
      opened[0]()
      const err = await caught(promise)
      expect(err).toBeInstanceOf(TokenSourceError)
      expect(err.interactive).toBe(true)
      expect(err.message).toMatch(/sign-in was cancelled/)
      // The listener is closed: the next attempt listens again and signs in.
      h.browser.set(personOf(h.fake))
      expect(h.fake.accepts(await attempt(h.source).promise)).toBe(true)
    } finally {
      h.fake.close()
    }
  })

  test("a sign-in that is not completed in time ends with a timeout, and the listener is closed", async () => {
    const h = await harness({ timeoutMs: 60 })
    try {
      h.browser.set(never)
      const err = await caught(attempt(h.source).promise)
      expect(err.interactive).toBe(true)
      expect(err.timedOut).toBe(true)
      expect(err.message).toMatch(/not completed within 1 s/)
      h.browser.set(personOf(h.fake))
      expect(h.fake.accepts(await attempt(h.source).promise)).toBe(true)
    } finally {
      h.fake.close()
    }
  })

  test("a sign-in the server refused (access_denied) is a cancelled sign-in", async () => {
    const h = await harness({ login: "page" })
    try {
      h.browser.set(async (address) => void (await fetch(await h.fake.deny(address))))
      const err = await caught(attempt(h.source).promise)
      expect(err.interactive).toBe(true)
      expect(err.detail).toBe("The sign-in was cancelled")
    } finally {
      h.fake.close()
    }
  })

  test("an account without a refresh token: the next token needs the browser again", async () => {
    const h = await harness({ account: "without-refresh@example.com" })
    try {
      h.browser.set(personOf(h.fake, "without-refresh@example.com"))
      const first = await attempt(h.source).promise
      expect(h.saved.at(-1)).toEqual({})
      expect(await h.source.details!()).toEqual({ refresh: "none", key: "present" })
      expect(h.logs.some((line) => line.message === "oauth server gives no refresh token")).toBe(true)
      h.browser.opens.length = 0
      const second = await attempt(h.source).promise
      expect(h.browser.opens).toHaveLength(1)
      expect(h.fake.accountOf(second)).toBe("without-refresh@example.com")
    } finally {
      h.fake.close()
    }
  })

  test("a port taken by another program is an error that asks the user for nothing", async () => {
    const other = createServer()
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve))
    const port = (other.address() as { port: number }).port
    try {
      const h = await harness({ port })
      const err = await caught(attempt(h.source).promise)
      expect(err).toBeInstanceOf(TokenSourceError)
      expect(err.interactive).toBe(false)
      expect(err.message).toMatch(/taken by another program/)
      expect(h.browser.opens).toEqual([])
      expect(h.logs.some((line) => line.message === "oauth port is busy")).toBe(true)
      h.fake.close()
    } finally {
      other.close()
    }
  })

  test("a browser that could not be opened ends the attempt at once, and no address of the sign-in is written", async () => {
    const h = await harness()
    try {
      h.browser.refuse("no browser here")
      const err = await caught(attempt(h.source).promise)
      // The attempt ends at once; the user was asked for nothing.
      expect(err.interactive).toBe(false)
      expect(err.message).toMatch(/the browser could not be opened \(no browser here\)/)
      expect(err.message).toMatch(/BROWSER/)
      expect(h.logs.find((line) => line.message === "oauth browser could not be opened")?.fields).toEqual({ error: "no browser here" })
      // The listener is closed: the next attempt listens again.
      h.browser.set(personOf(h.fake))
      expect(h.fake.accepts(await attempt(h.source).promise)).toBe(true)
    } finally {
      h.fake.close()
    }
  })

  test("the answer with another state is refused, and the listener keeps waiting for the right one", async () => {
    const h = await harness()
    try {
      h.browser.set(never)
      const { promise } = attempt(h.source)
      await Bun.sleep(30)
      const redirect = new URL(h.browser.opens[0]).searchParams.get("redirect_uri")!
      const wrong = await fetch(`${redirect}?code=anything&state=not-the-state-of-this-sign-in`)
      expect(wrong.status).toBe(400)
      expect(h.logs.find((line) => line.message === "oauth sign-in callback rejected")?.fields).toEqual({ reason: "OAuthCallbackError" })
      // The right answer still ends the sign-in.
      await personOf(h.fake)(h.browser.opens[0])
      expect(h.fake.accepts(await promise)).toBe(true)
    } finally {
      h.fake.close()
    }
  })

  test("nothing of the sign-in that is a secret reaches the log", async () => {
    const h = await harness()
    try {
      h.browser.set(personOf(h.fake))
      const token = await attempt(h.source).promise
      const authorize = new URL(h.browser.opens[0])
      const secrets = [
        token,
        h.saved[0].refreshToken!,
        authorize.searchParams.get("state")!,
        authorize.searchParams.get("code_challenge")!,
        h.fake.requests.find((request) => request.path === "/oauth/token")!.body!.code as string,
      ]
      const text = JSON.stringify(h.logs)
      for (const secret of secrets) expect(text.includes(secret)).toBe(false)
      // The address of the sign-in is not written either: it holds the state and the challenge.
      expect(text.includes("/oauth/authorize?")).toBe(false)
    } finally {
      h.fake.close()
    }
  })

  test("what counts as a final refusal", () => {
    expect(isFinalRefusal(new Error("no status"))).toBe(false)
    expect(isFinalRefusal({ status: 400, code: "invalid_token" })).toBe(false)
    expect(isFinalRefusal(Object.assign(new Error("x"), { status: 400 }))).toBe(false)
  })
})

describe("the source in the hands of the manager of the token", () => {
  test("the manager tells the interface part that the browser waits; a cancel ends it", async () => {
    const h = await harness()
    const host = fakeHost()
    const manager = new TokenManager({ source: h.source, lockPath: join(dir, "lock-cancel") }, host.host)
    try {
      h.browser.set(never)
      const pending = manager.ensure()
      await Bun.sleep(30)
      expect(manager.phase()).toBe("interactive")
      expect(host.events).toEqual([{ type: "auth.waiting", timeoutMs: 300_000 }])
      expect(await manager.details()).toEqual({ refresh: "none", key: "present" })
      // The user cancels: the state becomes signed-out.
      expect(manager.cancel()).toBe(true)
      expect(((await pending.catch((err: unknown) => err)) as Error).message).toMatch(/sign-in was cancelled/)
      expect(manager.phase()).toBe("signed-out")
      expect(host.events.at(-1)).toMatchObject({ type: "auth.failed", cancelled: true })
      // The lines of the manager about the token name no way of signing in: there is one.
      expect(JSON.stringify(host.logs)).not.toContain("oauth")
    } finally {
      h.fake.close()
    }
  })

  test("a token that came through the manager is accepted by the services, with its events", async () => {
    const h = await harness()
    const host = fakeHost()
    const manager = new TokenManager({ source: h.source, lockPath: join(dir, "lock-valid") }, host.host)
    try {
      h.browser.set(personOf(h.fake))
      const state = await manager.ensure()
      expect(h.fake.accepts(state.token)).toBe(true)
      expect(host.events).toEqual([
        { type: "auth.waiting", timeoutMs: 300_000 },
        { type: "auth.succeeded", expiresAt: state.expiresAt },
      ])
      expect(host.logs.find((line) => line.message === "token refreshed")!.data).toMatchObject({ interactive: true })
      expect(await manager.details()).toMatchObject({ refresh: "present" })
    } finally {
      h.fake.close()
    }
  })
})

describe("opening the browser", () => {
  test.skipIf(process.platform === "win32")("the program named in BROWSER gets the address; one that ends with an error at once did not open a browser", async () => {
    // A program that stands for the opener of the desktop finding no browser.
    const failing = join(dir, "no-browser")
    writeFileSync(failing, "#!/usr/bin/env node\nprocess.exit(3)\n")
    chmodSync(failing, 0o755)
    await expect(openInBrowser("http://127.0.0.1:1/x", { BROWSER: failing })).rejects.toThrow("exited with code 3")
    // The address is the only argument of the program.
    const log = join(dir, "browser.log")
    // The fake browser is told what to do through the environment it inherits.
    process.env.FAKE_BROWSER = "never"
    process.env.FAKE_BROWSER_LOG = log
    await openInBrowser("http://127.0.0.1:1/x", { BROWSER: FAKE_BROWSER })
    delete process.env.FAKE_BROWSER
    delete process.env.FAKE_BROWSER_LOG
    expect(JSON.parse(readFileSync(log, "utf8").trim())).toEqual({ address: "http://127.0.0.1:1/x" })
  })
})

describe("the sign-out of the OAuth sign-in", () => {
  /** Signs in through the fake browser and gives the source and the token it issued. */
  async function signedIn(options: Parameters<typeof harness>[0] = {}) {
    const h = await harness(options)
    const token = await attempt(h.source).promise
    return { h, token }
  }

  test("revokes the refresh token and the access token, forgets what it kept and deletes the key", async () => {
    const { h, token } = await signedIn()
    try {
      const refreshToken = h.saved.at(-1)!.refreshToken!
      h.logs.length = 0
      const result = await h.source.signOut!(token)

      expect(result).toEqual({ refresh: "revoked", access: "revoked", problems: [] })
      // The server took both: the access token is no longer accepted, and the refresh token is refused for good.
      expect(h.fake.accepts(token)).toBe(false)
      const other = join(dir, `key-of-the-check-${made}.json`)
      const { key } = await loadOrCreateDpopKey(other)
      const client = createOAuthClient({ endpoints: { issuer: h.fake.issuer, iamBaseURL: h.fake.iamBaseURL, callbackPort: 0 }, key })
      const refused = await client.refresh(refreshToken).catch((err: unknown) => err)
      expect(isFinalRefusal(refused)).toBe(true)
      // Nothing is kept, and the window of `/yc-debug` says so.
      expect(await h.source.details!()).toMatchObject({ refresh: "none", key: "not created yet" })
      expect(existsSync(h.keyFile)).toBe(false)
      expect(h.logs.filter((line) => line.level !== "debug").map((line) => [line.level, line.message])).toEqual([
        ["info", "oauth token revoked"],
        ["info", "oauth sign-in key deleted"],
      ])
    } finally {
      h.fake.close()
    }
  })

  test("the access token it is given may have ended: with a refresh token a fresh one is asked for, and both are revoked", async () => {
    const { h } = await signedIn()
    try {
      // No access token from the manager at all.
      const result = await h.source.signOut!(undefined)

      expect(result).toEqual({ refresh: "revoked", access: "revoked", problems: [] })
      // The refresh was asked for, then the revocation of the refresh token and of the access token the manager knew.
      const paths = h.fake.requests.map((request) => request.path)
      expect(paths.slice(-3)).toEqual(["/oauth/token", "/iam/v1/refreshTokens:revoke", "/iam/v1/tokens:revoke"])
    } finally {
      h.fake.close()
    }
  })

  test("when the server cannot be reached nothing is revoked, and what was kept is forgotten anyway", async () => {
    const { h, token } = await signedIn()
    try {
      const secrets = [token, h.saved.at(-1)!.refreshToken!]
      h.fake.close()
      const result = await h.source.signOut!(token)

      expect(result.refresh).toBe("not revoked")
      expect(result.access).toBe("not revoked")
      expect(result.problems.length).toBeGreaterThan(0)
      // No secret in the problems or in the log.
      for (const secret of secrets) {
        expect(JSON.stringify(result).includes(secret)).toBe(false)
        expect(JSON.stringify(h.logs).includes(secret)).toBe(false)
      }
      expect(await h.source.details!()).toMatchObject({ refresh: "none", key: "not created yet" })
      expect(existsSync(h.keyFile)).toBe(false)
    } finally {
      h.fake.close()
    }
  })

  test("after the sign-out the next sign-in makes a new key and works", async () => {
    const { h, token } = await signedIn()
    try {
      const before = readFileSync(h.keyFile, "utf8")
      await h.source.signOut!(token)
      h.browser.set(personOf(h.fake))
      const next = await attempt(h.source).promise

      expect(h.fake.accepts(next)).toBe(true)
      expect(await h.source.details!()).toMatchObject({ refresh: "present", key: "present" })
      expect(existsSync(h.keyFile)).toBe(true)
      expect(readFileSync(h.keyFile, "utf8")).not.toBe(before)
    } finally {
      h.fake.close()
    }
  })

  test("through the manager: the plugin asks for no sign-in by itself until /yc-auth", async () => {
    const { h, token } = await signedIn()
    try {
      const host = fakeHost()
      const manager = new TokenManager({ source: h.source, initial: { token, expiresAt: Date.now() + 3_600_000 } }, host.host)
      await host.host.save({ token, expiresAt: Date.now() + 3_600_000 })
      await manager.signOut()

      expect(manager.phase()).toBe("signed-out")
      expect(host.store.has("iam-token")).toBe(false)
      // Neither the periodic check nor the answer 401 starts an attempt, even with autologin on.
      await manager.ensure().catch(() => {})
      await manager.renew(token).catch(() => {})
      expect(h.browser.opens).toHaveLength(1)
      expect(host.store.has("iam-token")).toBe(false)
      // The command of the user starts one.
      h.browser.set(personOf(h.fake))
      await manager.force()
      expect(h.browser.opens).toHaveLength(2)
      expect(manager.phase()).toBe("valid")
    } finally {
      h.fake.close()
    }
  })
})
