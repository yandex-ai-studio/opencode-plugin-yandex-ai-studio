import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../../src/index.js"
import { logFile, whenWritten } from "../../src/log.js"
import { PLUGIN_VERSION } from "../../src/user-agent.js"
import { redact } from "../../src/token.js"
import { dpopKeyFile } from "../../src/token-oauth.js"
import { type DebugReport, type FolderList, type Report, type UsageRefresh, SUBSCRIPTIONS_URL, subscriptionsUrl } from "../../src/rpc.js"
import { PLUGIN } from "../../src/user-agent.js"
import {
  fakeContext,
  pluginLog,
  startPlugin,
  untilPluginLog,
  untilReloads,
  type FakeContext,
  type FakeListedPlugin,
  type FakeSession,
  type RetryEvent,
} from "./helpers/fake-context.js"
import { CLOUD, CLOUD_ID, cloudFixture, ENDPOINT, FOLDER, fixture, stubFetch, type FetchStub, type HttpCall, type Reply } from "./helpers/http.js"
import { startFakeOAuth, type FakeOAuthOptions } from "../helpers/fake-oauth.js"

const POSIX = process.platform !== "win32"
/** The fake browser is started as an executable, which needs a shebang: POSIX only. */
const FAKE_BROWSER = join(import.meta.dir, "..", "helpers", "fake-browser.mjs")
const STORAGE_KEY = "iam-token"
/** What the plugin says of a newer version of itself in the unit tests: it is loaded from the repository, not from npm. */
const LOCAL_UPDATE = { state: "local", path: join(import.meta.dir, "..", "..") } as const
/**
 * The account of a token as the plugin keeps it with the token, since the
 * sign-in ends with both: the folder the subscriptions named, and the
 * subscription itself.
 */
const theAccount = (folderId: string, id = "assfixturesubscription") => ({ folderId, subscription: { id, folder_id: folderId } })
/** With a trailing slash, to check that endpoints are joined without doubling it. */
const BASE = `${ENDPOINT}/`
const STORED = "t0ken-stored-0123456789-abcdef"

/**
 * The record of a saved sign-in as this plugin writes it: the token and the
 * account of it — the sign-in ends with both. `way` names the older
 * version that wrote the name of its way into the record (`method`, `"yc"`
 * or `"oauth"`): this version writes none, and a record is taken whatever
 * it says there. `account` is `null` for a record without the account of
 * the token.
 */
const storedState = (
  token = STORED,
  way: "yc" | "oauth" | null = null,
  account: ReturnType<typeof theAccount> | null = theAccount(FOLDER),
) => ({
  token,
  expiresAt: Date.now() + 11 * 3_600_000,
  ...(way === null ? {} : { method: way }),
  ...(account === null ? {} : { account }),
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits for the plugin's background startup work: the provider reload and
 * every request it makes (the fake `fetch` answers at once, so a quiet period
 * of 30 ms means the work is done).
 */
async function settle(context: FakeContext): Promise<void> {
  await untilReloads(context)
  for (let quiet = 0; quiet < 6; ) {
    const calls = http.calls.length
    await sleep(10)
    quiet = http.calls.length === calls ? quiet + 1 : 0
  }
}

async function until(what: string, predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`${what} did not happen`)
}

/**
 * Lets the promises of work that answers at once settle, for a test that
 * moves the clock itself: Bun fires timers synchronously, before pending
 * microtasks run, so the answers of one step are read before the next one.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

/** Answers like AI Studio: recorded responses, with per-test overrides by path. */
type Overrides = Record<string, (call: HttpCall) => Reply | Promise<Reply>>
function aiStudio(overrides: Overrides) {
  return async (call: HttpCall): Promise<Reply> => {
    // Paths are relative to the endpoint: "/models-codex", "/api/codex/usage", ... .
    // The requests to the fake sign-in server of a test go to it for real.
    if (passthrough !== "" && call.url.startsWith(passthrough)) {
      const res = await guardedFetch(call.url, { method: call.method, headers: call.headers, body: call.body })
      const headers: Record<string, string> = {}
      res.headers.forEach((value, name) => {
        headers[name] = value
      })
      return { status: res.status, body: await res.text(), headers }
    }
    // Paths are relative to the endpoint: "/models-codex", "/api/codex/usage", ... ,
    // and to the stand-in for the API of Yandex Cloud: "/endpoints".
    const path = call.url.startsWith(CLOUD) ? call.url.slice(CLOUD.length) : call.url.slice(ENDPOINT.length)
    const override = overrides[path]
    if (override) return override(call)
    switch (path) {
      case "/subscriptions":
        return { body: fixture("subscriptions.json") }
      case "/models-codex":
        return { body: fixture("models-codex.json") }
      case "/api/codex/usage":
        return { body: fixture("usage.json") }
      case "/codex/analytics-events/events":
        // The handle of the analytics takes every event it is given.
        return { body: { accepted: ((JSON.parse(call.body ?? "{}") as { events?: unknown[] }).events ?? []).length } }
      default:
        return { status: 404, body: `unexpected request ${call.url}` }
    }
  }
}

function usageOverride(window: Partial<{ used_percent: number; reset_after_seconds: number; reset_at: number }> = {}) {
  return {
    body: {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 10, reset_after_seconds: 3_600, reset_at: Math.round(Date.now() / 1000) + 3_600, ...window },
        secondary_window: { used_percent: 20, reset_after_seconds: 7_000, reset_at: Math.round(Date.now() / 1000) + 7_000 },
      },
    },
  }
}

/** The fetch of the process before any stub: the one the network guard allows, for the fake sign-in server. */
const guardedFetch = globalThis.fetch
/** The address of the fake sign-in server of the test, when there is one. */
let passthrough = ""
const savedBrowser = process.env.BROWSER

// ---- per-test harness ----
const temp = mkdtempSync(join(tmpdir(), "yandex-ai-studio-plugin-"))
let overrides: Overrides
let http: FetchStub
let cleanups: Array<() => Promise<void> | void | undefined> = []

const savedTemp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
// The level of the log of the machine running the tests must not change what the tests see.
const savedLogLevel = process.env.OPENCODE_LOG_LEVEL
delete process.env.OPENCODE_LOG_LEVEL

beforeAll(() => {
  // The refresh lock lives in the OS temp dir: keep the tests away from the
  // lock of a real OpenCode that may be running on this machine.
  process.env.TMPDIR = temp
  process.env.TEMP = temp
  process.env.TMP = temp
})

beforeEach(() => {
  overrides = {}
  cleanups = []
  passthrough = ""
  // The lines of the log are the ones of this test.
  rmSync(logFile(), { force: true })
  delete process.env.OPENCODE_LOG_LEVEL
  http = stubFetch(aiStudio(overrides))
})

afterEach(async () => {
  // A test that moved the clock may have failed before putting the real time back.
  jest.useRealTimers()
  for (const cleanup of cleanups) await cleanup()
  // The lines the copies asked for while unloading — `plugin unloaded` among them — are written in the background
  // (the unload does not wait for the file: OpenCode gives it about three seconds). They are waited for here, before
  // the next test removes the file: a line written later lands in the file of the next test, and a test that counts
  // its own lines counts it too (seen in CI on Windows, where the file is slower: the first read of the update
  // state by the copy of the test before came into the next test's file as a second `local`).
  await whenWritten()
  await sleep(0)
  http.restore()
  for (const name of Object.keys(process.env)) if (name.startsWith("FAKE_BROWSER")) delete process.env[name]
  if (savedBrowser === undefined) delete process.env.BROWSER
  else process.env.BROWSER = savedBrowser})

afterAll(() => {
  for (const name of ["TMPDIR", "TEMP", "TMP"] as const) {
    if (savedTemp[name] === undefined) delete process.env[name]
    else process.env[name] = savedTemp[name]
  }
  if (savedLogLevel === undefined) delete process.env.OPENCODE_LOG_LEVEL
  else process.env.OPENCODE_LOG_LEVEL = savedLogLevel
  rmSync(temp, { recursive: true, force: true })
})

async function start(
  options: Record<string, unknown>,
  storage: Record<string, unknown> | Map<string, unknown> = {},
  sessions: readonly FakeSession[] = [],
): Promise<FakeContext> {
  // Yandex Cloud is not asked unless a test names the stand-in for it: the real one must never be reached.
  // The browser is never the one of the desktop either (see `test/setup/no-browser.ts`):
  // a test that signs in through the browser names the fake one (`signInServer`).
  const context = fakeContext({ yandexCloudEndpoint: null, ...options }, storage)
  context.sessions.push(...sessions)
  cleanups.push(await startPlugin(plugin, context))
  return context
}

/**
 * Starts the plugin and gives the tick of its two-minute timer: what it does
 * for the other windows of OpenCode, which share the token through the storage.
 */
async function startedWithWindowTick(options: Record<string, unknown>, storage: Record<string, unknown> = {}) {
  const ticks: (() => void)[] = []
  const real = globalThis.setInterval
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    if (ms === 2 * 60_000) ticks.push(fn)
    return real(fn, ms)
  }) as typeof globalThis.setInterval
  try {
    return { context: await start(options, storage), tick: () => ticks[0]!() }
  } finally {
    globalThis.setInterval = real
  }
}

/** The fake sign-in server of the current test, when a test needs a sign-in through the browser. */
let signIn: ReturnType<typeof startFakeOAuth> | undefined
/**
 * The stand-in for the sign-in server of OAuth, with the fake browser: what
 * a test needs for the plugin to sign in. Its `options` are spread into the
 * options of the plugin. The browser signs in at once, the way a person
 * would, unless the test sets `FAKE_BROWSER` before the plugin asks for the
 * browser (see `test/helpers/fake-browser.mjs`); on the page to choose an
 * account (`login: "page"`) the account comes from `FAKE_BROWSER_ACCOUNT`.
 */
function signInServer(options: FakeOAuthOptions = {}, browser: "fake" | "none" = "fake") {
  signIn = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"], ...options })
  cleanups.push(() => signIn!.close())
  passthrough = signIn.issuer
  // `none` leaves the variable as the guard set it (see `test/setup/no-browser.ts`): no browser can be opened.
  if (browser === "fake") process.env.BROWSER = FAKE_BROWSER
  // Every start of the fake browser is a line here.
  process.env.FAKE_BROWSER_LOG = join(temp, `browser-${Math.random()}.log`)
  return {
    fake: signIn,
    options: {
      oauthBaseURL: signIn.issuer,
      iamBaseURL: signIn.iamBaseURL,
      // The system chooses a port: the real one (1455) may be taken on the machine that runs the tests.
      oauthCallbackPort: 0,
    },
  }
}
/** How many times the plugin of this test asked for the browser. */
const browserOpens = () =>
  process.env.FAKE_BROWSER_LOG !== undefined && existsSync(process.env.FAKE_BROWSER_LOG)
    ? readFileSync(process.env.FAKE_BROWSER_LOG, "utf8").split("\n").filter(Boolean).length
    : 0
/** Whether the storage holds a token of a sign-in already. */
const signedIn = (context: FakeContext) => context.storage.get(STORAGE_KEY) !== undefined
/** The token the plugin keeps in the storage; `undefined` without a sign-in. */
const savedToken = (context: FakeContext) => (context.storage.get(STORAGE_KEY) as { token: string } | undefined)?.token
/** The requests to the stand-in for AI Studio alone: not those to the fake sign-in server of the test. */
const studioCalls = () => http.calls.filter((call) => passthrough === "" || !call.url.startsWith(passthrough))
/** Waits for the sign-in of the test to end and the plugin to go quiet. */
async function signedInAndSettled(context: FakeContext): Promise<void> {
  await until("the sign-in", () => signedIn(context))
  // The record is written before the work that follows the sign-in starts.
  await sleep(50)
  await settle(context)
}
const lastProvider = (context: FakeContext) => context.providerAdds.at(-1)!
const settings = (context: FakeContext) => context.providerAdds.at(-1)!.info.settings!
/** The models of the agents of the list, in its order: `build`, `plan`, then the subagent and the hidden agent, which get none. */
const agentModels = (context: FakeContext) => context.agents.map((agent) => agent.model?.id)
const reports = (context: FakeContext, variant?: string) =>
  context.emitted
    .filter((e) => e.name === "usage.report" && (variant === undefined || (e.payload as { variant: string }).variant === variant))
    .map((e) => (e.payload as { text: string; variant: string }).text)

describe("setup()", () => {
  test("registers the provider, the model inventory and the usage snapshot", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(context.contractViolations).toEqual([])

    const provider = lastProvider(context)
    expect(provider.info).toMatchObject({
      id: "yandex-ai-studio",
      name: "Yandex AI Studio",
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
    })
    expect(provider.info.settings).toEqual({
      // The base URL is passed to the provider exactly as configured.
      baseURL: BASE,
      apiKey: STORED,
      headers: { "OpenAI-Project": FOLDER },
    })

    // Only the catalog is asked, and its models are exposed with the metadata of the catalog.
    const ids = provider.models.map((m) => String(m.id))
    const catalog = (fixture("models-codex.json") as { models: { slug: string }[] }).models
    expect(catalog.length).toBeGreaterThan(0)
    expect(ids).toEqual(catalog.map((m) => `gpt://${FOLDER}/${m.slug}/latest`))
    const glm = provider.models.find((m) => String(m.id) === `gpt://${FOLDER}/glm-5.4/latest`)!
    expect(glm.name).toBe("GLM 5.4")
    expect(glm.capabilities.input).toEqual(["text", "image"])
    // The catalog default effort is the model itself; the others become variants.
    expect(glm.variants.map((v) => ({ id: String(v.id), body: v.body }))).toEqual([
      { id: "low", body: { reasoning_effort: "low" } },
      { id: "high", body: { reasoning_effort: "high" } },
      { id: "max", body: { reasoning_effort: "max" } },
    ])
    const flash = provider.models.find((m) => String(m.id) === `gpt://${FOLDER}/aliceai-llm-flash/latest`)!
    expect(flash.name).toBe("Alice AI LLM Flash")
    expect(flash.limit.context).toBe(65_536)

    expect(http.calls.map((c) => c.url).sort()).toEqual(
      ["/models-codex", "/api/codex/usage"].map((path) => ENDPOINT + path).sort(),
    )
    for (const call of http.calls) expect(call.headers.authorization).toBe(`Bearer ${STORED}`)
    expect(http.calls.find((c) => c.url.endsWith("/models-codex"))!.headers["x-folder-id"]).toBe(FOLDER)
    expect(http.calls.find((c) => c.url.endsWith("/models-codex"))!.headers["openai-project"]).toBeUndefined()

    const usage = await context.handlers.usage(undefined as never)
    expect(context.emitted).toContainEqual({ name: "usage.updated", payload: usage })
    expect(usage).toMatchObject({ planType: "enterprise", limitReached: false })
    expect(await context.handlers.status(undefined as never)).toEqual({
      state: "valid",
      expiresAt: (context.storage.get(STORAGE_KEY) as { expiresAt: number }).expiresAt,
      providerID: "yandex-ai-studio",
      plugin: LOCAL_UPDATE,
    })
  })

  test("configured models come first and are not replaced by remote ones", async () => {
    const context = await start(
      {
        baseURL: BASE,
        folderId: FOLDER,
        models: [`gpt://${FOLDER}/glm-5.4/latest`, { id: "custom", name: "Pretty name", context: 123_456 }],
      },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const models = lastProvider(context).models
    expect(models.slice(0, 2).map((m) => [String(m.id), m.name])).toEqual([
      [`gpt://${FOLDER}/glm-5.4/latest`, `gpt://${FOLDER}/glm-5.4/latest`],
      ["custom", "Pretty name"],
    ])
    expect(models[1].limit.context).toBe(123_456)
    // The catalog entry for the same id is not added a second time.
    expect(models.filter((m) => String(m.id).includes("/glm-5.4/"))).toHaveLength(1)
  })

  test("providerID and providerName are configurable", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, providerID: "my-studio", providerName: "My Studio" },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    expect(lastProvider(context).info).toMatchObject({ id: "my-studio", name: "My Studio" })
    // The id of the provider is part of the state: the interface part cannot read the options, and tells the models of the plugin by it.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", expiresAt: expect.any(Number), providerID: "my-studio", plugin: LOCAL_UPDATE })
  })

  test.skipIf(!POSIX)("the folder is found for the account during the sign-in when it is not configured", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    // The first registration runs before the sign-in; the reload brings the token and the header.
    expect(context.providerAdds[0].info.settings!.headers).toBeUndefined()
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    expect(savedToken(context)).toMatch(/^t1\./)
    // Everything of AI Studio is asked for with the token of the browser sign-in.
    for (const call of studioCalls()) expect(call.headers.authorization).toBe(`Bearer ${savedToken(context)}`)
    // The usage is asked for before the catalog and does not wait for it.
    expect(studioCalls().map((c) => c.url.slice(ENDPOINT.length))).toEqual(["/subscriptions", "/api/codex/usage", "/models-codex"])
    expect((await pluginLog()).info.join("\n")).toContain(`message="folder-id from the subscription" folder=${FOLDER} `)
    // The sign-in is saved as one record: the token and the account of it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: savedToken(context), account: theAccount(FOLDER) })
  })

  test.skipIf(!POSIX)("a saved token of the version that kept the folder apart from the token is not taken: the plugin signs in again, through the browser", async () => {
    const server = signInServer()
    const context = await start(
      { baseURL: BASE, ...server.options },
      { [STORAGE_KEY]: storedState(STORED, null, null) },
    )
    await signedInAndSettled(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    // The subscriptions were asked once, with the token of the new sign-in.
    expect(studioCalls().filter((c) => c.url.endsWith("/subscriptions")).map((c) => c.headers.authorization)).toEqual([
      `Bearer ${savedToken(context)}`,
    ])
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: theAccount(FOLDER) })
    expect((await pluginLog()).info.some((line) => line.includes("has no account of its own and is not taken"))).toBe(true)
  })

  test("the usage is asked for without waiting for the model catalog", async () => {
    // The catalog answers after a second: the indicator in the footer must not wait for that.
    const asked: Record<string, number> = {}
    overrides["/models-codex"] = async () => {
      asked.catalog = performance.now()
      await sleep(1_000)
      return { body: fixture("models-codex.json") }
    }
    overrides["/api/codex/usage"] = () => {
      asked.usage = performance.now()
      return { body: fixture("usage.json") }
    }
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect((await context.handlers.usage(undefined as never)) as DebugReport["usage"]).toMatchObject({ planType: "enterprise" })
    expect(asked.usage - asked.catalog).toBeLessThan(500)
  }, 10_000)

  test.skipIf(!POSIX)("several subscriptions of one folder are reported, and the first one with a folder wins", async () => {
    overrides["/subscriptions"] = () => ({
      body: { subscriptions: [{ id: "a", folder_id: "" }, { id: "b", folder_id: "folder-b" }, { id: "c", folder_id: "folder-b" }] },
    })
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-b" })
    expect((await pluginLog()).warn.join("\n")).toMatch(/several active subscriptions.* subscriptions=3/)
    // The subscriptions name one folder: there is nothing to choose, and no window of choice.
    expect(context.emitted.filter((e) => e.name === "auth.stage" && (e.payload as { stage: string }).stage === "choose")).toEqual([])
  })

  test("an explicit folderId wins over the subscriptions", async () => {
    overrides["/subscriptions"] = () => ({ status: 500 })
    // The record keeps the account of an earlier sign-in, made without the option: the option wins all the same.
    const context = await start({ baseURL: BASE, folderId: "explicit" }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(http.calls.some((c) => c.url.endsWith("/subscriptions"))).toBe(false)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "explicit" })
  })

  test("the option folderId set to null is not set: the account of the token names the folder", async () => {
    // The options come from the configuration as it is written: `null` is how a value is cleared there.
    const context = await start({ baseURL: BASE, folderId: null }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
  })

  test.skipIf(!POSIX)("an account without a subscription that has a folder ends the sign-in with its reason: the token is not saved, and nothing of the account is asked", async () => {
    overrides["/subscriptions"] = () => ({ body: { subscriptions: [] } })
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await until("the failed sign-in", () => context.emitted.some((e) => e.name === "auth.failed"))
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; cancelled: boolean }
    expect(failure).toMatchObject({ reason: expect.stringContaining("account has no subscription with a folder"), cancelled: false })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    expect(settings(context).headers).toBeUndefined()
    // The sign-in went through the browser: what is left is the state of a sign-in that did not happen, and the reason.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).token.error).toContain("account has no subscription with a folder")
    // The subscriptions were asked once: an answer that is final is not asked again.
    expect(studioCalls().map((c) => c.url.slice(ENDPOINT.length))).toEqual(["/subscriptions"])
  })

  test.skipIf(!POSIX)("a subscriptions endpoint that does not answer is asked again with a growing pause while the window of the sign-in is open", async () => {
    overrides["/subscriptions"] = () => ({ status: 500, body: "boom" })
    // The catalog is switched off: the start of the plugin does not wait for the round that waits for the subscriptions.
    const server = signInServer()
    const context = await start({ baseURL: BASE, modelsCatalog: false, ...server.options })
    // The first request failed: the window of the sign-in opens with the reason, and nothing is saved yet.
    const stages = () => context.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)
    await until("the request asked again", () => studioCalls().filter((c) => c.url.endsWith("/subscriptions")).length >= 2)
    // The browser signed in, the account of its token is looked for, and the request is asked again.
    expect(stages()).toEqual(["browser", "account", "retry"])
    expect(context.emitted.filter((e) => e.name === "auth.stage").at(-1)!.payload).toMatchObject({
      stage: "retry",
      reason: expect.stringContaining("subscriptions did not answer"),
    })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    // The browser is open for this sign-in, so the state says that, as long as the window of the sign-in is open.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "interactive" })

    // The subscriptions answer: the sign-in ends, the window closes, and the folder is the one of the subscription.
    overrides["/subscriptions"] = () => ({ body: fixture("subscriptions.json") })
    await until("the sign-in", () => settings(context).headers?.["OpenAI-Project"] === FOLDER)
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: expect.stringMatching(/^t1\./), account: theAccount(FOLDER) })
    expect(stages()).toEqual(["browser", "account", "retry", "closed"])
  })

  test("a disabled listing leaves only the configured models and no requests are made", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, modelsCatalog: false, quota: false },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    expect(http.calls).toHaveLength(0)
    expect(lastProvider(context).models).toEqual([])
    expect((await pluginLog()).warn.join("\n")).toContain("the listing is switched off")
    expect(context.handlers.usage).toBeDefined()
  })

  test("a method called before the end of setup waits for it instead of falling", async () => {
    // The methods are registered while `setup` still runs, and what they need is declared further down. A call that
    // came in between fell (seen live on 28 December 2026: `refreshUsage` with "Cannot access 'refreshUsage' before
    // initialization", answered with 500 `RPC call failed`, which the interface part does not ask again). Setup is
    // stopped at its first read of the storage after the registration: the methods are there, what they need is not.
    const context = fakeContext({ yandexCloudEndpoint: null, baseURL: BASE, folderId: FOLDER })
    const ctx = context.ctx()
    const read = ctx.storage.get.bind(ctx.storage)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let stopped = false
    ;(ctx.storage as { get: (key: string) => Promise<unknown> }).get = async (key) => {
      if (key === STORAGE_KEY && !stopped) {
        stopped = true
        await held
      }
      return read(key)
    }
    const settingUp = Promise.resolve(plugin.setup(ctx)).then((dispose) => cleanups.push(() => dispose?.()))
    while (Object.keys(context.handlers).length === 0) await Bun.sleep(10)
    expect(stopped).toBe(true)

    const called = Object.entries(context.handlers).map(async ([name, method]) => ({
      name,
      outcome: await Promise.race([
        method(undefined as never).then(
          () => "answered",
          (err: Error) => `fell: ${err.message}`,
        ),
        Bun.sleep(200).then(() => "waiting"),
      ]),
    }))
    const waiting = Object.keys(context.handlers).map((name) => ({ name, outcome: "waiting" }))
    expect(await Promise.all(called)).toEqual(waiting)

    release()
    await settingUp
    // The copy then tries to sign in and fails, as any copy without a token and without a browser does.
    // The line of it is written after the event, and the next test counts the lines of the log: wait for the line.
    await untilPluginLog("error", "token refresh failed")
  }, 20_000)

  test("without a token and without a browser the plugin reports a failed sign-in, stops there and stays usable", async () => {
    const server = signInServer({}, "none")
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    expect(context.contractViolations).toEqual([])
    expect(context.providerAdds[0].info.settings!.apiKey).toBe("PENDING-YC-LOGIN")
    // The attempt broke before the browser was asked for: the state is `failed`, not `missing`.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "failed", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; timedOut: boolean }
    expect(failure.timedOut).toBe(false)
    expect(failure.reason).toContain("the browser could not be opened")
    // The reason names the command, and the advice to the user follows it.
    expect(failure.reason).toContain("/yc-auth")
    // The failed attempt itself is reported once. What follows it is the settled
    // state of the plugin, not a failure to report: the background causes add nothing.
    expect((await pluginLog()).error.join("\n").match(/token refresh failed/g)).toHaveLength(1)
  })

  test.skipIf(!POSIX)("with autologin off, after a failed attempt the background causes start no new one, and /yc-auth does", async () => {
    // The browser opens, but nobody signs in: the attempt ends with its timeout.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    // The periodic check runs every 20 ms, so the test sees what it starts.
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ...server.options,
      interactiveTimeoutMs: 200,
      refreshIntervalMs: 20,
      autologin: false,
    })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    expect(browserOpens()).toBe(1)

    // A request to the model is not retried: without a sign-in it would open the browser again.
    await sleep(100)
    const hook = context.hooks.get("retry") as (event: RetryEvent) => Promise<void>
    const event: RetryEvent = {
      model: { providerID: "yandex-ai-studio" },
      error: { status: 401, message: "" },
      attempt: 1,
      decision: { retry: false },
    }
    await hook(event)
    expect(event.decision).toEqual({ retry: false })
    expect(browserOpens()).toBe(1)
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toHaveLength(1)
    expect((await pluginLog()).error.join("\n")).not.toContain("refresh during retry failed")
    expect(context.contractViolations).toEqual([])

    // The command /yc-auth is the way to a new attempt: now the browser signs in.
    delete process.env.FAKE_BROWSER
    await context.commands.get("yc-auth")!()
    expect(browserOpens()).toBe(2)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", expiresAt: expect.any(Number), providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(reports(context, "success")).toHaveLength(1)
    expect(settings(context).apiKey).toMatch(/^t1\./)
  })

  test.skipIf(!POSIX)("by default a periodic check starts a new attempt after a failed one", async () => {
    // The option `autologin` is on: the plugin goes on asking for a sign-in by itself, as it did before the option existed.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ...server.options,
      interactiveTimeoutMs: 200,
      refreshIntervalMs: 20,
    })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    await until("a new attempt", () => browserOpens() >= 2)
    // The state tells of the failure, except while a new attempt is running: from its start until its browser is open the state is `refreshing`, then `interactive`.
    expect(["signed-out", "refreshing", "interactive"]).toContain((await context.handlers.status(undefined as never) as { state: string }).state)
  })

  test.skipIf(!POSIX)("after three browser sign-ins in a row the plugin asks no more by itself, and /yc-auth asks again", async () => {
    // The browser opens every time, and nobody signs in: the plugin gives up on each after its timeout.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ...server.options,
      refreshIntervalMs: 20,
      // Long enough for the browser to start whatever the load is: an attempt
      // that has no time for that fails before the browser, is not counted, and
      // the limit is never reached.
      interactiveTimeoutMs: 300,
    })
    await until("three attempts", () => context.emitted.filter((e) => e.name === "auth.failed").length >= 3)
    // The periodic check runs every 20 ms: were the plugin still asking, there would be more.
    await sleep(400)
    expect(browserOpens()).toBe(3)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    const debug = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(debug.token.error).toContain("3 times in a row")
    expect(debug.token.error).toContain("/yc-auth")
    expect(debug.token.browserSignIns).toBe(3)

    // The user asks: a new attempt, and the count starts again.
    void context.commands.get("yc-auth")!()
    await until("the fourth attempt", () => browserOpens() >= 4)
  })

  test.skipIf(!POSIX)("the stage of the window of the sign-in: the browser opened is announced, and closing the window stops the sign-in", async () => {
    // The browser opens and nobody signs in: the plugin waits.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options, interactiveTimeoutMs: 60_000 })
    // How long the browser sign-in may take comes with the stage: the window of the interface part shows it.
    await until("the browser", () => context.emitted.some((e) => e.name === "auth.stage"))
    expect(await context.handlers.stage(undefined as never)).toEqual({ stage: "browser", timeoutMs: 60_000 })
    expect(context.emitted.filter((e) => e.name === "auth.stage")).toEqual([{ name: "auth.stage", payload: { stage: "browser", timeoutMs: 60_000 } }])
    // The state is for the indicator in the status line alone.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "interactive", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    // The window of /yc-debug names the stage of the window of the sign-in as the storage holds it.
    expect(await context.handlers.debug(undefined as never)).toMatchObject({ token: { state: "interactive", window: "browser" } })

    // The user closed the window: the stage says so, and the sign-in is cancelled.
    expect(await context.handlers.close(undefined as never)).toEqual({ stage: "closed", cancelled: true })
    await until("the cancelled sign-in", () => context.emitted.filter((e) => e.name === "auth.failed").length > 0)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(await context.handlers.debug(undefined as never)).toMatchObject({ token: { state: "signed-out", window: "closed" } })
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; timedOut: boolean; cancelled: boolean }
    expect(failure).toMatchObject({ timedOut: false, cancelled: true })
    expect(failure.reason).toContain("cancelled")
    // The record keeps saying that the user closed the window: nothing announced the closed window a second time.
    expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "closed", cancelled: true })
    expect(context.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)).toEqual(["browser", "closed"])
    expect(context.contractViolations).toEqual([])
    // A sign-in the user stopped is no failure in the log: the reason is named, once, as information.
    // The line is written when the round that asked for the token takes the refusal of the attempt, which is later than `auth.failed`.
    await untilPluginLog("info", "the sign-in was stopped by the user; there is no token")
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("the sign-in was stopped by the user; there is no token"))).toHaveLength(1)
    expect(log.error.filter((line) => line.includes("token refresh failed"))).toEqual([])

    // A window that is closed stays closed.
    expect(await context.handlers.close(undefined as never)).toEqual({ stage: "closed", cancelled: true })
    expect(context.emitted.filter((e) => e.name === "auth.stage")).toHaveLength(2)
  })

  test.skipIf(!POSIX)("the window of the sign-in is the same in two windows of one server: closed in one, it cancels the sign-in the other window leads", async () => {
    // The browser opens and nobody signs in.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    // Two copies of the plugin, as OpenCode keeps one per directory; they share the storage and nothing else.
    const shared = new Map<string, unknown>()
    const options = { baseURL: BASE, folderId: FOLDER, ...server.options, interactiveTimeoutMs: 60_000 }
    const first = await start(options, shared)
    const second = await start(options, shared)
    // One copy leads the sign-in (the browser is open from it, so its state is `interactive`), the other waits for it under the refresh lock.
    // Both tell their windows the stage: the leading copy wrote it, the waiting one read it in the storage.
    await until("the browser in both windows", () => [first, second].every((c) => c.emitted.some((e) => e.name === "auth.stage")))
    const leader = (await first.handlers.status(undefined as never) as { state: string }).state === "interactive" ? first : second
    const waiter = leader === first ? second : first
    expect(leader.emitted.find((e) => e.name === "auth.stage")!.payload).toEqual({ stage: "browser", timeoutMs: 60_000 })
    // The copy that does not lead read the stage in the storage and told it to its own windows: no event between the copies is needed for that.
    expect(waiter.emitted.find((e) => e.name === "auth.stage")!.payload).toEqual({ stage: "browser", timeoutMs: 60_000 })
    // The stage is asked from the copy that does not lead: the answer is the same.
    expect(await waiter.handlers.stage(undefined as never)).toEqual({ stage: "browser", timeoutMs: 60_000 })

    // The user closes the window in the window that only waits: any copy of the plugin may answer the method.
    expect(await waiter.handlers.close(undefined as never)).toEqual({ stage: "closed", cancelled: true })
    expect(await leader.handlers.stage(undefined as never)).toEqual({ stage: "closed", cancelled: true })
    expect(waiter.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)).toEqual(["browser", "closed"])
    // The event of the bus of OpenCode reaches the copy that leads the sign-in: it cancels the sign-in.
    leader.send("rpc.yandex-ai-studio.auth.stage", { type: "rpc.yandex-ai-studio.auth.stage", data: { stage: "closed", cancelled: true } })
    await until("the cancelled sign-in", () => leader.emitted.some((e) => e.name === "auth.failed"))
    expect(leader.emitted.find((e) => e.name === "auth.failed")!.payload).toMatchObject({ cancelled: true, timedOut: false })
    // The window that waited for that sign-in asks for none by itself, and is told that the sign-in was cancelled.
    await until("the window that waited is told", () => waiter.emitted.some((e) => e.name === "auth.failed"))
    expect(waiter.emitted.find((e) => e.name === "auth.failed")!.payload).toMatchObject({
      cancelled: true,
      reason: expect.stringContaining("cancelled in another window of OpenCode"),
    })
    expect(await waiter.handlers.status(undefined as never)).toEqual({ state: "signed-out", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(shared.get("failed-sign-in")).toMatchObject({ browser: true, cancelled: true, browserSignIns: 1 })
    expect(shared.get("sign-in-window")).toMatchObject({ stage: "closed", cancelled: true })
    expect([leader, waiter].map((c) => c.contractViolations)).toEqual([[], []])
    // The copy that waits for the sign-in of another window gets no token in setup(): it waits there for the first round of the listing, up to five seconds.
  }, 20_000)

  test.skipIf(!POSIX)("a 401 from the listing forces a new sign-in and retries with the fresh token", async () => {
    const stale = "t0ken-stale-0123456789-abcdef"
    const rejectStale = (call: HttpCall): Reply =>
      call.headers.authorization === `Bearer ${stale}` ? { status: 401, body: "token expired" } : { body: fixture("models-codex.json") }
    overrides["/models-codex"] = rejectStale
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options }, { [STORAGE_KEY]: storedState(stale) })
    await signedInAndSettled(context)

    const fresh = savedToken(context)
    expect(fresh).toMatch(/^t1\./)
    expect(settings(context).apiKey).toBe(fresh)
    expect(context.emitted).toContainEqual({
      name: "auth.succeeded",
      payload: { expiresAt: (context.storage.get(STORAGE_KEY) as { expiresAt: number }).expiresAt },
    })
    expect(http.calls.filter((c) => c.url.endsWith("/models-codex")).map((c) => c.headers.authorization)).toEqual([`Bearer ${stale}`, `Bearer ${fresh}`])
    expect(lastProvider(context).models.length).toBeGreaterThan(0)
    // The folder is configured, so the browser was asked for the sign-in exactly once, and the account of the token was not looked for.
    expect(browserOpens()).toBe(1)
    expect(studioCalls().some((c) => c.url.endsWith("/subscriptions"))).toBe(false)
  })

  test("the first listing is ready when setup() returns", async () => {
    // `opencode run` looks its model up right after the plugins are loaded.
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    expect(lastProvider(context).models.length).toBeGreaterThan(0)
    expect(reports(context)).toEqual([])
  })

  test.skipIf(!POSIX)("setup() does not wait for the browser login", async () => {
    // The browser opens and nobody signs in, so the sign-in never ends.
    process.env.FAKE_BROWSER = "never"
    // This sign-in keeps the refresh lock until it ends: keep it away from the other tests.
    const otherLocks = join(temp, "interactive")
    mkdirSync(otherLocks)
    process.env.TMPDIR = otherLocks
    const server = signInServer()
    const started = Date.now()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options, interactiveTimeoutMs: 20_000 })
    process.env.TMPDIR = temp
    expect(Date.now() - started).toBeLessThan(3_000)
    await until("the login is announced", () => context.emitted.some((e) => e.name === "auth.stage" && (e.payload as { stage: string }).stage === "browser"))
    expect(lastProvider(context).models).toEqual([])
  })
})

describe("the window of the sign-in left open by a sign-in that is over", () => {
  /** A plugin with a valid saved sign-in: it starts no attempt of its own, so the lock of the refresh is free. */
  const saved = { [STORAGE_KEY]: storedState(STORED) }
  const windowOf = (stage: Record<string, unknown>) => ({ ...saved, "sign-in-window": { at: Date.now(), ...stage } })

  test("a window that says a sign-in is waited for is closed at the start: no process is behind it any more", async () => {
    // OpenCode was closed while the window said that the browser, or the account of the token, was waited for.
    for (const stage of [
      { stage: "browser", timeoutMs: 300_000 },
      { stage: "account" },
      { stage: "retry", reason: "The subscriptions did not answer" },
    ]) {
      const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false }, windowOf(stage))
      // The method `stage` waits for the end of the check, so no window is opened for a sign-in that is over.
      expect(await context.handlers.stage(undefined as never)).toEqual({ stage: "closed", cancelled: true })
      expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "closed" })
      expect(context.emitted.filter((e) => e.name === "auth.stage").map((e) => e.payload)).toEqual([{ stage: "closed", cancelled: true }])
      // No sign-in was started for it: the saved token is the one the plugin works with.
      expect(settings(context).apiKey).toBe(STORED)
      expect(context.contractViolations).toEqual([])
    }
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("left open by a sign-in that is over: the window is closed"))).toHaveLength(3)
  })

  test("the window with the reason of a failure is not touched: it stays until the user closes it", async () => {
    const failed = { stage: "error", reason: "Yandex AI Studio: the browser could not be opened.", timedOut: false }
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false }, windowOf(failed))
    expect(await context.handlers.stage(undefined as never)).toEqual(failed)
    expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "error" })
    expect(context.emitted.filter((e) => e.name === "auth.stage")).toEqual([])
  })

  test.skipIf(!POSIX)("a window that an attempt of a process that is alive is behind stays open", async () => {
    // The lock of the refresh lives in the temp directory of the process: here it is the one of the test.
    const lock = join(temp, `opencode-yandex-ai-studio-${process.getuid!()}.refresh.lock`)
    // Another process of OpenCode is signing in, and its window says so; this process stands for it.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
    try {
      const waiting = { stage: "retry", reason: "The subscriptions did not answer" }
      const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false }, windowOf(waiting))
      expect(await context.handlers.stage(undefined as never)).toEqual(waiting)
      expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "retry" })
      expect(context.emitted.filter((e) => e.name === "auth.stage")).toEqual([])
    } finally {
      rmSync(lock, { force: true })
    }
  })
})

describe("/yc-auth", () => {
  test.skipIf(!POSIX)("asks for the browser sign-in again when the account gives no refresh token, and reports the new expiry", async () => {
    const server = signInServer({ account: "without-refresh@example.com" })
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false, ...server.options })
    await signedInAndSettled(context)
    const first = savedToken(context)

    await context.commands.get("yc-auth")!()
    // A token that is still valid by its expiry time is replaced anyway, and without a refresh token the browser is asked for again.
    expect(browserOpens()).toBe(2)
    expect(savedToken(context)).not.toBe(first)
    expect(settings(context).apiKey).toBe(savedToken(context))
    expect(reports(context, "success")).toHaveLength(1)
    expect(reports(context, "success")[0]).toMatch(/^Signed in to Yandex AI Studio: the token is valid until /)
    // The first sign-in and this one.
    expect(context.emitted.filter((e) => e.name === "auth.succeeded")).toHaveLength(2)
  })

  test.skipIf(!POSIX)("with a refresh token the token is replaced without the browser, and the report is the same", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false, ...server.options })
    await signedInAndSettled(context)
    const first = savedToken(context)

    await context.commands.get("yc-auth")!()
    expect(browserOpens()).toBe(1)
    expect(savedToken(context)).not.toBe(first)
    expect(settings(context).apiKey).toBe(savedToken(context))
    expect(reports(context, "success")).toHaveLength(1)
    expect(reports(context, "success")[0]).toMatch(/^Signed in to Yandex AI Studio: the token is valid until /)
    expect(context.emitted.filter((e) => e.name === "auth.succeeded")).toHaveLength(2)
  })

  test.skipIf(!POSIX)("the report of a failed command speaks of the sign-in", async () => {
    // The browser opens, but nobody signs in, so the sign-in ends with its timeout.
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options, interactiveTimeoutMs: 200, autologin: false })
    await until("the failed attempt", () => context.emitted.some((event) => event.name === "auth.failed"))

    await context.commands.get("yc-auth")!()
    const failed = reports(context, "error").filter((text) => text.startsWith("Could not sign in to Yandex AI Studio: "))
    expect(failed).toHaveLength(1)
    expect(reports(context, "success")).toEqual([])
  })

  test.skipIf(!POSIX)("in a window that waits for the sign-in of another window, the command says so at once, and signs in when that window is done", async () => {
    const server = signInServer()
    // The lock of the refresh lives in the temp directory of the process: here it is the one of the test.
    const previous = process.env.TMPDIR
    process.env.TMPDIR = temp
    const lock = join(temp, `opencode-yandex-ai-studio-${process.getuid!()}.refresh.lock`)
    try {
      const context = await start(
        { baseURL: BASE, folderId: FOLDER, quota: false, interactiveTimeoutMs: 2_000, ...server.options },
        { [STORAGE_KEY]: storedState() },
      )
      await settle(context)
      // Another window of OpenCode holds the lock of the refresh with its
      // sign-in; this process stands for it.
      writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      const command = context.commands.get("yc-auth")!()
      await until("the report of the waiting", () => reports(context, "info").length === 1)
      expect(reports(context, "info")).toEqual([
        "Yandex AI Studio: another window of OpenCode is signing in. Finish the sign-in in the browser, if it is open there.",
      ])
      // That window is done and the lock is free: this one signs in and says so.
      rmSync(lock)
      await command
      expect(savedToken(context)).not.toBe(STORED)
      expect(settings(context).apiKey).toBe(savedToken(context))
      expect(reports(context, "success")).toHaveLength(1)
      expect(context.contractViolations).toEqual([])
    } finally {
      process.env.TMPDIR = previous
      rmSync(lock, { force: true })
    }
  })
})

/**
 * The methods of the contract do what the commands of the server do: the
 * interface part asks for them when `/yc-auth` or `/yc-signout` is chosen in
 * the command palette, where no session is opened for a command of the server.
 */
describe("the signIn and signOut methods", () => {
  test.skipIf(!POSIX)("signIn does what /yc-auth does and answers with the report of the command; the report is not sent as an event", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false, ...server.options }, { [STORAGE_KEY]: storedState() })
    await settle(context)

    const answer = (await context.handlers.signIn(undefined as never)) as Report
    expect(answer).toEqual({ text: expect.stringMatching(/^Signed in to Yandex AI Studio: the token is valid until /), variant: "success" })
    // The report goes to the window that asked, as the answer. Sent as an event as well, it would be shown twice.
    expect(reports(context)).toEqual([])
    // The token is new, and the event of the sign-in reaches every window as before.
    expect(savedToken(context)).not.toBe(STORED)
    expect(settings(context).apiKey).toBe(savedToken(context))
    expect(context.emitted.filter((event) => event.name === "auth.succeeded")).toHaveLength(1)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", expiresAt: expect.any(Number), providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("signOut does what /yc-signout does and answers with the report of the command; the report is not sent as an event", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options })
    await signedInAndSettled(context)

    const answer = (await context.handlers.signOut(undefined as never)) as Report
    expect(answer).toEqual({
      text: "Signed out of Yandex AI Studio: its tokens are revoked. To sign in again run /yc-auth.",
      variant: "success",
    })
    expect(reports(context)).toEqual([])
    // The tokens are revoked, as the command does it.
    expect(signedIn(context)).toBe(false)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("a failed action answers with the report of the failure, and the attempt is told by its events as before", async () => {
    // No browser here: the action cannot make a token.
    const server = signInServer({}, "none")
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options }, { [STORAGE_KEY]: storedState() })
    await settle(context)

    const answer = (await context.handlers.signIn(undefined as never)) as Report
    expect(answer.variant).toBe("error")
    expect(answer.text).toMatch(/^Could not sign in to Yandex AI Studio: /)
    expect(reports(context)).toEqual([])
    expect(context.emitted.some((event) => event.name === "auth.failed")).toBe(true)
    expect(context.contractViolations).toEqual([])
  })
})

/**
 * The window of `/yc-usage` opens the page where the subscriptions are
 * managed by asking the server part: the browser is the one the sign-in
 * opens, and the page is that of the subscription of the account when the
 * record of the sign-in names one — the folder and the subscription are both
 * in the address, — and otherwise the list of the subscriptions.
 */
describe("the openSubscriptions method", () => {
  /** Every address the fake browser was asked for, in order. */
  const addressesAsked = () =>
    existsSync(process.env.FAKE_BROWSER_LOG!)
      ? readFileSync(process.env.FAKE_BROWSER_LOG!, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { address: string }).address)
      : []
  const PAGE = "https://aistudio.yandex.ru/manage/folders/folder-one/subscriptions/sub-one"

  test("the page is that of the subscription the account names, with its folder in the address; without a subscription it is the list of the subscriptions", () => {
    expect(subscriptionsUrl({ folderId: "folder-one", subscription: { id: "sub-one", folder_id: "folder-one" } })).toBe(PAGE)
    // No account yet, or a record whose subscription has no id.
    expect(subscriptionsUrl(undefined)).toBe(SUBSCRIPTIONS_URL)
    expect(subscriptionsUrl({ folderId: "folder-one", subscription: { folder_id: "folder-one" } })).toBe(SUBSCRIPTIONS_URL)
  })

  test.skipIf(!POSIX)("opens the page of the subscription of the account and answers with nothing: the browser is the report itself, and no report is sent as an event", async () => {
    const server = signInServer()
    // The record of the sign-in names the account: the folder and the subscription it comes from.
    const account = { folderId: "folder-one", subscription: { id: "sub-one", folder_id: "folder-one" } }
    const context = await start({ baseURL: BASE, quota: false, ...server.options }, { [STORAGE_KEY]: { ...storedState(), account } })
    await settle(context)
    const askedBefore = addressesAsked().length

    const answer = (await context.handlers.openSubscriptions(undefined as never)) as Report | null
    expect(answer).toBeNull()
    expect(reports(context)).toEqual([])
    // The browser was asked for the page alone: one call more, with its address.
    expect(addressesAsked().slice(askedBefore)).toEqual([PAGE])
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("when the folder comes from the option folderId, the list of the subscriptions is opened", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false, ...server.options })
    await settle(context)
    const askedBefore = addressesAsked().length

    await context.handlers.openSubscriptions(undefined as never)
    expect(addressesAsked().slice(askedBefore)).toEqual([SUBSCRIPTIONS_URL])
  })

  test.skipIf(!POSIX)("when no browser can be opened, the report says so and names the page", async () => {
    const server = signInServer({}, "none")
    // The record of the sign-in names no account: the plugin looks for it in the subscriptions, and finds the one of the fixture.
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false, ...server.options }, { [STORAGE_KEY]: storedState() })
    await settle(context)

    const answer = (await context.handlers.openSubscriptions(undefined as never)) as Report
    expect(answer.variant).toBe("error")
    expect(answer.text).toContain("https://aistudio.yandex.ru/manage/folders/b1gfixtures000000000/subscriptions/assfixturesubscription")
    expect(reports(context)).toEqual([])
  })
})

/**
 * The account of the token decides what the plugin works with: the folder of
 * the subscriptions, the models of that folder and the quota. So a token
 * made another way is not taken, and a token that may belong to another
 * account makes the plugin ask again.
 */
describe("the account of the token", () => {
  /**
   * Two accounts: AI Studio answers with the folder of the account of the token
   * that asks. The names are those of the fake sign-in server (see
   * `test/helpers/fake-oauth.ts`). The first account gives no refresh token:
   * every sign-in of it goes through the browser, so `/yc-auth` can sign in
   * as another account.
   */
  const ACCOUNTS = { one: "without-refresh@example.com", two: "with-refresh@example.com" }
  /** Invented tokens for the saved records of the two accounts; a sign-in through the browser gets the tokens of the fake server. */
  const ONE = "t0ken-account-one-0123456789"
  const TWO = "t0ken-account-two-0123456789"
  /** The account a token belongs to, `one` or `two`: the fake sign-in server knows its own tokens; an invented one names it. */
  const accountOfToken = (token: string) => {
    const issued = signIn?.accountOf(token)
    if (issued !== undefined) return issued === ACCOUNTS.one ? "one" : "two"
    return token.includes("account-two") ? "two" : "one"
  }
  const accountOf = (call: HttpCall) => accountOfToken(call.headers.authorization?.replace(/^Bearer /, "") ?? "")
  /** The saved sign-in of an account, as the plugin keeps it since the sign-in ends with the account: the token and the folder of its subscription. */
  const saved = (token: string) => {
    const name = accountOfToken(token)
    return { ...storedState(token), account: { folderId: `folder-${name}`, subscription: { id: `sub-${name}`, folder_id: `folder-${name}` } } }
  }
  const subscriptionsOfTheAccount = () => {
    overrides["/subscriptions"] = (call) => ({
      body: { subscriptions: [{ id: `sub-${accountOf(call)}`, folder_id: `folder-${accountOf(call)}` }] },
    })
  }

  test.skipIf(!POSIX)("a record of the version that signed in through `yc` is taken like any other: the plugin works with its token and signs in for nothing", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options }, { [STORAGE_KEY]: storedState(STORED, "yc") })
    // The provider is registered with the token of that record, and the token is used.
    expect(context.providerAdds[0].info.settings!.apiKey).toBe(STORED)
    await settle(context)
    expect(http.calls.some((call) => call.headers.authorization?.includes(STORED))).toBe(true)
    expect(context.emitted.filter((e) => e.name.startsWith("auth."))).toEqual([])
    expect(browserOpens()).toBe(0)
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("when the token of a record of the version that signed in through `yc` ends, the plugin signs in through the browser, as for any account without a refresh token", async () => {
    const server = signInServer()
    // The token of that version has ended, and no refresh token was ever saved: the sign-in needs the browser.
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options }, { [STORAGE_KEY]: { ...storedState(STORED, "yc"), expiresAt: Date.now() - 1 } })
    await signedInAndSettled(context)

    expect(browserOpens()).toBe(1)
    expect(savedToken(context)).not.toBe(STORED)
    // The record of the new sign-in names no way.
    expect(context.storage.get(STORAGE_KEY)).not.toHaveProperty("method")
    expect(context.contractViolations).toEqual([])
  })

  test("the marks that the version that signed in through `yc` left before the start are of no consequence: the token works, and the count of browser sign-ins of another process is dropped", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER },
      {
        [STORAGE_KEY]: storedState(),
        "signed-out": { at: Date.now() - 60_000, method: "yc" },
        "failed-sign-in": { at: Date.now() - 60_000, browser: true, browserSignIns: 3, pid: process.pid + 1, method: "yc" },
      },
    )
    await settle(context)
    // A sign-out made before this window started is not its sign-out.
    expect(settings(context).apiKey).toBe(STORED)
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "valid" })
    // The count belongs to a process that is over: it is removed at the start, and nothing is counted.
    expect(context.storage.has("failed-sign-in")).toBe(false)
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).token.browserSignIns).toBe(0)
    expect(context.contractViolations).toEqual([])
  })

  test("a record that names the OAuth sign-in, as the version before this one saved it, is taken", async () => {
    const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: storedState(STORED, "oauth") })
    await settle(context)
    expect(settings(context).apiKey).toBe(STORED)
    // The folder came with the account of the record: nothing was asked, and no sign-in was made.
    expect(http.calls.some((call) => call.url.endsWith("/subscriptions"))).toBe(false)
    expect(context.emitted.filter((e) => e.name.startsWith("auth."))).toEqual([])
  })

  test.skipIf(!POSIX)("another token may be another account: the folder is asked for again, and the models, the header and the quota follow", async () => {
    subscriptionsOfTheAccount()
    // The browser chooses the account on the page of the sign-in server, the way a person does.
    const server = signInServer({ login: "page" })
    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.one
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // `/yc-auth` with another account: the browser chooses it.
    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.two
    await context.commands.get("yc-auth")!()
    await settle(context)

    // The subscriptions were asked with each token once, and everything of the folder follows.
    const askedWith = (path: string) =>
      studioCalls().filter((call) => call.url.endsWith(path)).map((call) => call.headers.authorization?.replace(/^Bearer /, ""))
    const one = askedWith("/subscriptions")[0]
    const two = askedWith("/subscriptions")[1]
    expect(askedWith("/subscriptions")).toHaveLength(2)
    expect(accountOfToken(one!)).toBe("one")
    expect(accountOfToken(two!)).toBe("two")
    expect(askedWith("/api/codex/usage")).toEqual([one, two])
    // The tokens of the two accounts are the tokens of the browser sign-ins, and they are different.
    expect(one).not.toBe(two)
    // The listing takes the folder in `x-folder-id` (see `fetchCodexModels`).
    expect(http.calls.filter((call) => call.url.endsWith("/models-codex")).map((call) => call.headers["x-folder-id"])).toEqual([
      "folder-one",
      "folder-two",
    ])
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-two" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.subscription.folder).toEqual({ id: "folder-two", source: "subscriptions" })
    expect(report.subscription.selected).toMatchObject({ id: "sub-two", folder_id: "folder-two" })
  })

  test.skipIf(!POSIX)("the token of the previous account stays in use while the subscriptions do not answer for the token /yc-auth brought: the sign-in asks again", async () => {
    let answering = true
    overrides["/subscriptions"] = (call) =>
      accountOf(call) === "two" && !answering
        ? { status: 500 }
        : { body: { subscriptions: [{ id: "sub", folder_id: `folder-${accountOf(call)}` }] } }
    const server = signInServer({ login: "page" })
    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.one
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })
    const one = settings(context).apiKey

    // `/yc-auth` with another account, and the subscriptions do not answer for it: the token in use is not replaced yet, and the window of the sign-in says what is asked again.
    answering = false
    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.two
    const forced = context.commands.get("yc-auth")!()
    await until("the request asked again", () => studioCalls().filter((c) => c.url.endsWith("/subscriptions")).length === 2)
    const stageOf = (step: string) => context.emitted.find((e) => e.name === "auth.stage" && (e.payload as { stage: string }).stage === step)!.payload
    expect(stageOf("retry")).toMatchObject({ stage: "retry", reason: expect.stringContaining("subscriptions did not answer") })
    expect(settings(context).apiKey).toBe(one)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // The subscriptions answer: the sign-in ends with the token of that account and its folder.
    answering = true
    await forced
    await settle(context)
    expect(settings(context).apiKey).not.toBe(one)
    expect(accountOfToken(settings(context).apiKey)).toBe("two")
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-two" })
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: { folderId: "folder-two" } })
  })

  test.skipIf(!POSIX)("a token of /yc-auth whose account has no subscription with a folder is not taken: the command says so, and the previous account goes on working", async () => {
    overrides["/subscriptions"] = (call) => ({
      body: { subscriptions: accountOf(call) === "two" ? [] : [{ id: "sub", folder_id: "folder-one" }] },
    })
    const server = signInServer({ login: "page" })
    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.one
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    const modelsBefore = lastProvider(context).models.map((m) => String(m.id))
    expect(modelsBefore.length).toBeGreaterThan(0)
    const one = settings(context).apiKey

    process.env.FAKE_BROWSER_ACCOUNT = ACCOUNTS.two
    await context.commands.get("yc-auth")!()
    expect(reports(context, "error")).toEqual([expect.stringContaining("account has no subscription with a folder")])
    await settle(context)
    // The token was not saved, and the models are those of the folder that stays in use.
    expect(savedToken(context)).toBe(one)
    expect(settings(context).apiKey).toBe(one)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })
    expect(lastProvider(context).models.map((m) => String(m.id))).toEqual(modelsBefore)
  })

  test("a token that another copy of the plugin made is followed as well, with the account it was saved with: the subscriptions are not asked", async () => {
    // This copy has the token of the first account, which is about to end (`safetyMs: 0`), and no browser to sign in with: the periodic check then takes the token that is in the storage, as another copy made it.
    const context = await start(
      { baseURL: BASE, safetyMs: 0, refreshIntervalMs: 100 },
      { [STORAGE_KEY]: { ...saved(ONE), expiresAt: Date.now() + 2_500 } },
    )
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // Another copy signed in with the second account: the token is saved with the account of it.
    context.storage.set(STORAGE_KEY, saved(TWO))
    await until("the folder of the other account", () => settings(context).headers?.["OpenAI-Project"] === "folder-two")
    expect(settings(context).apiKey).toBe(TWO)
    expect(askedSubscriptionsWith()).toEqual([])
  })

  /** The event of the contract as another copy of the plugin sends it: the bus of OpenCode gives it its full name. */
  const changedElsewhere = (context: FakeContext) =>
    context.send("rpc.yandex-ai-studio.yandex-auth.changed", { type: "rpc.yandex-ai-studio.yandex-auth.changed", data: {} })

  const askedSubscriptionsWith = () => http.calls.filter((call) => call.url.endsWith("/subscriptions")).map((call) => call.headers.authorization)

  test("the account found for a token is kept with it: a copy that starts later takes both from the storage and asks nothing", async () => {
    // This copy has the token saved and no browser to sign in with.
    const first = await start({ baseURL: BASE }, { [STORAGE_KEY]: saved(ONE) })
    await settle(first)
    expect(settings(first).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // A copy that starts later, like a window opened after this one: the same storage.
    const later = await start({ baseURL: BASE }, first.storage)
    await settle(later)
    expect(settings(later).headers).toEqual({ "OpenAI-Project": "folder-one" })
    // The subscriptions were asked by neither copy: the account is part of the record of the token.
    expect(askedSubscriptionsWith()).toEqual([])
    expect(later.storage.get(STORAGE_KEY)).toMatchObject({ token: ONE, account: { folderId: "folder-one" } })
    // The window of /yc-debug knows the subscription as well as the copy that signed in did.
    const report = (await later.handlers.debug(undefined as never)) as DebugReport
    expect(report.subscription.folder).toEqual({ id: "folder-one", source: "subscriptions" })
    expect(report.subscription.selected).toMatchObject({ id: "sub-one", folder_id: "folder-one" })
  })

  test.skipIf(!POSIX)("a token that replaces another one without the browser keeps the folder: the subscriptions are not asked again for it", async () => {
    subscriptionsOfTheAccount()
    // The access token lives a moment only, and the account gives a refresh token: the periodic check asks for another one with it.
    const server = signInServer({ account: ACCOUNTS.two })
    const context = await start({ baseURL: BASE, ...server.options, tokenTtlMs: 60, safetyMs: 0, refreshIntervalMs: 20 })
    await signedInAndSettled(context)
    expect(askedSubscriptionsWith()).toHaveLength(1)
    const first = settings(context).apiKey

    // The fake server gives another access token of the same account: the folder stays, and the browser is not asked for again.
    await until("the new token", () => settings(context).apiKey !== first)
    await settle(context)
    expect(browserOpens()).toBe(1)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-two" })
    expect(askedSubscriptionsWith()).toHaveLength(1)
    // The account is kept for the new token as well: its record has it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: { folderId: "folder-two" } })
  }, 20_000)

  test("the event of the contract makes this copy read the shared sign-in at once: the token and the folder of another account", async () => {
    subscriptionsOfTheAccount()
    // This window has the token of the first account and no browser to sign in with: nothing can be asked here.
    const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: saved(ONE) })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })
    // The plugin subscribes to its own event under the name the bus of OpenCode gives it.
    expect(context.subscriptions).toContainEqual(["rpc.yandex-ai-studio.yandex-auth.changed"])

    // Another copy of the plugin saved the token of the second account and sent the event.
    context.storage.set(STORAGE_KEY, saved(TWO))
    changedElsewhere(context)
    await until("the folder of the other account", () => settings(context).headers?.["OpenAI-Project"] === "folder-two")
    expect(settings(context).apiKey).toBe(TWO)
    // The account came with the token: the subscriptions were not asked.
    expect(askedSubscriptionsWith()).toEqual([])
    // Nothing was announced: the window could work before and goes on working.
    expect(context.emitted.filter((e) => e.name.startsWith("auth."))).toEqual([])
  })

  test("the event of the contract makes this copy take a sign-out of another copy at once: the token is forgotten, and the user is told once", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(settings(context).apiKey).toBe(STORED)

    // Another copy of the plugin signed out: its mark is in the storage, the token is gone, and the event was sent.
    context.storage.delete(STORAGE_KEY)
    context.storage.set("signed-out", { at: Date.now() })
    const askedBefore = http.calls.length
    changedElsewhere(context)
    await until("the sign-out taken into account", () => settings(context).apiKey === "PENDING-YC-LOGIN")
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out" })
    expect(reports(context, "info")).toEqual(["Signed out of Yandex AI Studio in another window of OpenCode. To sign in run /yc-auth."])
    // Nothing was asked with the token that is revoked.
    expect(http.calls.slice(askedBefore).filter((call) => call.headers.authorization?.includes(STORED))).toEqual([])

    // The same event again has nothing new to tell.
    changedElsewhere(context)
    await sleep(50)
    expect(reports(context, "info")).toHaveLength(1)
  })

  test("a copy that changes the shared sign-in tells the others once per change, and a change that comes during a check brings one more", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const apiKey = () => settings(context).apiKey

    // The copy learns of a change while its check still asks for the folder: the second change is not lost.
    context.storage.set(STORAGE_KEY, saved(TWO))
    changedElsewhere(context)
    context.storage.set(STORAGE_KEY, saved(ONE))
    changedElsewhere(context)
    await until("the token of the last change", () => apiKey() === ONE)
  })

  test.skipIf(!POSIX)("a copy that saves the token, or forgets it, sends the event of the contract: it carries nothing", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    const told = () => context.emitted.filter((e) => e.name === "yandex-auth.changed")
    // The sign-in saved its token.
    expect(told().length).toBeGreaterThan(0)
    // The event carries nothing: every copy reads the storage by itself.
    expect(told().every((e) => e.payload !== null && typeof e.payload === "object" && Object.keys(e.payload).length === 0)).toBe(true)

    await context.commands.get("yc-signout")!()
    await settle(context)
    expect(told().length).toBeGreaterThan(1)
    expect(context.contractViolations).toEqual([])
  })

  /** The catalog answers by the folder that asks: the first folder gets two models, the second one only the first of them. */
  const catalogByFolder = () => {
    const models = (fixture("models-codex.json") as { models: unknown[] }).models
    overrides["/models-codex"] = (call: HttpCall) => ({ body: { models: call.headers["x-folder-id"] === "folder-two" ? models.slice(0, 1) : models.slice(0, 2) } })
  }
  /** The sessions of this server of OpenCode, as the host lists them by two per page. */
  const sessionsOfTheFirstFolder = (): FakeSession[] => {
    const ours = (id: string, variant?: string) => ({ providerID: "yandex-ai-studio", id: `gpt://folder-one/${id}/latest`, ...(variant ? { variant } : {}) })
    return [
      { id: "ses-same", model: ours("aliceai-llm-flash", "high") },
      { id: "ses-gone", model: ours("deepseek-v4.1-flash") },
      // A model with that name, but of another provider.
      { id: "ses-other", model: { providerID: "another-studio", id: "gpt://folder-one/aliceai-llm-flash/latest" } },
      { id: "ses-none" },
      { id: "ses-old", model: ours("not-listed-any-more") },
    ]
  }
  const movedToTheSecondFolder = [
    { sessionID: "ses-same", model: { providerID: "yandex-ai-studio", id: "gpt://folder-two/aliceai-llm-flash/latest", variant: "high" } },
    { sessionID: "ses-gone", model: { providerID: "yandex-ai-studio", id: "gpt://folder-two/aliceai-llm-flash/latest" } },
    { sessionID: "ses-old", model: { providerID: "yandex-ai-studio", id: "gpt://folder-two/aliceai-llm-flash/latest" } },
  ]

  test("with the folder of another account the sessions of the provider go to its models: the same model by name, or the first model the provider offers", async () => {
    subscriptionsOfTheAccount()
    catalogByFolder()
    const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: saved(ONE) }, sessionsOfTheFirstFolder())
    context.pages.size = 2
    await settle(context)
    // The folder did not change: no session was touched.
    expect(context.modelSwitches).toEqual([])

    // Another account signed in: its folder has `aliceai-llm-flash` and has neither `deepseek-v4.1-flash` nor the model that is not listed.
    context.storage.set(STORAGE_KEY, saved(TWO))
    changedElsewhere(context)
    await until("the sessions of the models of the first folder moved", () => context.modelSwitches.length === movedToTheSecondFolder.length)
    expect(context.modelSwitches).toEqual(movedToTheSecondFolder)
    // The provider offers the models of the new folder.
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-two" })
  })

  test("a copy that starts after another account signed in moves the sessions too: the saved list was of the folder before", async () => {
    subscriptionsOfTheAccount()
    catalogByFolder()
    // The copy starts with what a run before the change left in the storage: the list of the first folder and the token of the second account.
    const savedListOfTheFirstFolder: Record<string, unknown> = {
      [INVENTORY_KEY]: {
        baseURL: BASE,
        providerID: "yandex-ai-studio",
        folderId: "folder-one",
        checkedAt: Date.now(),
        models: [{ id: "gpt://folder-one/aliceai-llm-flash/latest", modelID: "gpt://folder-one/aliceai-llm-flash/latest" }],
      },
    }
    const context = await start(
      { baseURL: BASE },
      { ...savedListOfTheFirstFolder, [STORAGE_KEY]: saved(TWO) },
      sessionsOfTheFirstFolder(),
    )
    context.pages.size = 2
    await until("the sessions of the models of the first folder moved", () => context.modelSwitches.length === movedToTheSecondFolder.length)
    expect(context.modelSwitches).toEqual(movedToTheSecondFolder)
  })

  test("after the folder changed the model of new sessions is the model the newest session was moved to, not the one the plugin prefers", async () => {
    subscriptionsOfTheAccount()
    // The newest session is the one the user chose GLM in; the older one runs on the model the plugin prefers.
    const glm = (folder: string) => `gpt://${folder}/glm-5.4/latest`
    const deepseek = (folder: string) => `gpt://${folder}/deepseek-v4.1-flash/latest`
    const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: saved(ONE) }, [
      { id: "ses-glm", model: { providerID: "yandex-ai-studio", id: glm("folder-one") } },
      { id: "ses-deepseek", model: { providerID: "yandex-ai-studio", id: deepseek("folder-one") } },
    ])
    await settle(context)
    // The choice of the user is the model of the agents, not the preferred model.
    expect(agentModels(context)).toEqual([glm("folder-one"), glm("folder-one"), undefined, undefined])
    expect((await context.handlers.debug(undefined as never) as DebugReport).models.defaultModel).toBe(glm("folder-one"))

    // The folder changed: the sessions were moved to the models of the new folder, and the model of new sessions follows.
    context.storage.set(STORAGE_KEY, saved(TWO))
    changedElsewhere(context)
    await until("the sessions were moved", () => context.modelSwitches.length === 2)
    await until("the model of the agents follows", () => agentModels(context)[0] === glm("folder-two"))
    expect(agentModels(context)).toEqual([glm("folder-two"), glm("folder-two"), undefined, undefined])
    expect(context.defaultModel()).toEqual({ providerID: "yandex-ai-studio", modelID: glm("folder-two") })
    expect((await context.handlers.debug(undefined as never) as DebugReport).models.defaultModel).toBe(glm("folder-two"))
    expect(context.contractViolations).toEqual([])
  }, 20_000)

  test.skipIf(!POSIX)("the window of /yc-debug shows the refresh token as the storage holds it now, whatever copy of the plugin saved it", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    const shown = async () => (await context.handlers.debug(undefined as never) as DebugReport).token.refresh
    // The sign-in of this copy saved a refresh token.
    expect(await shown()).toBe("present")

    // Another copy signed in to a federation that gives no refresh token: its record of the storage says so.
    context.storage.set("oauth-sign-in", {})
    expect(await shown()).toBe("none")
    // Another copy saved a refresh token again.
    context.storage.set("oauth-sign-in", { refreshToken: "t0ken-refresh-0123456789", refreshedAt: Date.now() })
    expect(await shown()).toBe("present")
  })

  test("the two-minute check takes the token another window made, and the folder follows it", async () => {
    subscriptionsOfTheAccount()
    // This window has the token of the first account and no browser to sign in with: nothing can be asked here.
    const { context, tick } = await startedWithWindowTick({ baseURL: BASE }, { [STORAGE_KEY]: saved(ONE) })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // Another window signed in with the second account meanwhile.
    context.storage.set(STORAGE_KEY, saved(TWO))
    tick()
    await until("the folder of the other account", () => settings(context).headers?.["OpenAI-Project"] === "folder-two")
    expect(settings(context).apiKey).toBe(TWO)
    // The account came with the token: the subscriptions were not asked.
    expect(askedSubscriptionsWith()).toEqual([])
    // Nothing was announced: the window could work before and goes on working.
    expect(context.emitted.filter((e) => e.name.startsWith("auth."))).toEqual([])
  })

  test("the two-minute check learns of a sign-out in another window: the token is forgotten, and the user is told once", async () => {
    const { context, tick } = await startedWithWindowTick({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(settings(context).apiKey).toBe(STORED)

    // Another window signed out: its mark is in the storage, and the token is gone.
    context.storage.delete(STORAGE_KEY)
    context.storage.set("signed-out", { at: Date.now() })
    const askedBefore = http.calls.length
    tick()
    await until("the sign-out taken into account", () => settings(context).apiKey === "PENDING-YC-LOGIN")
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out" })
    expect(reports(context, "info")).toEqual(["Signed out of Yandex AI Studio in another window of OpenCode. To sign in run /yc-auth."])
    // Nothing was asked with the token that is revoked.
    expect(http.calls.slice(askedBefore).filter((call) => call.headers.authorization?.includes(STORED))).toEqual([])

    // The next check has nothing new to tell.
    tick()
    await sleep(50)
    expect(reports(context, "info")).toHaveLength(1)
  })

  test.skipIf(!POSIX)("/yc-signout forgets the folder of the subscriptions and the quota; the models of that folder stay offered; the revoked token is not used any more", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    // The folder came from the subscription of the account, and its quota is known.
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    // The token is saved with the account of it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: { folderId: FOLDER } })
    expect(await context.handlers.usage(undefined as never)).toMatchObject({ planType: "enterprise" })
    const modelsBefore = lastProvider(context).models.map((m) => String(m.id))

    await context.commands.get("yc-signout")!()
    await settle(context)

    expect(settings(context).headers).toBeUndefined()
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    expect(await context.handlers.usage(undefined as never)).toBeNull()
    // Nothing of the account stays in the storage: the record of the token is gone.
    expect(context.storage.has(STORAGE_KEY)).toBe(false)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.subscription).toEqual({ folder: null })
    // The models of the folder stay offered: without the model of the session
    // OpenCode accepts no command in it, not even `/yc-auth`.
    expect(lastProvider(context).models.map((m) => String(m.id))).toEqual(modelsBefore)

    // The next sign-in brings the folder back, with the same models.
    await context.commands.get("yc-auth")!()
    await until("the folder again", () => settings(context).headers?.["OpenAI-Project"] === FOLDER)
    expect(lastProvider(context).models.map((m) => String(m.id))).toEqual(modelsBefore)
  })
})

describe("the refreshUsage method", () => {
  /** Asks for the usage right now over the given answer of the API. */
  async function refreshed(answer: Reply): Promise<UsageRefresh> {
    overrides["/api/codex/usage"] = () => answer
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, modelsCatalog: false },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const callsBefore = http.calls.length
    const result = (await context.handlers.refreshUsage(undefined as never)) as UsageRefresh
    expect(context.contractViolations).toEqual([])
    // The snapshot is cached for a minute; the method fetches a fresh one anyway.
    expect(http.calls.length).toBe(callsBefore + 1)
    return result
  }

  test("returns both windows, the plan and when the snapshot was taken", async () => {
    const result = await refreshed(usageOverride())
    expect(result.error).toBeNull()
    if (result.usage === null) throw new Error("the usage is missing")
    expect(result.usage).toMatchObject({
      planType: "enterprise",
      primaryPercent: 10,
      secondaryPercent: 20,
      limitReached: false,
    })
    expect(Date.now() - result.usage.checkedAt).toBeLessThan(MINUTE_MS)
  })

  test("an exhausted limit comes as it is", async () => {
    const { usage } = await refreshed({
      body: {
        plan_type: "pro",
        rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, reset_after_seconds: 30 } },
      },
    })
    expect(usage).toMatchObject({ planType: "pro", primaryPercent: 100, limitReached: true })
  })

  test("names the failure of the API", async () => {
    const result = await refreshed({ status: 500, body: "boom" })
    expect(result.usage).toBeNull()
    expect(result.error).toContain("Could not get the usage data")
    expect(result.error).toContain("HTTP 500")
  })

  test("says why there is no snapshot, and the command lives in the interface part only", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, quota: false, modelsCatalog: false },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const result = (await context.handlers.refreshUsage(undefined as never)) as UsageRefresh
    expect(result).toEqual({ usage: null, error: "Could not get the usage data: the quota is switched off: the option quota of the plugin is false" })
    expect(context.contractViolations).toEqual([])
    // The window of /yc-usage is drawn by the interface part; outside it the command has nothing to show.
    expect(context.commands.has("yc-usage")).toBe(false)
    expect(context.commands.has("yc-auth")).toBe(true)
  })
})

describe("a newer version of the plugin", () => {
  const PACKAGE = "opencode-yandex-ai-studio"
  /** How OpenCode lists a plugin installed as a package. */
  type PackageSource = Extract<FakeListedPlugin["source"], { type: "package" }>
  /** The plugin in the list of OpenCode as a package, with the marks OpenCode gives it. */
  const asPackage = (marks: Partial<PackageSource> = {}): PackageSource => ({ type: "package", target: PACKAGE, version: "0.0.1", ...marks })
  /** What the plugin knows about a newer version of itself, as `status` answers it. */
  const known = async (context: FakeContext) => (await context.handlers.status(undefined as never) as { plugin: unknown }).plugin
  /** The events `update.changed` the plugin has sent so far. */
  const told = (context: FakeContext) => context.emitted.filter((event) => event.name === "update.changed")
  /** Waits until the plugin has told of the state of the update `count` times. */
  async function toldTimes(context: FakeContext, count: number) {
    for (let i = 0; i < 200 && told(context).length < count; i++) await Bun.sleep(5)
    expect(told(context)).toHaveLength(count)
  }

  test("loaded from a directory, as the tests load it: nothing to update; the answer names the directory, the report the version of this copy", async () => {
    const context = await start({})
    expect(await known(context)).toEqual(LOCAL_UPDATE)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.plugin).toEqual({ version: PLUGIN_VERSION, update: LOCAL_UPDATE })
    // The state is read at the start, and the first read is told like any other: an interface part that asked for the state before
    // a read that found another one must learn of it, and the first read may be the one that found it (PR #92, the review).
    await toldTimes(context, 1)
    expect(context.contractViolations).toEqual([])
  })

  test("listed as a package, the answer follows the marks of OpenCode: nothing newer, a newer version in npm, one being installed", async () => {
    const context = await start({})
    const entry = context.listed[0]!
    entry.source = asPackage()
    expect(await known(context)).toEqual({ state: "current", version: "0.0.1", target: PACKAGE })
    // The version may be unknown to OpenCode: the package is named alone.
    entry.source = { type: "package", target: PACKAGE }
    expect(await known(context)).toEqual({ state: "current", target: PACKAGE })
    entry.source = asPackage({ outdated: true })
    expect(await known(context)).toEqual({ state: "available", version: "0.0.1", target: PACKAGE })
    entry.source = asPackage({ outdated: true, updating: true })
    expect(await known(context)).toEqual({ state: "updating", version: "0.0.1", target: PACKAGE })
    // The report of `debug` says the same.
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).plugin.update).toEqual({ state: "updating", version: "0.0.1", target: PACKAGE })
  })

  test("a plugin OpenCode does not list, or lists neither as a package nor as a directory, is unknown", async () => {
    const context = await start({})
    context.listed[0]!.source = { type: "sdk" }
    expect(await known(context)).toEqual({ state: "unknown" })
    context.listed.splice(0, context.listed.length)
    expect(await known(context)).toEqual({ state: "unknown" })
  })

  test("the event `plugin.updated` of the bus makes the plugin read the list anew, and `update.changed` is sent once per change", async () => {
    const context = await start({})
    // The plugin subscribes to the event of OpenCode alone, next to its own events of the sign-in.
    expect(context.subscriptions).toContainEqual(["plugin.updated"])
    // The first read (the plugin from the directory) was told once.
    await toldTimes(context, 1)

    // OpenCode finished its check and found a newer version.
    context.listed[0]!.source = asPackage({ outdated: true })
    context.send("plugin.updated")
    await toldTimes(context, 2)
    expect(told(context)).toEqual([
      { name: "update.changed", payload: {} },
      { name: "update.changed", payload: {} },
    ])
    // The event carries nothing: the interface part asks for the state itself.
    expect(await known(context)).toEqual({ state: "available", version: "0.0.1", target: PACKAGE })

    // The same list again: nothing changed, nothing is told.
    context.send("plugin.updated")
    await Bun.sleep(20)
    expect(told(context)).toHaveLength(2)

    // The newer version is being installed: told. Installed and loaded — told again, with the new version.
    context.listed[0]!.source = asPackage({ version: "0.0.2", outdated: true, updating: true })
    context.send("plugin.updated")
    await toldTimes(context, 3)
    context.listed[0]!.source = asPackage({ version: "0.0.2" })
    context.send("plugin.updated")
    await toldTimes(context, 4)
    expect(await known(context)).toEqual({ state: "current", version: "0.0.2", target: PACKAGE })

    // Every change is a line of the log with the state.
    await untilPluginLog("info", "the state of the update of the plugin")
    const log = (await pluginLog()).info.filter((line) => line.includes("the state of the update of the plugin"))
    expect(log.map((line) => line.match(/state=(\w+)/)?.[1])).toEqual(["local", "available", "updating", "current"])
    expect(context.contractViolations).toEqual([])
  })

  test("the timer of two minutes reads the list anew too, should the event of OpenCode have been missed", async () => {
    const { context, tick } = await startedWithWindowTick({})
    context.listed[0]!.source = asPackage({ outdated: true })
    tick()
    // The first read was told once; the timer found the newer version and told of it.
    await toldTimes(context, 2)
  })

  test("with the option `updateCheck` off nothing is read and nothing is told", async () => {
    const context = await start({ updateCheck: false })
    context.listed[0]!.source = asPackage({ outdated: true })
    expect(await known(context)).toEqual({ state: "disabled" })
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).plugin).toEqual({
      version: PLUGIN_VERSION,
      update: { state: "disabled" },
    })
    // The list is not even looked at: a plugin OpenCode does not list would be unknown.
    context.listed.splice(0, context.listed.length)
    expect(await known(context)).toEqual({ state: "disabled" })
    context.send("plugin.updated")
    await Bun.sleep(20)
    expect(told(context)).toEqual([])
    // The option is one the version reads: it is not among the ignored keys.
    expect((await context.handlers.debug(undefined as never)) as DebugReport).not.toHaveProperty("unknownOptions")
  })
})

describe("the debug method", () => {
  test("returns the options, the folder and its source, the token state, the models and the usage", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])

    // The options as they were passed, including the one the harness adds (Yandex Cloud switched off), and nothing derived from them.
    expect(report.options).toEqual({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: null })
    expect(report.subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
    expect(Object.keys(report)).toEqual(["options", "subscription", "token", "models", "usage", "plugin", "log"])
    // The log of the plugin: the file of the tests, and the default level.
    expect(report.log).toEqual({ file: logFile(), level: "INFO" })

    // The token is reported by its beginning and length only, never in full.
    const status = (await context.handlers.status(undefined as never)) as { state: string; expiresAt?: number }
    expect(report.token.state).toBe(status.state as DebugReport["token"]["state"])
    expect(report.token.refreshing).toBe(false)
    expect(report.token.expiresAt).toBe(status.expiresAt)
    expect(report.token.preview).toBe(`${STORED.slice(0, 6)}…(${STORED.length})`)
    expect(JSON.stringify(report)).not.toContain(STORED)

    // The numbers agree with the provider and with the usage method.
    expect(report.models).toEqual({
      total: lastProvider(context).models.length,
      configured: 0,
      remote: lastProvider(context).models.length,
      fromSavedList: false,
      remoteCheckedAt: expect.any(Number),
      // The model of new sessions: the one of the preferred family of the list the provider offers.
      defaultModel: String(lastProvider(context).models.find((model) => String(model.id).includes("deepseek-v4.1"))?.id),
    })
    expect(report.usage).toEqual((await context.handlers.usage(undefined as never)) as DebugReport["usage"])
  })

  test("gives the model of the plugin to the agents without a model of their own: the model of new sessions", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const provider = lastProvider(context)
    const preferred = String(provider.models.find((model) => String(model.id).includes("deepseek-v4.1"))?.id)

    // The agents the user starts sessions with get the model; a subagent and a hidden agent are left alone.
    expect(context.agents.map((agent) => [agent.id, agent.model?.id])).toEqual([
      ["build", preferred],
      ["plan", preferred],
      ["general", undefined],
      ["title", undefined],
    ])
    // The default of the server is the same model, and the window of `/yc-debug` names it.
    expect(context.defaultModel()).toEqual({ providerID: String(provider.info.id), modelID: preferred })
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).models.defaultModel).toBe(preferred)
    expect(context.contractViolations).toEqual([])
  })

  test("with the option defaultModel off the agents get no model and the default of the server is not set; the report names the reason", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, defaultModel: false }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    // The models are offered all the same — for the sessions that name them; only the model of new sessions is not given.
    expect(lastProvider(context).models.length).toBeGreaterThan(0)
    expect(agentModels(context)).toEqual([undefined, undefined, undefined, undefined])
    expect(context.defaultModel()).toBeUndefined()
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    // The option stands among the options, and the model of new sessions is absent with its reason in its place.
    expect(report.options).toMatchObject({ defaultModel: false })
    expect(report.models).not.toHaveProperty("defaultModel")
    expect(report.models.defaultModelError).toBe("the model of new sessions is switched off: the option defaultModel of the plugin is false")
    expect(context.contractViolations).toEqual([])
  })

  test("an agent with a model of its own, as the config names it, keeps it", async () => {
    const context = fakeContext({ yandexCloudEndpoint: null, baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    context.setAgentModel("plan", { providerID: "opencode", id: "big-pickle" })
    cleanups.push(await startPlugin(plugin, context))
    await settle(context)

    const agent = (id: string) => context.agents.find((candidate) => candidate.id === id)
    expect(agent("plan")?.model).toEqual({ providerID: "opencode", id: "big-pickle" })
    expect(agent("build")?.model?.id).toContain("deepseek-v4.1")
  })

  test("the keys that are not options of this version are kept apart from the options and named once in the log", async () => {
    const context = await start(
      // The options of the version that signed in through `yc`, an option this plugin never had, and one set to nothing.
      {
        baseURL: BASE,
        folderId: FOLDER,
        authMethod: "oauth",
        ycBin: "yc",
        profile: "sandbox",
        quietTimeoutMs: 5_000,
        modelsEndpoint: null,
        modelPrefixes: {},
        providerName: undefined,
      },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])

    // Only the options this version reads; the others are named apart, sorted. A key set to nothing is nothing.
    expect(report.options).toEqual({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: null })
    expect(report.unknownOptions).toEqual(["authMethod", "modelPrefixes", "modelsEndpoint", "profile", "quietTimeoutMs", "ycBin"])
    // The log says it once, so that it is found without the window.
    const said = (await pluginLog()).warn.filter((line) => line.includes("does not read"))
    expect(said).toEqual([
      'message="options this version does not read" options="authMethod, modelPrefixes, modelsEndpoint, profile, quietTimeoutMs, ycBin"',
    ])
    // The plugin signed in with none of them: the token of the storage is the one it works with.
    expect(settings(context).apiKey).toBe(STORED)
  })

  test("the commands /yc-auth and /yc-signout are registered by the server", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, quota: false }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    expect(context.commands.get("yc-signout")).toBeDefined()
    expect(context.commands.get("yc-auth")).toBeDefined()
  })

  test.skipIf(!POSIX)("the sign-in goes through the browser, and the refresh token is kept", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options })
    await signedInAndSettled(context)

    expect(context.contractViolations).toEqual([])
    const log = await pluginLog()
    // The token comes from the sign-in server and is accepted by the services.
    const token = savedToken(context)!
    expect(server.fake.accepts(token)).toBe(true)
    expect(server.fake.requests.filter((request) => request.path === "/oauth/token")).toHaveLength(1)
    expect(context.storage.get("oauth-sign-in")).toMatchObject({ refreshToken: expect.any(String) })
    // The state and the window of `/yc-debug` name what the sign-in keeps.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "valid" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.token).toMatchObject({
      state: "valid",
      refresh: "present",
      refreshedAt: expect.any(Number),
      key: "present",
    })
    expect(report.token).not.toHaveProperty("method")
    expect(report.options).toMatchObject({ oauthBaseURL: server.fake.issuer, iamBaseURL: server.fake.iamBaseURL, oauthCallbackPort: 0 })
    // The window of the sign-in was announced before the browser signed in.
    expect(context.emitted.find((event) => event.name === "auth.stage")?.payload).toMatchObject({ stage: "browser" })
    // Nothing of the sign-in that is a secret is in the log.
    const saved = context.storage.get("oauth-sign-in") as { refreshToken: string }
    expect(JSON.stringify(log).includes(saved.refreshToken)).toBe(false)
    expect(JSON.stringify(log).includes(token)).toBe(false)
  })

  test.skipIf(!POSIX)("/yc-signout revokes the tokens, forgets the sign-in, and the plugin asks for no new one", async () => {
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options })
    await signedInAndSettled(context)
    const token = savedToken(context)!

    await context.commands.get("yc-signout")!()
    await settle(context)

    // The server revoked both tokens, and the plugin forgot the sign-in. The access
    // token was asked for afresh first (the one the plugin knew may have ended), so both are revoked.
    expect(server.fake.accepts(token)).toBe(false)
    expect(server.fake.requests.filter((request) => request.path === "/iam/v1/tokens:revoke")).toHaveLength(2)
    expect(server.fake.requests.filter((request) => request.path === "/iam/v1/refreshTokens:revoke")).toHaveLength(1)
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    expect(context.storage.get("oauth-sign-in")).toEqual({})
    expect(reports(context, "success")[0]).toContain("Signed out of Yandex AI Studio")
    // The token that was revoked is not sent any more, and the quota of the account is not shown.
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    expect(await context.handlers.usage(undefined as never)).toBeNull()
    // The state is `signed-out` and the window of `/yc-debug` shows nothing kept.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.token).toMatchObject({ state: "signed-out", refresh: "none", key: "not created yet" })
    // No browser opened by itself, and the key of the sign-in is gone.
    expect(server.fake.requests.filter((request) => request.path === "/oauth/authorize")).toHaveLength(1)
    expect(existsSync(dpopKeyFile())).toBe(false)
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("the user signed out"))).toHaveLength(1)
    expect(log.info.filter((line) => line.includes("oauth token revoked"))).toHaveLength(1)
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("the browser opens and nobody signs in: the sign-in ends with its timeout, and the reason names it", async () => {
    const server = signInServer()
    process.env.FAKE_BROWSER = "never"
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options, interactiveTimeoutMs: 200, autologin: false })
    await until("the failed attempt", () => context.emitted.some((event) => event.name === "auth.failed"))

    expect(context.contractViolations).toEqual([])
    const failed = context.emitted.find((event) => event.name === "auth.failed")!.payload as { reason: string; timedOut: boolean }
    expect(failed).toMatchObject({ timedOut: true, reason: expect.stringContaining("the browser sign-in was not completed within") })
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out" })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
  })

  test.skipIf(!POSIX)("names the folder found in the subscriptions, its source and the subscription itself", async () => {
    // The sign-in asks the subscriptions for the account of the token: the folder comes with the token.
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options })
    await signedInAndSettled(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])
    expect(report.subscription.folder).toEqual({ id: FOLDER, source: "subscriptions" })
    // The cloud of the folder is known without asking Yandex Cloud: the subscription names it. Its name is not.
    expect(report.subscription.cloudId).toBe(CLOUD_ID)
    expect(report.subscription).not.toHaveProperty("cloudName")
    // Every field of the answer, including the ones the plugin does not use.
    expect(report.subscription.selected).toEqual({
      id: "assfixturesubscription",
      cloud_id: "yc.fixtures.cloud",
      folder_id: FOLDER,
      organization_id: "yc.organization-manager.fixtures",
      created_at: "2026-01-01T00:00:00.000000Z",
      tariff_id: "assfixturestariff0000",
    })
  })

  describe("the choice of a folder", () => {
    /** An account with two subscriptions in two folders: the window of the sign-in offers both. */
    const TWO_FOLDERS = [
      { id: "sub-a", folder_id: "folder-a", cloud_id: "cloud-a" },
      { id: "sub-b", folder_id: "folder-b", cloud_id: "cloud-b" },
    ]
    const twoFolders = () => {
      overrides["/subscriptions"] = () => ({ body: { subscriptions: TWO_FOLDERS } })
    }
    const stagesOf = (context: FakeContext) => context.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)
    const stageIs = (context: FakeContext, stage: string) => until(`the stage ${stage}`, () => stagesOf(context).includes(stage))
    /** The event of the contract as another copy of the plugin sends it: the bus of OpenCode gives it its full name. */
    const changedElsewhere = (context: FakeContext) =>
      context.send("rpc.yandex-ai-studio.yandex-auth.changed", { type: "rpc.yandex-ai-studio.yandex-auth.changed", data: {} })
    /** Answers the stand-in for Yandex Cloud about the two folders and their clouds. */
    function cloudAnswers() {
      overrides["/endpoints"] = () => ({ body: { endpoints: [{ id: "resource-manager", address: CLOUD }] } })
      for (const name of ["a", "b"]) {
        overrides[`/resource-manager/v1/folders/folder-${name}`] = () => ({ body: { id: `folder-${name}`, name: `Folder ${name}`, cloud_id: `cloud-${name}` } })
        overrides[`/resource-manager/v1/clouds/cloud-${name}`] = () => ({ body: { id: `cloud-${name}`, name: `Cloud ${name}` } })
      }
    }

    test.skipIf(!POSIX)("an account with two folders: the window of the sign-in offers them until one is chosen, in whatever window, and the sign-in ends with it", async () => {
      twoFolders()
      const server = signInServer()
      const context = await start({ baseURL: BASE, ...server.options })
      await stageIs(context, "choose")
      // The window offers the folders with their ids and clouds; nothing is saved while the choice is waited for.
      expect(await context.handlers.stage(undefined as never)).toEqual({
        stage: "choose",
        folders: [
          { id: "folder-a", cloudId: "cloud-a" },
          { id: "folder-b", cloudId: "cloud-b" },
        ],
      })
      expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
      // The browser was open for this sign-in, so the state says that as long as the window of the sign-in is open.
      expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "interactive" })
      expect(context.contractViolations).toEqual([])

      // A folder the window does not offer is not taken, and the sign-in goes on waiting.
      expect(await context.handlers.choose({ folderId: "folder-x" } as never)).toEqual({ accepted: false, reason: "the folder is not among those the sign-in offers" })
      expect(context.storage.get(STORAGE_KEY)).toBeUndefined()

      // The choice, from whatever window of OpenCode.
      expect(await context.handlers.choose({ folderId: "folder-b" } as never)).toEqual({ accepted: true })
      await signedInAndSettled(context)
      expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-b" })
      // The sign-in is saved as one record: the token and the account with the chosen folder and its subscription.
      expect(context.storage.get(STORAGE_KEY)).toMatchObject({
        token: expect.stringMatching(/^t1\./),
        account: { folderId: "folder-b", subscription: { id: "sub-b", folder_id: "folder-b", cloud_id: "cloud-b" } },
      })
      // The models are those of the chosen folder.
      expect(lastProvider(context).models.map((m) => String(m.id))).toContain("gpt://folder-b/glm-5.4/latest")
      expect(stagesOf(context)).toEqual(["browser", "account", "choose", "closed"])
      expect(context.emitted.filter((e) => e.name === "auth.succeeded")).toHaveLength(1)
      expect(context.storage.get("folder-choice")).toBeUndefined()
      expect((await pluginLog()).info.join("\n")).toContain('message="the folder of the account is chosen" folder=folder-b')
    })

    test.skipIf(!POSIX)("the names of the folders and of their clouds come from Yandex Cloud, and the window offers them when they do; without an answer the ids stay", async () => {
      twoFolders()
      cloudAnswers()
      const server = signInServer()
      const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD, ...server.options })
      // The names came: the stage is written anew with them, and the window stays open.
      await until("the names", () => JSON.stringify(context.emitted.filter((e) => e.name === "auth.stage").at(-1)?.payload).includes("Folder a"))
      expect(await context.handlers.stage(undefined as never)).toEqual({
        stage: "choose",
        folders: [
          { id: "folder-a", cloudId: "cloud-a", name: "Folder a", cloudName: "Cloud a" },
          { id: "folder-b", cloudId: "cloud-b", name: "Folder b", cloudName: "Cloud b" },
        ],
      })
      // Both folders were asked of Resource Manager once, with the token of the account.
      const asked = http.calls.filter((call) => call.url.startsWith(`${CLOUD}/resource-manager/`)).map((call) => call.url)
      expect(asked.sort()).toEqual(
        [
          `${CLOUD}/resource-manager/v1/folders/folder-a`,
          `${CLOUD}/resource-manager/v1/folders/folder-b`,
          `${CLOUD}/resource-manager/v1/clouds/cloud-a`,
          `${CLOUD}/resource-manager/v1/clouds/cloud-b`,
        ].sort(),
      )
      await context.handlers.choose({ folderId: "folder-a" } as never)
      await signedInAndSettled(context)
      expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-a" })
      expect(context.contractViolations).toEqual([])
    })

    test.skipIf(!POSIX)("closing the window at the choice cancels the sign-in: no token is kept without its folder", async () => {
      twoFolders()
      const server = signInServer()
      const context = await start({ baseURL: BASE, ...server.options })
      await stageIs(context, "choose")

      expect(await context.handlers.close(undefined as never)).toEqual({ stage: "closed", cancelled: true })
      await until("the cancelled sign-in", () => context.emitted.some((e) => e.name === "auth.failed"))
      expect(context.emitted.find((e) => e.name === "auth.failed")!.payload).toMatchObject({ cancelled: true })
      expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
      expect(settings(context).headers).toBeUndefined()
      expect(stagesOf(context)).toEqual(["browser", "account", "choose", "closed"])
      // A choice that comes late is for nobody: the window offers nothing.
      expect(await context.handlers.choose({ folderId: "folder-a" } as never)).toEqual({ accepted: false, reason: "the sign-in is not choosing a folder any more" })
    })

    test.skipIf(!POSIX)("a choice left in the storage before the window opened is nobody's: the sign-in waits for one of its own", async () => {
      twoFolders()
      const server = signInServer()
      const context = await start({ baseURL: BASE, ...server.options }, { "folder-choice": { at: Date.now() - 60_000, folderId: "folder-b" } })
      await stageIs(context, "choose")
      // Longer than a look into the storage: the old choice is not taken.
      await sleep(700)
      expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
      expect(await context.handlers.choose({ folderId: "folder-a" } as never)).toEqual({ accepted: true })
      await signedInAndSettled(context)
      expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-a" })
    })

    test.skipIf(!POSIX)("the choice made in another copy of the plugin reaches the one whose sign-in waits: by the event at once", async () => {
      twoFolders()
      const server = signInServer()
      const leader = await start({ baseURL: BASE, ...server.options })
      await stageIs(leader, "choose")
      // A copy of another directory of the same server of OpenCode: the same storage, and no sign-in of its own.
      const other = await start({ baseURL: BASE, autologin: false }, leader.storage)
      expect(await other.handlers.choose({ folderId: "folder-b" } as never)).toEqual({ accepted: true })
      // The event of the contract, as the bus of OpenCode gives it to the copy that waits.
      leader.send("rpc.yandex-ai-studio.yandex-auth.changed", { type: "rpc.yandex-ai-studio.yandex-auth.changed", data: {} })
      await signedInAndSettled(leader)
      expect(settings(leader).headers).toEqual({ "OpenAI-Project": "folder-b" })
      expect(leader.storage.get(STORAGE_KEY)).toMatchObject({ account: { folderId: "folder-b" } })
    }, 15_000)

    describe("/yc-switch-folder", () => {
      /** The plugin with the token of an account whose two folders are asked for. */
      const signedInWithTwo = async (options: Record<string, unknown> = {}) => {
        twoFolders()
        const context = await start({ baseURL: BASE, ...options }, { [STORAGE_KEY]: storedState() })
        await settle(context)
        return context
      }

      test("the folders of the account are offered with the one the plugin works with marked; the ids come at once and the names from Yandex Cloud", async () => {
        cloudAnswers()
        const context = await signedInWithTwo({ yandexCloudEndpoint: CLOUD })
        expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
        // The plugin works with the folder of its record; the subscriptions name it among the others.
        overrides["/subscriptions"] = () => ({ body: { subscriptions: [...TWO_FOLDERS, { id: "sub-fixtures", folder_id: FOLDER, cloud_id: CLOUD_ID }] } })
        expect(await context.handlers.folders({} as never)).toEqual({
          folders: [
            { id: "folder-a", cloudId: "cloud-a", current: false },
            { id: "folder-b", cloudId: "cloud-b", current: false },
            { id: FOLDER, cloudId: CLOUD_ID, current: true },
          ],
        })
        // No name was asked for: nothing went to Yandex Cloud.
        expect(http.calls.some((call) => call.url.startsWith(CLOUD))).toBe(false)
        // The names come from Resource Manager, with the same order and the same mark — and the quota of every folder
        // with them: asked of AI Studio for each folder, with the folder in the header.
        const quota = (primaryPercent: number) => ({
          body: {
            plan_type: "enterprise",
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: { used_percent: primaryPercent, reset_after_seconds: 3_600 },
              secondary_window: { used_percent: 35, reset_after_seconds: 7_000 },
            },
          },
        })
        overrides["/api/codex/usage"] = (call) => (call.headers["x-folder-id"] === "folder-a" ? quota(9) : quota(85))
        const usageAsked = http.calls.length
        expect(await context.handlers.folders({ names: true } as never)).toEqual({
          folders: [
            { id: "folder-a", cloudId: "cloud-a", name: "Folder a", cloudName: "Cloud a", current: false, usage: { planType: "enterprise", primaryPercent: 9, secondaryPercent: 35, limitReached: false, resetAfterSeconds: 7_000 } },
            { id: "folder-b", cloudId: "cloud-b", name: "Folder b", cloudName: "Cloud b", current: false, usage: { planType: "enterprise", primaryPercent: 85, secondaryPercent: 35, limitReached: false, resetAfterSeconds: 7_000 } },
            { id: FOLDER, cloudId: CLOUD_ID, current: true, usage: { planType: "enterprise", primaryPercent: 85, secondaryPercent: 35, limitReached: false, resetAfterSeconds: 7_000 } },
          ],
        })
        // The quota was asked once per folder, with the folder in the header.
        expect(http.calls.slice(usageAsked).filter((call) => call.url.endsWith("/api/codex/usage")).map((call) => call.headers["x-folder-id"]).sort()).toEqual([FOLDER, "folder-a", "folder-b"].sort())
        // The subscriptions were asked once for both answers.
        expect(http.calls.filter((call) => call.url.endsWith("/subscriptions"))).toHaveLength(1)
        expect(context.contractViolations).toEqual([])
      })

      test("the quota that did not come is null, and the window shows nothing for it", async () => {
        cloudAnswers()
        overrides["/subscriptions"] = () => ({ body: { subscriptions: [...TWO_FOLDERS, { id: "sub-fixtures", folder_id: FOLDER, cloud_id: CLOUD_ID }] } })
        // The quota is refused for every folder: each has `null` instead of a quota.
        overrides["/api/codex/usage"] = () => ({ status: 500, body: "boom" })
        const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD }, { [STORAGE_KEY]: storedState() })
        await settle(context)
        const offered = (await context.handlers.folders({ names: true } as never)) as { folders: { id: string; usage: unknown }[] }
        expect(offered.folders.map((folder) => [folder.id, folder.usage])).toEqual([
          ["folder-a", null],
          ["folder-b", null],
          [FOLDER, null],
        ])
        expect(context.contractViolations).toEqual([])
      })

      test("a subscription without a folder is not offered, and several of one folder are one row", async () => {
        overrides["/subscriptions"] = () => ({
          body: { subscriptions: [{ id: "x", cloud_id: "cloud-x" }, TWO_FOLDERS[0]!, { id: "sub-a2", folder_id: "folder-a", cloud_id: "cloud-a" }] },
        })
        const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: storedState() })
        await settle(context)
        expect(await context.handlers.folders({} as never)).toEqual({
          folders: [{ id: "folder-a", cloudId: "cloud-a", current: false }],
        })
      })

      test("the chosen folder becomes the one the plugin works with: the models, the header and the quota follow, and the record of the token has it", async () => {
        const context = await signedInWithTwo()
        expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
        const usageAskedBefore = http.calls.filter((call) => call.url.endsWith("/api/codex/usage")).length

        expect(await context.handlers.chooseFolder({ folderId: "folder-b" } as never)).toEqual({
          text: "Yandex AI Studio now works with the folder folder-b (cloud-b).",
          variant: "success",
        })
        await settle(context)
        expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-b" })
        expect(lastProvider(context).models.map((m) => String(m.id))).toContain("gpt://folder-b/glm-5.4/latest")
        expect(lastProvider(context).models.map((m) => String(m.id)).some((id) => id.includes(`gpt://${FOLDER}/`))).toBe(false)
        expect(http.calls.filter((c) => c.url.endsWith("/models-codex")).at(-1)!.headers["x-folder-id"]).toBe("folder-b")
        // The record of the token is written as a whole with the chosen folder and its subscription.
        expect(context.storage.get(STORAGE_KEY)).toMatchObject({
          token: STORED,
          account: { folderId: "folder-b", subscription: { id: "sub-b", folder_id: "folder-b", cloud_id: "cloud-b" } },
        })
        // The quota is asked for again, and the subscriptions were asked once: the switch uses the list the window was given.
        expect(http.calls.filter((call) => call.url.endsWith("/subscriptions"))).toHaveLength(1)
        expect(http.calls.filter((call) => call.url.endsWith("/api/codex/usage")).length).toBeGreaterThan(usageAskedBefore)
        const report = (await context.handlers.debug(undefined as never)) as DebugReport
        expect(report.subscription.folder).toEqual({ id: "folder-b", source: "subscriptions" })
        expect(report.subscription.selected).toMatchObject({ id: "sub-b" })
        // The report is the answer to the window that asked: it is not sent as an event.
        expect(reports(context)).toEqual([])
        // The same folder again changes nothing and says so.
        expect(await context.handlers.chooseFolder({ folderId: "folder-b" } as never)).toEqual({ text: "Yandex AI Studio works with the folder folder-b already.", variant: "info" })
      })

      test("the switch answers when the round of the new folder is over: its models are offered, the sessions are moved and the agents have the model of new sessions", async () => {
        twoFolders()
        const glm = (folder: string) => `gpt://${folder}/glm-5.4/latest`
        // The newest session is the user's, on GLM: after the switch the model of new sessions follows it.
        const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: storedState() }, [
          { id: "ses-glm", model: { providerID: "yandex-ai-studio", id: glm(FOLDER) } },
        ])
        await settle(context)
        // The listing of the models of the new folder comes when the test lets it: until then the provider offers none.
        let answer!: () => void
        let asked = false
        overrides["/models-codex"] = () => {
          asked = true
          return new Promise((resolve) => {
            answer = () => resolve({ body: fixture("models-codex.json") })
          })
        }
        let answered = false
        const switching = context.handlers.chooseFolder({ folderId: "folder-b" } as never).then((report) => {
          answered = true
          return report
        })
        await until("the models of the new folder were asked for", () => asked)
        await flush()
        // The round is not over: a session started now would begin on a model the provider does not offer, so the
        // window that asked is still waiting.
        expect(answered).toBe(false)
        answer()
        expect(await switching).toEqual({ text: "Yandex AI Studio now works with the folder folder-b (cloud-b).", variant: "success" })
        // The answer comes with the round done, with nothing left to wait for.
        expect(lastProvider(context).models.map((m) => String(m.id))).toContain(glm("folder-b"))
        expect(context.modelSwitches).toEqual([{ sessionID: "ses-glm", model: { providerID: "yandex-ai-studio", id: glm("folder-b") } }])
        expect(agentModels(context)[0]).toBe(glm("folder-b"))
        expect((await context.handlers.debug(undefined as never) as DebugReport).models.defaultModel).toBe(glm("folder-b"))
        expect(context.contractViolations).toEqual([])
      })

      test("a folder the account has not, a subscriptions request that failed, or a missing sign-in is said, and nothing changes", async () => {
        const context = await signedInWithTwo()
        expect(await context.handlers.chooseFolder({ folderId: "folder-x" } as never)).toEqual({
          text: "Could not switch the folder: the account has no such folder.",
          variant: "error",
        })
        expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
        expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: theAccount(FOLDER) })

        // The subscriptions did not answer: the window learns why, and nothing is switched.
        const signedOut = await start({ baseURL: BASE, autologin: false })
        expect(await signedOut.handlers.folders({} as never)).toEqual({ folders: [], reason: "Sign in to Yandex AI Studio first: run /yc-auth." })
        expect(await signedOut.handlers.chooseFolder({ folderId: "folder-b" } as never)).toEqual({ text: "Sign in to Yandex AI Studio first: run /yc-auth.", variant: "warning" })

        overrides["/subscriptions"] = () => ({ status: 500, body: "boom" })
        const broken = await start({ baseURL: BASE }, { [STORAGE_KEY]: storedState() })
        await settle(broken)
        expect(await broken.handlers.folders({} as never)).toMatchObject({ folders: [], reason: expect.stringContaining("The subscriptions did not answer") })
        expect(await broken.handlers.chooseFolder({ folderId: "folder-b" } as never)).toMatchObject({ variant: "error", text: expect.stringContaining("Could not switch the folder: the subscriptions did not answer") })
        expect(settings(broken).headers).toEqual({ "OpenAI-Project": FOLDER })
      })

      test("the option folderId names the folder: the window says so, and the switch is refused", async () => {
        twoFolders()
        const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
        await settle(context)
        expect(await context.handlers.folders({} as never)).toEqual({
          folders: [],
          reason: "The option folderId names the folder Yandex AI Studio works with. Remove the option to choose a folder here.",
        })
        expect(await context.handlers.chooseFolder({ folderId: "folder-b" } as never)).toEqual({
          text: "The option folderId names the folder Yandex AI Studio works with. Remove the option to choose a folder in OpenCode.",
          variant: "warning",
        })
        expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
        expect(context.storage.get(STORAGE_KEY)).toMatchObject({ account: theAccount(FOLDER) })
      })

      test("another window switched the folder: this copy follows by the event of the contract, and the models are those of the new folder", async () => {
        const context = await signedInWithTwo()
        expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
        // Another copy of the plugin switched the folder: the token is the same, the account of the record is another one.
        context.storage.set(STORAGE_KEY, { ...storedState(), account: { folderId: "folder-b", subscription: { id: "sub-b", folder_id: "folder-b" } } })
        changedElsewhere(context)
        await until("the folder switched elsewhere", () => settings(context).headers?.["OpenAI-Project"] === "folder-b")
        await settle(context)
        expect(settings(context).apiKey).toBe(STORED)
        expect(lastProvider(context).models.map((m) => String(m.id))).toContain("gpt://folder-b/glm-5.4/latest")
        // The account came with the record: the subscriptions were not asked at all.
        expect(http.calls.filter((call) => call.url.endsWith("/subscriptions"))).toHaveLength(0)
        // Nothing was announced: the window could work before and goes on working.
        expect(context.emitted.filter((e) => e.name.startsWith("auth."))).toEqual([])
        expect(((await context.handlers.folders({} as never)) as FolderList).folders.find((folder) => folder.current)).toMatchObject({ id: "folder-b" })
      })
    })
  })

  describe("the names of the folder and of its cloud", () => {
    /** Answers the stand-in for Yandex Cloud: its document lists Resource Manager there, and the folder and the cloud are the fixtures. */
    function cloudAnswers() {
      overrides["/endpoints"] = () => ({ body: { endpoints: [{ id: "iam", address: "iam.api.cloud.yandex.net:443" }, { id: "resource-manager", address: CLOUD }] } })
      overrides[`/resource-manager/v1/folders/${FOLDER}`] = () => ({ body: cloudFixture("folder.json") })
      overrides[`/resource-manager/v1/clouds/${CLOUD_ID}`] = () => ({ body: cloudFixture("cloud.json") })
    }
    /** The requests to the stand-in for Yandex Cloud, apart from those to AI Studio and to the fake sign-in server. */
    const cloudCalls = () => http.calls.filter((call) => call.url.startsWith(CLOUD))
    const debug = async (context: FakeContext) => (await context.handlers.debug(undefined as never)) as DebugReport

    test("names the folder and its cloud, asked of Yandex Cloud once and with the token of the account", async () => {
      cloudAnswers()
      // The entry point with a slash at its end: the document is asked for without doubling it.
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: `${CLOUD}/` }, { [STORAGE_KEY]: storedState() })

      const first = await debug(context)
      expect(context.contractViolations).toEqual([])
      expect(first.subscription).toEqual({ folder: { id: FOLDER, source: "option", name: "fixtures-folder" }, cloudId: CLOUD_ID, cloudName: "fixtures-cloud" })
      // The next report comes from the answers that were kept: nothing is asked again.
      expect((await debug(context)).subscription).toEqual(first.subscription)
      expect(cloudCalls().map((call) => call.url)).toEqual([
        `${CLOUD}/endpoints`,
        `${CLOUD}/resource-manager/v1/folders/${FOLDER}`,
        `${CLOUD}/resource-manager/v1/clouds/${CLOUD_ID}`,
      ])
      // The document is public; the two other requests carry the token of the account.
      expect(cloudCalls()[0].headers.authorization).toBeUndefined()
      expect(cloudCalls().slice(1).map((call) => call.headers.authorization)).toEqual([`Bearer ${STORED}`, `Bearer ${STORED}`])
    })

    test.skipIf(!POSIX)("when Resource Manager refuses the folder, the cloud is the one of the subscription, and it is named", async () => {
      cloudAnswers()
      overrides[`/resource-manager/v1/folders/${FOLDER}`] = () => ({ status: 403, body: "PERMISSION_DENIED" })
      // No folderId: the sign-in takes the folder from the subscription, which names its cloud.
      const server = signInServer()
      const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD, ...server.options })
      await signedInAndSettled(context)

      const report = await debug(context)
      expect(context.contractViolations).toEqual([])
      expect(report.subscription).toEqual({
        folder: { id: FOLDER, source: "subscriptions" },
        cloudId: CLOUD_ID,
        cloudName: "fixtures-cloud",
        selected: expect.objectContaining({ cloud_id: CLOUD_ID }),
      })
    })

    test("a refusal is no failure of the window: the names are absent, the reason is in the log, and the next ask tries again", async () => {
      cloudAnswers()
      overrides[`/resource-manager/v1/folders/${FOLDER}`] = () => ({ status: 403, body: "PERMISSION_DENIED" })
      overrides[`/resource-manager/v1/clouds/${CLOUD_ID}`] = () => ({ status: 403, body: "PERMISSION_DENIED" })
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: CLOUD }, { [STORAGE_KEY]: storedState() })

      // The report is whole: only the names are missing. The folder comes from an option, so
      // there is no subscription to name its cloud by: the folder alone was asked.
      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
      expect(context.contractViolations).toEqual([])
      const refused = (await pluginLog()).warn.filter((line) => line.includes("resource manager request rejected"))
      expect(refused).toEqual([expect.stringContaining(`/folders/${FOLDER}`)])

      // The answers come now: the next ask takes them, and by the folder's answer the cloud.
      overrides[`/resource-manager/v1/folders/${FOLDER}`] = () => ({ body: cloudFixture("folder.json") })
      overrides[`/resource-manager/v1/clouds/${CLOUD_ID}`] = () => ({ body: cloudFixture("cloud.json") })
      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option", name: "fixtures-folder" }, cloudId: CLOUD_ID, cloudName: "fixtures-cloud" })
      expect(cloudCalls().map((call) => call.url)).toEqual([
        `${CLOUD}/endpoints`,
        `${CLOUD}/resource-manager/v1/folders/${FOLDER}`,
        `${CLOUD}/resource-manager/v1/folders/${FOLDER}`,
        `${CLOUD}/resource-manager/v1/clouds/${CLOUD_ID}`,
      ])
    })

    test("the report does not wait for the names longer than five seconds, all of their requests together", async () => {
      cloudAnswers()
      // The document answers at once, the folder three seconds later, and the cloud never.
      overrides[`/resource-manager/v1/folders/${FOLDER}`] = () =>
        new Promise<Reply>((resolve) => setTimeout(() => resolve({ body: cloudFixture("folder.json") }), 3_000))
      overrides[`/resource-manager/v1/clouds/${CLOUD_ID}`] = () => new Promise<never>(() => {})
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: CLOUD }, { [STORAGE_KEY]: storedState() })
      await settle(context)
      jest.useFakeTimers()
      let report: DebugReport | undefined
      debug(context).then((value) => {
        report = value
      })
      await flush()
      // Three seconds: the folder is named, and the cloud is asked for. Left to itself, that request may take five seconds more.
      await jest.advanceTimersByTime(3_000)
      await flush()
      expect(cloudCalls().map((call) => call.url)).toEqual([
        `${CLOUD}/endpoints`,
        `${CLOUD}/resource-manager/v1/folders/${FOLDER}`,
        `${CLOUD}/resource-manager/v1/clouds/${CLOUD_ID}`,
      ])
      await jest.advanceTimersByTime(1_999)
      await flush()
      expect(report).toBeUndefined()

      // Five seconds after the window was opened: the report is given, with the name that came in time.
      await jest.advanceTimersByTime(1)
      jest.useRealTimers()
      // The report reads the file of the key of the sign-in too: that is work of the event loop, not of the timers.
      await Bun.sleep(20)
      expect(report?.subscription).toEqual({ folder: { id: FOLDER, source: "option", name: "fixtures-folder" }, cloudId: CLOUD_ID })
      expect(context.contractViolations).toEqual([])

      // The cloud that was not waited for is asked for again; it answers now.
      overrides[`/resource-manager/v1/clouds/${CLOUD_ID}`] = () => ({ body: cloudFixture("cloud.json") })
      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option", name: "fixtures-folder" }, cloudId: CLOUD_ID, cloudName: "fixtures-cloud" })
      expect(cloudCalls().filter((call) => call.url.includes("/clouds/"))).toHaveLength(2)
    })

    test("the option set to null switches the requests off", async () => {
      cloudAnswers()
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: null }, { [STORAGE_KEY]: storedState() })

      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
      expect(cloudCalls()).toEqual([])
    })

    test("without a token there is nothing to ask with", async () => {
      cloudAnswers()
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: CLOUD })
      await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))

      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
      expect(cloudCalls()).toEqual([])
    })

    test("without a folder there is nothing to name", async () => {
      cloudAnswers()
      // A token without an account, and no option names a folder.
      const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD }, { [STORAGE_KEY]: storedState(STORED, null, null) })
      // The record is not taken, and no browser can be opened to sign in with: no folder comes.
      await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))

      const report = await debug(context)
      expect(report.subscription.folder).toBeNull()
      expect(report.subscription).not.toHaveProperty("cloudName")
      expect(cloudCalls()).toEqual([])
    })
  })

  test("reports what is absent: no token, no usage, no folder and switched-off listings", async () => {
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      quota: false,
      modelsCatalog: false,
    })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])
    // No token, and the attempt to get one broke before the browser was open: it asked nobody for anything, and does not count as a browser sign-in.
    expect(report.token).toEqual({
      state: "failed",
      refreshing: false,
      window: "closed",
      browserSignIns: 0,
      refresh: "none",
      key: "present",
      error: expect.stringContaining("The browser could not be opened"),
    })
    expect(report.token).not.toHaveProperty("preview")
    // The catalog and the quota are switched off, and that is how the options say it.
    expect(report.options).toMatchObject({ quota: false, modelsCatalog: false })
    expect(report.subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
    expect(report.usage).toBeNull()
    // The quota is missing because it is switched off, and the report says so.
    expect(report.usageError).toBe("the quota is switched off: the option quota of the plugin is false")
  })

  test("names why there is no quota, when the plugin knows it", async () => {
    const debugOf = async (context: FakeContext) => (await context.handlers.debug(undefined as never)) as DebugReport

    // There is no token to ask with.
    const signedOut = await start({ baseURL: BASE, folderId: FOLDER, modelsCatalog: false })
    await until("the failed attempt", () => signedOut.emitted.some((e) => e.name === "auth.failed"))
    expect(await debugOf(signedOut)).toMatchObject({ usage: null, usageError: "there is no token to ask with; sign in with the /yc-auth command" })
    expect(signedOut.contractViolations).toEqual([])

    // The request failed: its message, the same that the window of `/yc-usage` reads after the words of its own.
    overrides["/api/codex/usage"] = () => ({ status: 500, body: "boom" })
    const failed = await start({ baseURL: BASE, folderId: FOLDER, modelsCatalog: false }, { [STORAGE_KEY]: storedState() })
    await settle(failed)
    const report = await debugOf(failed)
    expect(report.usage).toBeNull()
    expect(report.usageError).toContain("HTTP 500")
    expect(await failed.handlers.refreshUsage(undefined as never)).toEqual({ usage: null, error: `Could not get the usage data: ${report.usageError}` })
    expect(failed.contractViolations).toEqual([])
  })

  test("the failure of the quota request is forgotten with the account: after a sign-out in another window the report names the missing token", async () => {
    overrides["/api/codex/usage"] = () => ({ status: 500, body: "boom" })
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const debug = async () => (await context.handlers.debug(undefined as never)) as DebugReport
    expect((await debug()).usageError).toContain("HTTP 500")

    // Another copy of the plugin signed out: its mark is in the storage, the token is gone, and the event was sent.
    context.storage.delete(STORAGE_KEY)
    context.storage.set("signed-out", { at: Date.now() })
    context.send("rpc.yandex-ai-studio.yandex-auth.changed", { type: "rpc.yandex-ai-studio.yandex-auth.changed", data: {} })
    await until("the sign-out taken into account", () => settings(context).apiKey === "PENDING-YC-LOGIN")
    await Bun.sleep(300)
    // The failure belonged to the request of the account that signed out.
    expect(await debug()).toMatchObject({ usage: null, usageError: "there is no token to ask with; sign in with the /yc-auth command" })
  })

  test("shows how many browser sign-ins in a row ended without a sign-in, as the storage holds it", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const count = async () => ((await context.handlers.debug(undefined as never)) as DebugReport).token.browserSignIns
    // No browser sign-in ended without a sign-in.
    expect(await count()).toBe(0)
    // Another window of OpenCode opened the browser twice, and nobody signed in.
    context.storage.set("failed-sign-in", { at: Date.now(), browser: true, browserSignIns: 2 })
    expect(await count()).toBe(2)
    // A record of the versions that named their way in it is read like any other: the way is not looked at.
    context.storage.set("failed-sign-in", { at: Date.now(), browser: true, browserSignIns: 3, method: "yc" })
    expect(await count()).toBe(3)
    expect(context.contractViolations).toEqual([])
  })
})

describe("the User-Agent of the requests to Yandex AI Studio", () => {
  /** What a request to a model looks like when OpenCode gives it to the hook: the `User-Agent` of OpenCode is already on it. */
  type HttpEvent = { model: { providerID: string }; request: Request }
  const OPENCODE = "opencode/stable/2.5.1/opencode"
  const expected = `${OPENCODE} (${PLUGIN})`
  const hookOf = (context: FakeContext) => context.hooks.get("http.request") as ((event: HttpEvent) => Promise<void>) | undefined

  test("the requests of the plugin to the API go with the User-Agent of OpenCode that names the plugin; other servers get none", async () => {
    // The names of the folder and of its cloud are asked of Yandex Cloud: a request of the plugin to another server.
    overrides["/endpoints"] = () => ({ body: { endpoints: [{ id: "resource-manager", address: CLOUD }] } })
    overrides[`/resource-manager/v1/folders/${FOLDER}`] = () => ({ body: cloudFixture("folder.json") })
    const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: `${CLOUD}/` }, { [STORAGE_KEY]: storedState() })
    await context.handlers.debug(undefined as never)

    const studio = http.calls.filter((call) => call.url.startsWith(BASE))
    expect(studio.some((call) => call.url.endsWith("/models-codex"))).toBe(true)
    expect(studio.some((call) => call.url.endsWith("/api/codex/usage"))).toBe(true)
    expect([...new Set(studio.map((call) => call.headers["user-agent"]))]).toEqual([expected])
    const cloud = http.calls.filter((call) => call.url.startsWith(CLOUD))
    expect(cloud.length).toBeGreaterThan(0)
    expect(cloud.filter((call) => call.headers["user-agent"] !== undefined)).toEqual([])
    expect(context.contractViolations).toEqual([])
  })

  test("the hook of http.request names the plugin on a request to a model of the provider and keeps the other requests", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    const hook = hookOf(context)
    expect(hook).toBeDefined()

    const request = new Request(`${ENDPOINT}/chat/completions`, { method: "POST", headers: { "user-agent": OPENCODE, authorization: "Bearer t0ken" } })
    const event: HttpEvent = { model: { providerID: "yandex-ai-studio" }, request }
    await hook!(event)
    // The header is changed on the request OpenCode gave: a replaced request would be read back whole, body included.
    expect(event.request).toBe(request)
    expect(request.headers.get("user-agent")).toBe(expected)
    expect(request.headers.get("authorization")).toBe("Bearer t0ken")

    const other = new Request("https://other.invalid/v1/chat/completions", { headers: { "user-agent": OPENCODE } })
    await hook!({ model: { providerID: "other-provider" }, request: other })
    expect(other.headers.get("user-agent")).toBe(OPENCODE)

    // A request without the User-Agent of OpenCode gets one built from what OpenCode told about itself.
    const bare = new Request(`${ENDPOINT}/chat/completions`, { method: "POST" })
    await hook!({ model: { providerID: "yandex-ai-studio" }, request: bare })
    expect(bare.headers.get("user-agent")).toBe(expected)
  })
})

describe("retry hook", () => {
  const error429 = { status: 429, message: "" }
  const error401 = { status: 401, message: "" }
  const decision = () => ({ retry: false })

  async function withHook(options: Record<string, unknown>) {
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...options }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const hook = context.hooks.get("retry") as ((event: RetryEvent) => Promise<void>) | undefined
    expect(hook).toBeDefined()
    const fire = async (error: RetryEvent["error"], attempt = 1, providerID = "yandex-ai-studio") => {
      const event: RetryEvent = { model: { providerID }, error, attempt, decision: decision() }
      await hook!(event)
      return event.decision
    }
    return { context, fire }
  }

  test("a 429 sleeps until the usage window resets", async () => {
    const exhausted = {
      body: {
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 100, reset_after_seconds: 120 },
          secondary_window: { used_percent: 40, reset_after_seconds: 3_000 },
        },
      },
    }
    overrides["/api/codex/usage"] = () => exhausted
    const { fire } = await withHook({})
    // The reset time of the exhausted window, plus a small margin.
    expect(await fire(error429)).toEqual({ retry: true, delay: 125_000 })
    // The status is also recognised by the error message.
    expect(await fire({ message: "Rate limit exceeded" })).toEqual({ retry: true, delay: 125_000 })
  })

  test("the 429 wait falls back to a minute without a snapshot and is capped", async () => {
    const { fire } = await withHook({ quota: false })
    expect(await fire(error429)).toEqual({ retry: true, delay: 65_000 })
  })

  test("the short window decides the wait when it is the exhausted one", async () => {
    overrides["/api/codex/usage"] = () => ({
      body: {
        rate_limit: {
          limit_reached: true,
          primary_window: { used_percent: 100, reset_after_seconds: 60 },
          secondary_window: { used_percent: 100, reset_after_seconds: 30 },
        },
      },
    })
    const { fire } = await withHook({})
    expect(await fire(error429)).toEqual({ retry: true, delay: 65_000 })
  })

  test("the 429 wait never exceeds 15 minutes", async () => {
    overrides["/api/codex/usage"] = () => ({
      body: { rate_limit: { limit_reached: true, primary_window: { used_percent: 100, reset_after_seconds: 100_000 } } },
    })
    const { fire } = await withHook({})
    expect(await fire(error429)).toEqual({ retry: true, delay: 15 * 60_000 })
  })

  // The tests that replace the token sign in through the browser, which works on POSIX systems only.
  test.skipIf(!POSIX)("a 401 replaces the token the API refused and repeats the request right away; nothing is wrong with the sign-in itself", async () => {
    const server = signInServer()
    const { context, fire } = await withHook({ ...server.options })
    expect(await fire(error401)).toEqual({ retry: true, delay: 500 })
    const first = settings(context).apiKey
    expect(first).not.toBe(STORED)
    // The request never goes again with the token the API already refused: each such retry gets another one.
    expect(await fire(error401, 2)).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).not.toBe(first)
    // The second token came with the refresh token of the first sign-in: the browser was asked for once.
    expect(browserOpens()).toBe(1)
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toEqual([])
  })

  test("a 401 in a window that still has a token another window replaced takes the token of the storage: no sign-in is made", async () => {
    // The window kept the token of an account that signed out in another window, and that token is revoked.
    // Another window signed in since: its token is in the storage.
    const { context, fire } = await withHook({})
    const ELSEWHERE = "t0ken-another-window-0123456789"
    context.storage.set(STORAGE_KEY, storedState(ELSEWHERE))
    expect(await fire(error401)).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).toBe(ELSEWHERE)
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toEqual([])
  })

  test.skipIf(!POSIX)("a 401 after a failed attempt, with `autologin` off, starts nothing: the request is not repeated", async () => {
    // No browser can be opened here (see `test/setup/no-browser.ts`): an attempt fails at once.
    const { context, fire } = await withHook({ autologin: false })
    // The API refuses the stored token: a sign-in is asked for once, and it fails.
    expect(await fire(error401)).toEqual({ retry: false })
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "failed" })
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toHaveLength(1)
    // From here the plugin makes no attempt of its own: the status line keeps the advice to run `/yc-auth`.
    expect(await fire(error401)).toEqual({ retry: false })
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toHaveLength(1)
  })

  test("a 401 gives up after three attempts", async () => {
    const { fire } = await withHook({})
    expect(await fire(error401, 3)).toEqual({ retry: false })
  })

  test("other errors and other providers are left to OpenCode", async () => {
    const { fire } = await withHook({})
    expect(await fire({ status: 500, message: "server error" })).toEqual({ retry: false })
    expect(await fire(error401, 1, "other-provider")).toEqual({ retry: false })
  })

  test.skipIf(!POSIX)("an error that speaks of 401 by its message alone is treated as the answer 401", async () => {
    const server = signInServer()
    const { context, fire } = await withHook({ ...server.options })
    expect(await fire({ message: "Unauthorized" })).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).not.toBe(STORED)
  })
})

describe("cleanup", () => {
  test("stops the background work", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, refreshIntervalMs: 20 }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    await cleanups.pop()!()
    const reloads = context.reloads()
    await sleep(80)
    expect(context.reloads()).toBe(reloads)
  })
})

// ---- the saved model list ----

const INVENTORY_KEY = "model-inventory"
const MINUTE_MS = 60_000
const idsOf = (context: FakeContext) => lastProvider(context).models.map((m) => String(m.id))
const pathsCalled = () => studioCalls().map((c) => c.url.slice(ENDPOINT.length))

type SavedList = { baseURL: string; providerID: string; folderId: string; checkedAt: number; models: { id: string; modelID: string }[] }
/** The model list as a later run finds it in storage. */
const savedList = (storage: Record<string, unknown>) => storage[INVENTORY_KEY] as SavedList
/** The saved list as the plugin of a test has left it. */
const savedIn = (context: FakeContext) => context.storage.get(INVENTORY_KEY) as SavedList

let afterFirstRun: Promise<Record<string, unknown>> | undefined
/** A fresh copy of the storage of a run that fetched the model list: what a reload starts from. */
const storageWithSavedList = async (): Promise<Record<string, unknown>> => {
  afterFirstRun ??= (async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    return Object.fromEntries(context.storage)
  })()
  return structuredClone(await afterFirstRun)
}

/** A saved list with the ids of `folder` instead of the fixture folder. */
async function savedListOf(folder: string): Promise<Record<string, unknown>> {
  const storage = structuredClone(await storageWithSavedList())
  const record = savedList(storage)
  record.folderId = folder
  for (const model of record.models) {
    model.id = model.id.replace(FOLDER, folder)
    model.modelID = model.id
  }
  return storage
}

const noListing = (): Reply => ({ status: 500, body: "boom" })

describe("the saved model list", () => {
  test("is saved after a successful listing", async () => {
    const storage = await storageWithSavedList()
    const record = savedList(storage)
    expect(record).toMatchObject({ baseURL: BASE, providerID: "yandex-ai-studio", folderId: FOLDER })
    expect(Date.now() - record.checkedAt).toBeLessThan(MINUTE_MS)
    const ids = record.models.map((m) => m.id)
    // Every model of the catalog is saved.
    expect(ids).toHaveLength((fixture("models-codex.json") as { models: unknown[] }).models.length)
    // Every id of the list is the id of a model the provider offers.
    for (const id of ids) expect(id).toMatch(/^gpt:\/\//)
    expect(record.models.map((m) => m.modelID)).toEqual(ids)
  })

  test("a fresh list is not fetched again", async () => {
    const savedIds = savedList(await storageWithSavedList()).models.map((m) => m.id)
    const context = await start({ baseURL: BASE, folderId: FOLDER }, await storageWithSavedList())
    expect(idsOf(context)).toEqual(savedIds)
    await settle(context)
    expect(idsOf(context)).toEqual(savedIds)
    expect(pathsCalled()).toEqual(["/api/codex/usage"])
  })

  test("an older list is offered at once and fetched again", async () => {
    const storage = await storageWithSavedList()
    const ids = savedList(storage).models.map((m) => m.id)
    savedList(storage).checkedAt = Date.now() - 11 * MINUTE_MS
    const context = await start({ baseURL: BASE, folderId: FOLDER }, storage)
    expect(idsOf(context)).toEqual(ids)
    await settle(context)
    expect(pathsCalled()).toContain("/models-codex")
    expect(savedIn(context).checkedAt).toBeGreaterThan(Date.now() - MINUTE_MS)
  })

  test("stays with the provider when the listing fails", async () => {
    const storage = await storageWithSavedList()
    const ids = savedList(storage).models.map((m) => m.id)
    savedList(storage).checkedAt = Date.now() - 11 * MINUTE_MS
    const before = structuredClone(savedList(storage))
    overrides["/models-codex"] = noListing
    const context = await start({ baseURL: BASE, folderId: FOLDER }, storage)
    await settle(context)
    expect(pathsCalled()).toContain("/models-codex")
    expect((await pluginLog()).error.join("\n")).toContain("model catalog failed")
    expect(idsOf(context)).toEqual(ids)
    // The failed round leaves the saved list as it was.
    expect(savedIn(context)).toEqual(before)
  })

  test("is not used for another base URL, provider or folder", async () => {
    for (const options of [{ baseURL: "https://other.example/v1" }, { providerID: "other-studio" }, { folderId: "another-folder" }]) {
      const context = await start({ baseURL: BASE, folderId: FOLDER, ...options }, structuredClone(await storageWithSavedList()))
      expect(context.providerAdds[0].models).toEqual([])
    }
  })

  test("is not used when it is too old, or stamped in the future", async () => {
    for (const checkedAt of [Date.now() - 8 * 24 * 60 * MINUTE_MS, Date.now() + MINUTE_MS]) {
      const storage = await storageWithSavedList()
      savedList(storage).checkedAt = checkedAt
      const context = await start({ baseURL: BASE, folderId: FOLDER }, storage)
      expect(context.providerAdds[0].models).toEqual([])
    }
  })

  test("is not used when the record is damaged", async () => {
    const good = savedList(await storageWithSavedList())
    const damaged = [
      "nonsense",
      { ...good, folderId: undefined },
      { ...good, checkedAt: "yesterday" },
      { ...good, models: "x" },
      { ...good, models: [] },
      { ...good, models: [{ id: "" }, good.models[1]] },
      { ...good, models: [null, good.models[1]] },
    ]
    for (const record of damaged) {
      const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState(), [INVENTORY_KEY]: record })
      expect(context.providerAdds[0].models).toEqual([])
    }
  })

  test.skipIf(!POSIX)("is dropped when the sign-in brings another folder", async () => {
    const server = signInServer()
    // No token: the folder is unknown until the sign-in ends, so the saved list is offered first.
    const storage = await savedListOf("folder-old")
    delete storage[STORAGE_KEY]
    const context = await start({ baseURL: BASE, ...server.options }, storage)
    // Offered at the first registration, while the folder is still unknown.
    expect(String(context.providerAdds[0].models[0].id)).toContain("/folder-old/")
    await signedInAndSettled(context)
    // Model ids carry the folder: a list of another folder must not stay.
    expect(idsOf(context).length).toBeGreaterThan(0)
    for (const id of idsOf(context)) expect(id).toContain(`/${FOLDER}/`)
    expect(savedIn(context).folderId).toBe(FOLDER)
  })

  test.skipIf(!POSIX)("stays offered while the sign-in finds no folder: like after a sign-out, the models of a session must not vanish", async () => {
    overrides["/subscriptions"] = () => ({ body: { subscriptions: [] } })
    const server = signInServer()
    const storage = await storageWithSavedList()
    delete storage[STORAGE_KEY]
    const context = await start({ baseURL: BASE, ...server.options }, storage)
    const offered = idsOf(context)
    expect(offered.length).toBeGreaterThan(0)
    await until("the failed sign-in", () => context.emitted.some((e) => e.name === "auth.failed"))
    await sleep(100)
    // There is no folder and no token: nothing is asked with them, and the list is where a session can name its model.
    expect(idsOf(context)).toEqual(offered)
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    expect(settings(context).headers).toBeUndefined()
    expect(pathsCalled()).toEqual(["/subscriptions"])
  })

  test.skipIf(!POSIX)("while the sign-in that is to name the folder is going on, the folder is pending", async () => {
    process.env.FAKE_BROWSER = "never"
    const server = signInServer()
    const context = await start({ baseURL: BASE, ...server.options, interactiveTimeoutMs: 300, autologin: false })
    await until("the browser is announced", () => context.emitted.some((e) => e.name === "auth.stage"))
    // The folder is still being looked for: it is not "not found" yet.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "interactive", providerID: "yandex-ai-studio", plugin: LOCAL_UPDATE })
    expect(((await context.handlers.debug(undefined as never)) as DebugReport).subscription).toEqual({ folder: null, folderPending: true })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("is offered before the sign-in has named the folder", async () => {
    // The browser takes a moment to sign in: the provider must not wait for it.
    const server = signInServer()
    const storage = await storageWithSavedList()
    delete storage[STORAGE_KEY]
    const ids = savedList(storage).models.map((m) => m.id)
    const context = await start({ baseURL: BASE, ...server.options }, storage)
    // The first registration: the saved models, and no folder yet.
    expect(context.providerAdds[0].models.map((m) => String(m.id))).toEqual(ids)
    expect(context.providerAdds[0].info.settings!.headers).toBeUndefined()
    await signedInAndSettled(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    expect(idsOf(context)).toEqual(ids)
  })
})

describe("the log of the plugin", () => {
  /** Replaces the four console methods of the test process and collects what reaches them. */
  function listenToConsole() {
    const said: string[] = []
    const real = { log: console.log, warn: console.warn, error: console.error, info: console.info }
    for (const [name, method] of Object.entries(real)) {
      console[name as keyof typeof real] = (...args: unknown[]) => {
        said.push(`${name}: ${args.map(String).join(" ")}`)
        void method
      }
    }
    return { said, restore: () => Object.assign(console, real) }
  }

  test("the messages go to the log file, and nothing goes to the console", async () => {
    overrides["/models-codex"] = noListing
    // The saved list is old, so that the listing is asked for again and fails.
    const storage = await storageWithSavedList()
    savedList(storage).checkedAt = Date.now() - 11 * MINUTE_MS
    const consoleOutput = listenToConsole()
    let context: FakeContext
    try {
      context = await start({ baseURL: BASE, folderId: FOLDER }, storage)
      await settle(context)
    } finally {
      consoleOutput.restore()
    }
    expect(consoleOutput.said).toEqual([])
    const log = await pluginLog()
    expect(log.error.join("\n")).toContain('message="model catalog failed"')
    expect(log.info.join("\n")).toContain('message="plugin loaded"')
  })

  test.skipIf(!POSIX)("with OPENCODE_LOG_LEVEL=debug the steps of the sign-in are written as well, and the token is nowhere in the log, whole", async () => {
    process.env.OPENCODE_LOG_LEVEL = "debug"
    // No token in storage: the browser signs in, and the token manager tells the log about it.
    const server = signInServer()
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...server.options })
    await signedInAndSettled(context)
    const fresh = savedToken(context)!
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.log.level).toBe("DEBUG")
    const log = await pluginLog()
    expect(log.debug.join("\n")).toMatch(/message="oauth authorize url built"/)
    expect(log.info.join("\n")).toMatch(/message="token refreshed"/)
    // Neither the token nor the refresh token is in the log whole: a token is its beginning and its length, at most.
    const everything = [log.debug, log.info, log.warn, log.error].join("\n")
    expect(everything).not.toContain(fresh)
    expect(everything).not.toContain((context.storage.get("oauth-sign-in") as { refreshToken: string }).refreshToken)
    for (const [, token] of everything.matchAll(/token=("[^"]*"|\S+)/g)) expect(token.replace(/^"|"$/g, "")).toBe(redact(fresh))
    // Below DEBUG the same lines are not written.
    delete process.env.OPENCODE_LOG_LEVEL
    rmSync(logFile(), { force: true })
    await start({ baseURL: BASE, folderId: FOLDER })
    expect((await pluginLog()).debug).toEqual([])
  })
})

describe("the log of the plugin in work", () => {
  test("every request, every listing, every usage fetch and every event is in the log at debug", async () => {
    process.env.OPENCODE_LOG_LEVEL = "debug"
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const debug = (await pluginLog()).debug.join("\n")
    expect(debug).toContain(`message="options set" options="[\\"baseURL\\",\\"folderId\\",\\"yandexCloudEndpoint\\"]"`)
    expect(debug).toMatch(/message="api request answered" endpoint=\S+\/models-codex status=200/)
    expect(debug).toMatch(/message="api request answered" endpoint=\S+\/api\/codex\/usage status=200/)
    expect(debug).toContain('message="model listing fetched"')
    expect(debug).toContain('message="usage fetched"')
    expect(debug).toMatch(/message="event emitted to the interface part" event=usage\.updated/)
    // The unload is the last line: the lines that wait are written before the log is closed. The unload is awaited: it sends the analytics that are gathered first.
    for (const cleanup of cleanups.splice(0)) await cleanup()
    const info = (await pluginLog()).info.join("\n")
    expect(info).toContain('message="plugin loaded"')
    expect(info).toContain('message="plugin unloaded"')
    expect(info.trimEnd().endsWith('message="plugin unloaded"')).toBe(true)
  })

  test("a report shown to the user is a line of the log", async () => {
    process.env.OPENCODE_LOG_LEVEL = "debug"
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    // Another copy of the plugin signed out: this copy tells the user of it once.
    context.storage.delete(STORAGE_KEY)
    context.storage.set("signed-out", { at: Date.now() })
    context.send("rpc.yandex-ai-studio.yandex-auth.changed", { type: "rpc.yandex-ai-studio.yandex-auth.changed", data: {} })
    await until("the report of the sign-out", () => reports(context, "info").length > 0)
    const log = await pluginLog()
    expect(log.info.join("\n")).toContain(
      'message="report shown to the user" variant=info text="Signed out of Yandex AI Studio in another window of OpenCode. To sign in run /yc-auth."',
    )
  })

  test("a listing that fails is an error with what the provider serves meanwhile", async () => {
    const storage = await storageWithSavedList()
    savedList(storage).checkedAt = Date.now() - 11 * MINUTE_MS
    overrides["/models-codex"] = noListing
    await start({ baseURL: BASE, folderId: FOLDER }, storage)
    await sleep(400)
    expect((await pluginLog()).error.join("\n")).toMatch(/message="model catalog failed".*served="\d+ models from the list of the previous run"/)
  })
})
