import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../../src/index.js"
import { logFile } from "../../src/log.js"
import { redact } from "../../src/token.js"
import { dpopKeyFile } from "../../src/token-oauth.js"
import { type DebugReport, type Report, type UsageRefresh } from "../../src/rpc.js"
import {
  fakeContext,
  pluginLog,
  startPlugin,
  untilPluginLog,
  untilReloads,
  type FakeContext,
  type FakeSession,
  type RetryEvent,
} from "./helpers/fake-context.js"
import { CLOUD, CLOUD_ID, cloudFixture, ENDPOINT, FOLDER, fixture, stubFetch, type FetchStub, type HttpCall, type Reply } from "./helpers/http.js"
import { startFakeOAuth } from "../helpers/fake-oauth.js"

/** The fake `yc` is started as an executable, which needs a shebang. */
const FAKE_YC = join(import.meta.dir, "..", "helpers", "fake-yc.mjs")
const POSIX = process.platform !== "win32"
/** The fake browser is started as an executable, like the fake `yc`. */
const FAKE_BROWSER = join(import.meta.dir, "..", "helpers", "fake-browser.mjs")
const STORAGE_KEY = "iam-token"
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
 * The record of a saved sign-in as the plugin writes it: the token, the way
 * it was made (`yc` unless a test names another; `null`: a record of an older
 * version, without the way), and the account of the token when a test gives
 * one — the sign-in ends with the token and its account.
 */
const storedState = (token = STORED, method: "yc" | "oauth" | null = "yc", account?: ReturnType<typeof theAccount>) => ({
  token,
  expiresAt: Date.now() + 11 * 3_600_000,
  ...(method === null ? {} : { method }),
  ...(account === undefined ? {} : { account }),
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
let cleanups: Array<() => void> = []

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
  for (const cleanup of cleanups) cleanup()
  await sleep(0)
  http.restore()
  for (const name of Object.keys(process.env)) if (name.startsWith("FAKE_YC_") || name.startsWith("FAKE_BROWSER")) delete process.env[name]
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
  // The fake `yc` unless a test asks for another one: the real `yc` must never run.
  // Yandex Cloud is not asked unless a test names the stand-in for it: the real one must never be reached.
  const context = fakeContext({ ycBin: FAKE_YC, yandexCloudEndpoint: null, ...options }, storage)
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

const oauthOptions = (fake: ReturnType<typeof startFakeOAuth>) => ({
  authMethod: "oauth",
  oauthBaseURL: fake.issuer,
  iamBaseURL: fake.iamBaseURL,
  // The system chooses a port: the real one (1455) may be taken on the machine that runs the tests.
  oauthCallbackPort: 0,
})
/** Whether the storage holds the token of the OAuth sign-in already. */
const signedInByOAuth = (context: FakeContext) => (context.storage.get(STORAGE_KEY) as { method?: string } | undefined)?.method === "oauth"
const lastProvider = (context: FakeContext) => context.providerAdds.at(-1)!
const settings = (context: FakeContext) => context.providerAdds.at(-1)!.info.settings!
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
      method: "yc",
      expiresAt: (context.storage.get(STORAGE_KEY) as { expiresAt: number }).expiresAt,
      providerID: "yandex-ai-studio",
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

  test("providerID, providerName and profile are configurable", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, providerID: "my-studio", providerName: "My Studio", profile: "sandbox" },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    expect(lastProvider(context).info).toMatchObject({ id: "my-studio", name: "My Studio" })
    // The profile is not part of the state: the window of the sign-in names it while the browser is open.
    // The id of the provider is: the interface part cannot read the options, and tells the models of the plugin by it.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", method: "yc", expiresAt: expect.any(Number), providerID: "my-studio" })
  })

  test.skipIf(!POSIX)("the folder is found for the account during the sign-in when it is not configured", async () => {
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE })
    await settle(context)
    // The first registration runs before the sign-in; the reload brings the token and the header.
    expect(context.providerAdds[0].info.settings!.headers).toBeUndefined()
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    // The usage is asked for before the catalog and does not wait for it.
    expect(http.calls.map((c) => c.url.slice(ENDPOINT.length))).toEqual([
      "/subscriptions",
      "/api/codex/usage",
      "/models-codex",
    ])
    expect((await pluginLog()).info.join("\n")).toContain(`message="folder-id from the subscription" folder=${FOLDER} `)
    // The sign-in is saved as one record: the token and the account of it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: STORED, method: "yc", account: theAccount(FOLDER) })
  })

  test.skipIf(!POSIX)("a saved token of the version that kept the folder apart from the token is not taken: the plugin signs in again, quietly while yc has a session", async () => {
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE }, { [STORAGE_KEY]: storedState(STORED, "yc", undefined), "token-account": { token: STORED, account: theAccount(FOLDER) } })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    // The subscriptions were asked once, with the token of the new sign-in, and the old record of the folder is gone.
    expect(http.calls.filter((c) => c.url.endsWith("/subscriptions")).map((c) => c.headers.authorization)).toEqual([`Bearer ${STORED}`])
    expect(context.storage.has("token-account")).toBe(false)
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

  test.skipIf(!POSIX)("several subscriptions are reported, and the first one with a folder wins", async () => {
    overrides["/subscriptions"] = () => ({
      body: { subscriptions: [{ id: "a", folder_id: "" }, { id: "b", folder_id: "folder-b" }, { id: "c", folder_id: "folder-c" }] },
    })
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-b" })
    expect((await pluginLog()).warn.join("\n")).toMatch(/several active subscriptions.* subscriptions=3/)
  })

  test("an explicit folderId wins over the subscriptions", async () => {
    overrides["/subscriptions"] = () => ({ status: 500 })
    // The record keeps the account of an earlier sign-in, made without the option: the option wins all the same.
    const context = await start({ baseURL: BASE, folderId: "explicit" }, { [STORAGE_KEY]: storedState(STORED, "yc", theAccount(FOLDER)) })
    await settle(context)
    expect(http.calls.some((c) => c.url.endsWith("/subscriptions"))).toBe(false)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "explicit" })
  })

  test("the option folderId set to null is not set: the account of the token names the folder", async () => {
    // The options come from the configuration as it is written: `null` is how a value is cleared there.
    const context = await start({ baseURL: BASE, folderId: null }, { [STORAGE_KEY]: storedState(STORED, "yc", theAccount(FOLDER)) })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
  })

  test.skipIf(!POSIX)("an account without a subscription that has a folder ends the sign-in with its reason: the token is not saved, and nothing of the account is asked", async () => {
    overrides["/subscriptions"] = () => ({ body: { subscriptions: [] } })
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE })
    await until("the failed sign-in", () => context.emitted.some((e) => e.name === "auth.failed"))
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; cancelled: boolean }
    expect(failure).toMatchObject({ reason: expect.stringContaining("account has no subscription with a folder"), cancelled: false })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    expect(settings(context).headers).toBeUndefined()
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "failed" })
    // The subscriptions were asked once: an answer that is final is not asked again.
    expect(http.calls.map((c) => c.url.slice(ENDPOINT.length))).toEqual(["/subscriptions"])
  })

  test.skipIf(!POSIX)("a subscriptions endpoint that does not answer is asked again with a growing pause while the window of the sign-in is open", async () => {
    overrides["/subscriptions"] = () => ({ status: 500, body: "boom" })
    process.env.FAKE_YC_TOKEN = STORED
    // The catalog is switched off: the start of the plugin does not wait for the round that waits for the subscriptions.
    const context = await start({ baseURL: BASE, codexModelsEndpoint: null })
    // The first request failed: the window of the sign-in opens with the reason, and nothing is saved yet.
    const stages = () => context.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)
    await until("the request asked again", () => http.calls.filter((c) => c.url.endsWith("/subscriptions")).length >= 2)
    expect(stages()).toEqual(["retry"])
    expect(context.emitted.find((e) => e.name === "auth.stage")!.payload).toMatchObject({ stage: "retry", reason: expect.stringContaining("subscriptions did not answer") })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "refreshing" })

    // The subscriptions answer: the sign-in ends, the window closes, and the folder is the one of the subscription.
    overrides["/subscriptions"] = () => ({ body: fixture("subscriptions.json") })
    await until("the sign-in", () => settings(context).headers?.["OpenAI-Project"] === FOLDER)
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: STORED, account: theAccount(FOLDER) })
    expect(stages()).toEqual(["retry", "closed"])
  })

  test("a disabled listing leaves only the configured models and no requests are made", async () => {
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, codexModelsEndpoint: null, usageEndpoint: null, subscriptionsEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    expect(http.calls).toHaveLength(0)
    expect(lastProvider(context).models).toEqual([])
    expect((await pluginLog()).warn.join("\n")).toContain("the listing is switched off")
    expect(context.handlers.usage).toBeDefined()
  })

  test("without a token and without `yc` the plugin reports a failed sign-in, stops there and stays usable", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, ycBin: join(temp, "no-yc-here") })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    expect(context.contractViolations).toEqual([])
    expect(context.providerAdds[0].info.settings!.apiKey).toBe("PENDING-YC-LOGIN")
    // The attempt broke before the browser was asked for: the state is `failed`, not `missing`.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "failed", method: "yc", providerID: "yandex-ai-studio" })
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; timedOut: boolean }
    expect(failure.timedOut).toBe(false)
    expect(failure.reason).toContain("no-yc-here")
    // The reason names the command, and the advice to the user follows it.
    expect(failure.reason).toContain("/yc-auth")
    // The failed attempt itself is reported once. What follows it is the settled
    // state of the plugin, not a failure to report: the background causes add nothing.
    expect((await pluginLog()).error.join("\n").match(/token refresh failed/g)).toHaveLength(1)
  })

  test.skipIf(!POSIX)("with autologin off, after a failed attempt the background causes start no new one, and /yc-auth does", async () => {
    // The fake `yc` answers with no token: the attempt fails.
    process.env.FAKE_YC_TOKEN = ""
    const ycLog = join(temp, "yc-stopped.log")
    process.env.FAKE_YC_LOG = ycLog
    const calls = () => (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length
    // The periodic check runs every 20 ms, so the test sees what it starts.
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ycBin: FAKE_YC,
      refreshIntervalMs: 20,
      subscriptionsEndpoint: null,
      autologin: false,
    })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    expect(calls()).toBe(1)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "failed", method: "yc", providerID: "yandex-ai-studio" })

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
    expect(calls()).toBe(1)
    expect((await pluginLog()).error.join("\n")).not.toContain("refresh during retry failed")
    expect(context.contractViolations).toEqual([])

    // The command /yc-auth is the way to a new attempt.
    process.env.FAKE_YC_TOKEN = "t0ken-fresh-0123456789-abcdef"
    await context.commands.get("yc-auth")!()
    expect(calls()).toBe(2)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", method: "yc", expiresAt: expect.any(Number), providerID: "yandex-ai-studio" })
    expect(reports(context, "success")).toHaveLength(1)
    expect(settings(context).apiKey).toBe("t0ken-fresh-0123456789-abcdef")
  })

  test.skipIf(!POSIX)("by default a periodic check starts a new attempt after a failed one", async () => {
    // The option `autologin` is on: the plugin goes on asking for a sign-in by
    // itself, as it did before the option existed.
    process.env.FAKE_YC_TOKEN = ""
    const ycLog = join(temp, "yc-again.log")
    process.env.FAKE_YC_LOG = ycLog
    const calls = () => (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length
    const context = await start({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, refreshIntervalMs: 20, subscriptionsEndpoint: null })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    await sleep(150)
    expect(calls()).toBeGreaterThan(1)
    // The state tells of the failure, except while a new attempt is running.
    expect(["failed", "refreshing"]).toContain((await context.handlers.status(undefined as never) as { state: string }).state)
  })

  test.skipIf(!POSIX)("after three browser sign-ins in a row the plugin asks no more by itself, and /yc-auth asks again", async () => {
    // The fake `yc` opens the "browser" every time; the plugin gives up on each after a moment.
    process.env.FAKE_YC_INTERACTIVE = "1"
    const ycLog = join(temp, "yc-attempts.log")
    process.env.FAKE_YC_LOG = ycLog
    const calls = () => (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ycBin: FAKE_YC,
      refreshIntervalMs: 20,
      subscriptionsEndpoint: null,
      // Long enough for `yc` to start and open the "browser" whatever the
      // load is: an attempt that has no time for that fails before the
      // browser, is not counted, and the limit is never reached.
      quietTimeoutMs: 1_000,
      interactiveTimeoutMs: 60,
    })
    await until("three attempts", () => context.emitted.filter((e) => e.name === "auth.failed").length >= 3)
    // The periodic check runs every 20 ms: were the plugin still asking, there would be more calls.
    await sleep(400)
    expect(calls()).toBe(3)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", method: "yc", providerID: "yandex-ai-studio" })
    const debug = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(debug.token.error).toContain("3 times in a row")
    expect(debug.token.error).toContain("/yc-auth")

    // The user asks: a new attempt, and the count starts again.
    void context.commands.get("yc-auth")!()
    await until("the fourth attempt", () => calls() >= 4)
  })

  test.skipIf(!POSIX)("the stage of the window of the sign-in: the browser opened is announced, and closing the window stops the sign-in", async () => {
    // The fake `yc` opens the "browser" and waits.
    process.env.FAKE_YC_INTERACTIVE = "1"
    const context = await start({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, interactiveTimeoutMs: 60_000, profile: "sandbox" })
    // How long the browser sign-in may take, and for what profile, comes with the stage: the window of the interface part shows it.
    await until("the browser", () => context.emitted.some((e) => e.name === "auth.stage"))
    expect(await context.handlers.stage(undefined as never)).toEqual({ stage: "browser", method: "yc", profile: "sandbox", timeoutMs: 60_000 })
    expect(context.emitted.filter((e) => e.name === "auth.stage")).toEqual([
      { name: "auth.stage", payload: { stage: "browser", method: "yc", profile: "sandbox", timeoutMs: 60_000 } },
    ])
    // The state is for the indicator in the status line alone.
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "interactive", method: "yc", providerID: "yandex-ai-studio" })
    // The window of /yc-debug names the stage of the window of the sign-in as the storage holds it.
    expect(await context.handlers.debug(undefined as never)).toMatchObject({ token: { state: "interactive", window: "browser" } })

    // The user closed the window: the stage says so, and the sign-in is cancelled.
    expect(await context.handlers.close(undefined as never)).toEqual({ stage: "closed", method: "yc", cancelled: true })
    await until("the cancelled sign-in", () => context.emitted.filter((e) => e.name === "auth.failed").length > 0)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "signed-out", method: "yc", providerID: "yandex-ai-studio" })
    expect(await context.handlers.debug(undefined as never)).toMatchObject({ token: { state: "signed-out", window: "closed" } })
    const failure = context.emitted.find((e) => e.name === "auth.failed")!.payload as { reason: string; timedOut: boolean; cancelled: boolean }
    expect(failure).toMatchObject({ timedOut: false, cancelled: true })
    expect(failure.reason).toContain("cancelled")
    // The record keeps saying that the user closed the window: nothing announced the closed window a second time.
    expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "closed", method: "yc", cancelled: true })
    expect(context.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)).toEqual(["browser", "closed"])
    expect(context.contractViolations).toEqual([])
    // A sign-in the user stopped is no failure in the log: the reason is named, once, as information.
    // The line is written when the round that asked for the token takes the refusal of the attempt, which is later than `auth.failed`.
    await untilPluginLog("info", "the sign-in was stopped by the user; there is no token")
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("the sign-in was stopped by the user; there is no token"))).toHaveLength(1)
    expect(log.error.filter((line) => line.includes("token refresh failed"))).toEqual([])

    // A window that is closed stays closed.
    expect(await context.handlers.close(undefined as never)).toEqual({ stage: "closed", method: "yc", cancelled: true })
    expect(context.emitted.filter((e) => e.name === "auth.stage")).toHaveLength(2)
  })

  test.skipIf(!POSIX)("the window of the sign-in is the same in two windows of one server: closed in one, it cancels the sign-in the other window leads", async () => {
    // The fake `yc` opens the "browser" and waits.
    process.env.FAKE_YC_INTERACTIVE = "1"
    // Two copies of the plugin, as OpenCode keeps one per directory; they share the storage and nothing else.
    const shared = new Map<string, unknown>()
    const first = await start({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, interactiveTimeoutMs: 60_000 }, shared)
    const second = await start({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, interactiveTimeoutMs: 60_000 }, shared)
    // One copy leads the sign-in (its `yc` holds the browser, so its state is `interactive`), the other waits for it under the refresh lock.
    // Both tell their windows the stage: the leading copy wrote it, the waiting one read it in the storage.
    await until("the browser in both windows", () => [first, second].every((c) => c.emitted.some((e) => e.name === "auth.stage")))
    const leader = (await first.handlers.status(undefined as never) as { state: string }).state === "interactive" ? first : second
    const waiter = leader === first ? second : first
    expect(leader.emitted.find((e) => e.name === "auth.stage")!.payload).toEqual({ stage: "browser", method: "yc", timeoutMs: 60_000 })
    // The copy that does not lead read the stage in the storage and told it to its own windows: no event between the copies is needed for that.
    expect(waiter.emitted.find((e) => e.name === "auth.stage")!.payload).toEqual({ stage: "browser", method: "yc", timeoutMs: 60_000 })
    // The stage is asked from the copy that does not lead: the answer is the same.
    expect(await waiter.handlers.stage(undefined as never)).toEqual({ stage: "browser", method: "yc", timeoutMs: 60_000 })

    // The user closes the window in the window that only waits: any copy of the plugin may answer the method.
    expect(await waiter.handlers.close(undefined as never)).toEqual({ stage: "closed", method: "yc", cancelled: true })
    expect(await leader.handlers.stage(undefined as never)).toEqual({ stage: "closed", method: "yc", cancelled: true })
    expect(waiter.emitted.filter((e) => e.name === "auth.stage").map((e) => (e.payload as { stage: string }).stage)).toEqual(["browser", "closed"])
    // The event of the bus of OpenCode reaches the copy that leads the sign-in: it cancels its `yc`.
    leader.send("rpc.yandex-ai-studio.auth.stage", { type: "rpc.yandex-ai-studio.auth.stage", data: { stage: "closed", method: "yc", cancelled: true } })
    await until("the cancelled sign-in", () => leader.emitted.some((e) => e.name === "auth.failed"))
    expect(leader.emitted.find((e) => e.name === "auth.failed")!.payload).toMatchObject({ cancelled: true, timedOut: false })
    // The window that waited for that sign-in asks for none by itself, and is told that the sign-in was cancelled.
    await until("the window that waited is told", () => waiter.emitted.some((e) => e.name === "auth.failed"))
    expect(waiter.emitted.find((e) => e.name === "auth.failed")!.payload).toMatchObject({
      cancelled: true,
      reason: expect.stringContaining("cancelled in another window of OpenCode"),
    })
    expect(await waiter.handlers.status(undefined as never)).toEqual({ state: "signed-out", method: "yc", providerID: "yandex-ai-studio" })
    expect(shared.get("failed-sign-in")).toMatchObject({ browser: true, cancelled: true, browserSignIns: 1 })
    expect(shared.get("sign-in-window")).toMatchObject({ stage: "closed", method: "yc", cancelled: true })
    expect([leader, waiter].map((c) => c.contractViolations)).toEqual([[], []])
    // The copy that waits for the sign-in of another window gets no token in setup(): it waits there for the first round of the listing, up to five seconds.
  }, 20_000)

  test.skipIf(!POSIX)("a 401 from the listing forces a new `yc` login and retries with the fresh token", async () => {
    const stale = "t0ken-stale-0123456789-abcdef"
    const fresh = "t0ken-fresh-0123456789-abcdef"
    const ycLog = join(temp, "yc-401.log")
    process.env.FAKE_YC_LOG = ycLog
    process.env.FAKE_YC_TOKEN = fresh
    const rejectStale = (call: HttpCall): Reply =>
      call.headers.authorization === `Bearer ${stale}` ? { status: 401, body: "token expired" } : { body: fixture("models-codex.json") }
    overrides["/models-codex"] = rejectStale
    const context = await start({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC }, { [STORAGE_KEY]: storedState(stale) })
    await settle(context)

    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: fresh })
    expect(settings(context).apiKey).toBe(fresh)
    expect(context.emitted).toContainEqual({
      name: "auth.succeeded",
      payload: { expiresAt: (context.storage.get(STORAGE_KEY) as { expiresAt: number }).expiresAt },
    })
    expect(http.calls.filter((c) => c.url.endsWith("/models-codex")).map((c) => c.headers.authorization)).toEqual([
      `Bearer ${stale}`,
      `Bearer ${fresh}`,
    ])
    expect(lastProvider(context).models.length).toBeGreaterThan(0)
    // The folder is configured, so `yc` is only asked for the token, exactly once.
    expect(readFileSync(ycLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).args)).toEqual([["iam", "create-token"]])
  })

  test("the first listing is ready when setup() returns", async () => {
    // `opencode run` looks its model up right after the plugins are loaded.
    const context = await start({ baseURL: BASE, folderId: FOLDER }, { [STORAGE_KEY]: storedState() })
    expect(lastProvider(context).models.length).toBeGreaterThan(0)
    expect(reports(context)).toEqual([])
  })

  test.skipIf(!POSIX)("setup() does not wait for the browser login", async () => {
    // The fake `yc` announces the login and then never finishes.
    process.env.FAKE_YC_INTERACTIVE = "1"
    // This login keeps the refresh lock until it ends: keep it away from the other tests.
    const otherLocks = join(temp, "interactive")
    mkdirSync(otherLocks)
    process.env.TMPDIR = otherLocks
    const started = Date.now()
    const context = await start({ baseURL: BASE, folderId: FOLDER, quietTimeoutMs: 20_000, interactiveTimeoutMs: 20_000 })
    process.env.TMPDIR = temp
    expect(Date.now() - started).toBeLessThan(3_000)
    await until("the login is announced", () => context.emitted.some((e) => e.name === "auth.stage" && (e.payload as { stage: string }).stage === "browser"))
    expect(lastProvider(context).models).toEqual([])
  })

  test.skipIf(!POSIX)("the folder id is taken from the yc profile", async () => {
    process.env.FAKE_YC_FOLDER = `${FOLDER}\n`
    try {
      const context = await start({ baseURL: BASE, ycBin: FAKE_YC, subscriptionsEndpoint: null }, { [STORAGE_KEY]: storedState() })
      await settle(context)
      expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
      expect(http.calls.some((c) => c.url.endsWith("/models-codex"))).toBe(true)
    } finally {
      delete process.env.FAKE_YC_FOLDER
    }
  })
})

describe("the window of the sign-in left open by a sign-in that is over", () => {
  /** A plugin with a valid saved sign-in: it starts no attempt of its own, so the lock of the refresh is free. */
  const saved = { [STORAGE_KEY]: storedState(STORED, "yc", theAccount(FOLDER)) }
  const windowOf = (stage: Record<string, unknown>) => ({ ...saved, "sign-in-window": { method: "yc", at: Date.now(), ...stage } })

  test("a window that says a sign-in is waited for is closed at the start: no process is behind it any more", async () => {
    // OpenCode was closed while the window said that the browser, or the account of the token, was waited for.
    for (const stage of [
      { stage: "browser", timeoutMs: 300_000 },
      { stage: "account" },
      { stage: "retry", reason: "The subscriptions did not answer" },
    ]) {
      const context = await start({ baseURL: BASE, folderId: FOLDER, usageEndpoint: null }, windowOf(stage))
      // The method `stage` waits for the end of the check, so no window is opened for a sign-in that is over.
      expect(await context.handlers.stage(undefined as never)).toEqual({ stage: "closed", method: "yc", cancelled: true })
      expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "closed", method: "yc" })
      expect(context.emitted.filter((e) => e.name === "auth.stage").map((e) => e.payload)).toEqual([{ stage: "closed", method: "yc", cancelled: true }])
      // No sign-in was started for it: the saved token is the one the plugin works with.
      expect(settings(context).apiKey).toBe(STORED)
      expect(context.contractViolations).toEqual([])
    }
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("left open by a sign-in that is over: the window is closed"))).toHaveLength(3)
  })

  test("the window with the reason of a failure is not touched: it stays until the user closes it", async () => {
    const failed = { stage: "error", method: "yc", reason: "yc is not installed", timedOut: false }
    const context = await start({ baseURL: BASE, folderId: FOLDER, usageEndpoint: null }, windowOf(failed))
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
      const waiting = { stage: "retry", method: "yc", reason: "The subscriptions did not answer" }
      const context = await start({ baseURL: BASE, folderId: FOLDER, usageEndpoint: null }, windowOf(waiting))
      expect(await context.handlers.stage(undefined as never)).toEqual(waiting)
      expect(context.storage.get("sign-in-window")).toMatchObject({ stage: "retry" })
      expect(context.emitted.filter((e) => e.name === "auth.stage")).toEqual([])
    } finally {
      rmSync(lock, { force: true })
    }
  })
})

describe("/yc-auth", () => {
  test.skipIf(!POSIX)("refreshes the token with `yc` and reports the new expiry", async () => {
    const fresh = "t0ken-fresh-0123456789-abcdef"
    process.env.FAKE_YC_TOKEN = fresh
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, profile: "sandbox", usageEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    await context.commands.get("yc-auth")!()
    // A token that is still valid by its expiry time is replaced anyway.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: fresh })
    expect(settings(context).apiKey).toBe(fresh)
    expect(reports(context, "success")).toHaveLength(1)
    expect(reports(context, "success")[0]).toContain("IAM token refreshed, valid until")
    expect(context.emitted.filter((e) => e.name === "auth.succeeded")).toHaveLength(1)
  })

  test.skipIf(!POSIX)("a failing `yc` is reported without a success toast", async () => {
    process.env.FAKE_YC_TOKEN = ""
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, usageEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    await context.commands.get("yc-auth")!()
    expect(reports(context, "success")).toEqual([])
    expect(reports(context, "error")[0]).toContain("Could not refresh the IAM token")
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: STORED })
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toHaveLength(1)
  })

  test.skipIf(!POSIX)("in a window that waits for the sign-in of another window, the command says so at once, and signs in when that window is done", async () => {
    const fresh = "t0ken-after-the-wait-0123456789"
    process.env.FAKE_YC_TOKEN = fresh
    // The lock of the refresh lives in the temp directory of the process: here it is the one of the test.
    const previous = process.env.TMPDIR
    process.env.TMPDIR = temp
    const lock = join(temp, `opencode-yandex-ai-studio-${process.getuid!()}.refresh.lock`)
    try {
      const context = await start(
        { baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, usageEndpoint: null, interactiveTimeoutMs: 2_000 },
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
      expect(settings(context).apiKey).toBe(fresh)
      expect(reports(context, "success")).toHaveLength(1)
      expect(context.contractViolations).toEqual([])
    } finally {
      process.env.TMPDIR = previous
      rmSync(lock, { force: true })
    }
  })

  test.skipIf(!POSIX)("with the OAuth sign-in the report of the command speaks of the sign-in, not of the IAM token", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...oauthOptions(fake) })
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)

    await context.commands.get("yc-auth")!()
    expect(reports(context, "success").at(-1)).toMatch(/^Signed in to Yandex AI Studio: the token is valid until /)
  })

  test.skipIf(!POSIX)("with the OAuth sign-in the report of a failed command speaks of the sign-in too", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    // The browser cannot be opened, so the sign-in ends with a timeout.
    process.env.FAKE_BROWSER = "never"
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      ...oauthOptions(fake),
      interactiveTimeoutMs: 200,
      autologin: false,
    })
    await until("the failed attempt", () => context.emitted.some((event) => event.name === "auth.failed"))

    await context.commands.get("yc-auth")!()
    const failed = reports(context, "error").filter((text) => text.startsWith("Could not sign in to Yandex AI Studio: "))
    expect(failed).toHaveLength(1)
    expect(reports(context, "success")).toEqual([])
  })
})

/**
 * The methods of the contract do what the commands of the server do: the
 * interface part asks for them when `/yc-auth` or `/yc-signout` is chosen in
 * the command palette, where no session is opened for a command of the server.
 */
describe("the signIn and signOut methods", () => {
  test.skipIf(!POSIX)("signIn does what /yc-auth does and answers with the report of the command; the report is not sent as an event", async () => {
    const fresh = "t0ken-fresh-0123456789-abcdef"
    const context = await start({ baseURL: BASE, folderId: FOLDER, usageEndpoint: null }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    process.env.FAKE_YC_TOKEN = fresh

    const answer = (await context.handlers.signIn(undefined as never)) as Report
    expect(answer).toEqual({ text: expect.stringMatching(/^IAM token refreshed, valid until /), variant: "success" })
    // The report goes to the window that asked, as the answer. Sent as an event as well, it would be shown twice.
    expect(reports(context)).toEqual([])
    // The token is new, and the event of the sign-in reaches every window as before.
    expect(settings(context).apiKey).toBe(fresh)
    expect(context.emitted.filter((event) => event.name === "auth.succeeded")).toHaveLength(1)
    expect(await context.handlers.status(undefined as never)).toEqual({ state: "valid", method: "yc", expiresAt: expect.any(Number), providerID: "yandex-ai-studio" })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("signOut does what /yc-signout does and answers with the report of the command; the report is not sent as an event", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...oauthOptions(fake) })
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)

    const answer = (await context.handlers.signOut(undefined as never)) as Report
    expect(answer).toEqual({
      text: "Signed out of Yandex AI Studio: its tokens are revoked. To sign in again run /yc-auth.",
      variant: "success",
    })
    expect(reports(context)).toEqual([])
    // The tokens are revoked, as the command does it.
    expect(signedInByOAuth(context)).toBe(false)
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out", method: "oauth" })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("a failed action answers with the report of the failure, and the attempt is told by its events as before", async () => {
    // No `yc` here: the action cannot make a token.
    const context = await start({ baseURL: BASE, folderId: FOLDER, ycBin: join(temp, "no-yc-here") }, { [STORAGE_KEY]: storedState() })
    await settle(context)

    const answer = (await context.handlers.signIn(undefined as never)) as Report
    expect(answer.variant).toBe("error")
    expect(answer.text).toMatch(/^Could not refresh the IAM token: /)
    expect(reports(context)).toEqual([])
    expect(context.emitted.some((event) => event.name === "auth.failed")).toBe(true)
    expect(context.contractViolations).toEqual([])
  })
})

/**
 * The account of the token decides what the plugin works with: the folder of
 * the subscriptions, the models of that folder and the quota. So a token
 * made another way is not taken, and a token that may belong to another
 * account makes the plugin ask again.
 */
describe("the account of the token", () => {
  /** Two accounts: AI Studio answers with the folder of the account of the token that asks. */
  const ONE = "t0ken-account-one-0123456789"
  const TWO = "t0ken-account-two-0123456789"
  const accountOfToken = (token: string) => (token.includes("account-two") ? "two" : "one")
  const accountOf = (call: HttpCall) => accountOfToken(call.headers.authorization ?? "")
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

  test.skipIf(!POSIX)("a token made by yc is not taken by the plugin that signs in with OAuth: it starts without one and signs in through the browser", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, folderId: FOLDER, ...oauthOptions(fake) }, { [STORAGE_KEY]: storedState() })
    // The record of yc is still in the storage, and the provider is registered without a token.
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)

    // Nothing was asked with the token of yc, and the log says why it was not taken.
    expect(http.calls.some((call) => call.headers.authorization?.includes(STORED))).toBe(false)
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("made another way"))).toEqual([
      'message="the saved token was made another way and is not taken" saved=yc method=oauth',
    ])
    // What the plugin saved is marked with its own way.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ method: "oauth" })
    expect(context.contractViolations).toEqual([])
  })

  /** A plugin that signs in with `yc` and has no `yc`: a saved token of another way must leave it without a token. */
  const notTaken = (saved: "oauth" | null) => async () => {
    // One instance per test: two in one process share the file of the refresh lock.
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, ycBin: join(temp, "no-yc-here"), usageEndpoint: null },
      { [STORAGE_KEY]: storedState(STORED, saved) },
    )
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    // No token: the provider has none, and nothing was sent with the saved one.
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "failed", method: "yc" })
    expect(http.calls).toHaveLength(0)
    // The log says once why the saved token was not taken.
    expect((await pluginLog()).info.filter((line) => line.includes("made another way"))).toEqual([
      `message="the saved token was made another way and is not taken" saved=${saved ?? "unknown"} method=yc`,
    ])
  }

  test("a token made by the OAuth sign-in is not taken by the plugin that signs in with yc", notTaken("oauth"))

  test("a record without the way, as an older version of the plugin saved it, is taken by nobody", notTaken(null))

  test.skipIf(!POSIX)("another token may be another account: the folder is asked for again, and the models, the header and the quota follow", async () => {
    subscriptionsOfTheAccount()
    process.env.FAKE_YC_TOKEN = ONE
    const context = await start({ baseURL: BASE, ycBin: FAKE_YC })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // `/yc-auth` with another account: `yc` gives the token of that account.
    process.env.FAKE_YC_TOKEN = TWO
    await context.commands.get("yc-auth")!()
    await settle(context)

    // The subscriptions were asked with each token once, and everything of the folder follows.
    const askedWith = (path: string) => http.calls.filter((call) => call.url.endsWith(path)).map((call) => call.headers.authorization)
    expect(askedWith("/subscriptions")).toEqual([`Bearer ${ONE}`, `Bearer ${TWO}`])
    expect(askedWith("/api/codex/usage")).toEqual([`Bearer ${ONE}`, `Bearer ${TWO}`])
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
    process.env.FAKE_YC_TOKEN = ONE
    const context = await start({ baseURL: BASE })
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // `/yc-auth` with the token of another account, and the subscriptions do not answer for it: the token in use is not replaced yet, and the window of the sign-in says what is asked again.
    answering = false
    process.env.FAKE_YC_TOKEN = TWO
    const forced = context.commands.get("yc-auth")!()
    await until("the request asked again", () => http.calls.filter((c) => c.url.endsWith("/subscriptions")).length === 2)
    expect(context.emitted.find((e) => e.name === "auth.stage")!.payload).toMatchObject({ stage: "retry", reason: expect.stringContaining("subscriptions did not answer") })
    expect(settings(context).apiKey).toBe(ONE)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // The subscriptions answer: the sign-in ends with the token of that account and its folder.
    answering = true
    await forced
    await settle(context)
    expect(settings(context).apiKey).toBe(TWO)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-two" })
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: TWO, account: { folderId: "folder-two" } })
  })

  test.skipIf(!POSIX)("a token of /yc-auth whose account has no subscription with a folder is not taken: the command says so, and the previous account goes on working", async () => {
    overrides["/subscriptions"] = (call) => ({
      body: { subscriptions: accountOf(call) === "two" ? [] : [{ id: "sub", folder_id: "folder-one" }] },
    })
    process.env.FAKE_YC_TOKEN = ONE
    const context = await start({ baseURL: BASE })
    await settle(context)
    const modelsBefore = lastProvider(context).models.map((m) => String(m.id))
    expect(modelsBefore.length).toBeGreaterThan(0)

    process.env.FAKE_YC_TOKEN = TWO
    await context.commands.get("yc-auth")!()
    expect(reports(context, "error")).toEqual([expect.stringContaining("account has no subscription with a folder")])
    await settle(context)
    // The token was not saved, and the models are those of the folder that stays in use.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: ONE })
    expect(settings(context).apiKey).toBe(ONE)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })
    expect(lastProvider(context).models.map((m) => String(m.id))).toEqual(modelsBefore)
  })

  test("a token that another copy of the plugin made is followed as well, with the account it was saved with: the subscriptions are not asked", async () => {
    // This copy has the token of the first account, which is about to end (`safetyMs: 0`), and no `yc` of its own: the periodic check then takes the token that is in the storage, as another copy made it.
    const context = await start(
      { baseURL: BASE, ycBin: join(temp, "no-yc-here"), safetyMs: 0, refreshIntervalMs: 100 },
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
    // This copy has the token saved and no `yc` of its own.
    const first = await start({ baseURL: BASE, ycBin: join(temp, "no-yc-here") }, { [STORAGE_KEY]: saved(ONE) })
    await settle(first)
    expect(settings(first).headers).toEqual({ "OpenAI-Project": "folder-one" })

    // A copy that starts later, like a window opened after this one: the same storage.
    const later = await start({ baseURL: BASE, ycBin: join(temp, "no-yc-here") }, first.storage)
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
    // The token lives a moment only: the periodic check asks `yc` for another one.
    const AGAIN = `${ONE}-again`
    process.env.FAKE_YC_TOKEN = ONE
    const context = await start({ baseURL: BASE, ycBin: FAKE_YC, tokenTtlMs: 60, safetyMs: 0, refreshIntervalMs: 20 })
    await settle(context)
    expect(askedSubscriptionsWith()).toEqual([`Bearer ${ONE}`])

    // `yc` gives another token of the same account: the folder stays, and nothing is asked for it.
    process.env.FAKE_YC_TOKEN = AGAIN
    await until("the new token", () => settings(context).apiKey === AGAIN)
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": "folder-one" })
    expect(askedSubscriptionsWith()).toEqual([`Bearer ${ONE}`])
    // The account is kept for the new token as well: its record has it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: AGAIN, account: { folderId: "folder-one" } })
  })

  test("the event of the contract makes this copy read the shared sign-in at once: the token and the folder of another account", async () => {
    subscriptionsOfTheAccount()
    // This window has the token of the first account and no `yc` of its own: nothing can be asked here.
    const context = await start({ baseURL: BASE, ycBin: join(temp, "no-yc-here") }, { [STORAGE_KEY]: saved(ONE) })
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
    context.storage.set("signed-out", { at: Date.now(), method: "yc" })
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
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, ...oauthOptions(fake) })
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)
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
    const context = await start({ baseURL: BASE, ycBin: join(temp, "no-yc-here") }, { [STORAGE_KEY]: saved(ONE) }, sessionsOfTheFirstFolder())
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
      { baseURL: BASE, ycBin: join(temp, "no-yc-here") },
      { ...savedListOfTheFirstFolder, [STORAGE_KEY]: saved(TWO) },
      sessionsOfTheFirstFolder(),
    )
    context.pages.size = 2
    await until("the sessions of the models of the first folder moved", () => context.modelSwitches.length === movedToTheSecondFolder.length)
    expect(context.modelSwitches).toEqual(movedToTheSecondFolder)
  })

  test.skipIf(!POSIX)("the window of /yc-debug shows the refresh token as the storage holds it now, whatever copy of the plugin saved it", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, ...oauthOptions(fake) })
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)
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
    // This window has the token of the first account and no `yc` of its own: nothing can be asked here.
    const { context, tick } = await startedWithWindowTick({ baseURL: BASE, ycBin: join(temp, "no-yc-here") }, { [STORAGE_KEY]: saved(ONE) })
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
    context.storage.set("signed-out", { at: Date.now(), method: "yc" })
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
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({ baseURL: BASE, ...oauthOptions(fake) })
    await until("the sign-in", () => signedInByOAuth(context))
    await settle(context)
    // The folder came from the subscription of the account, and its quota is known.
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    // The token is saved with the account of it.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ method: "oauth", account: { folderId: FOLDER } })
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
      { baseURL: BASE, folderId: FOLDER, codexModelsEndpoint: null },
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
      { baseURL: BASE, folderId: FOLDER, usageEndpoint: null, codexModelsEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const result = (await context.handlers.refreshUsage(undefined as never)) as UsageRefresh
    expect(result).toEqual({ usage: null, error: "Could not get the usage data: the usage endpoint is switched off" })
    expect(context.contractViolations).toEqual([])
    // The window of /yc-usage is drawn by the interface part; outside it the command has nothing to show.
    expect(context.commands.has("yc-usage")).toBe(false)
    expect(context.commands.has("yc-auth")).toBe(true)
  })
})

describe("the debug method", () => {
  test("returns the options, the folder and its source, the token state, the models and the usage", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, profile: "sandbox" }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])

    // The options as they were passed, including the two the harness adds (the fake `yc`, Yandex Cloud switched off), and nothing derived from them.
    expect(report.options).toEqual({ baseURL: BASE, folderId: FOLDER, profile: "sandbox", ycBin: FAKE_YC, yandexCloudEndpoint: null })
    expect(report.subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
    expect(Object.keys(report)).toEqual(["options", "subscription", "token", "models", "usage", "log"])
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
    })
    expect(report.usage).toEqual((await context.handlers.usage(undefined as never)) as DebugReport["usage"])
  })

  test("the keys that are not options of this version are kept apart from the options and named once in the log", async () => {
    const context = await start(
      // A removed option, an option this plugin never had, and one set to nothing.
      { baseURL: BASE, folderId: FOLDER, modelsEndpoint: null, modelPrefixes: {}, quietTimeoutMs: undefined },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])

    // Only the options this version reads; the others are named apart, sorted.
    expect(report.options).toEqual({ baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, yandexCloudEndpoint: null })
    expect(report.unknownOptions).toEqual(["modelPrefixes", "modelsEndpoint"])
    // The log says it once, so that it is found without the window.
    const said = (await pluginLog()).warn.filter((line) => line.includes("does not read"))
    expect(said).toEqual(['message="options this version does not read" options="modelPrefixes, modelsEndpoint"'])
  })

  test.skipIf(!POSIX)("the option authMethod with a value this version does not know: it is named once in the log, and the plugin signs in with yc", async () => {
    process.env.FAKE_YC_TOKEN = "t0ken-fresh-0123456789-abcdef"
    const context = await start({ baseURL: BASE, folderId: FOLDER, authMethod: "google" })
    await settle(context)

    expect(context.contractViolations).toEqual([])
    // The value stays among the options of the window: it is what the config says.
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.options.authMethod).toBe("google")
    // The log names the value once, so that it is found without the window.
    const said = (await pluginLog()).warn.filter((line) => line.includes("authMethod is not understood"))
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('message="the option authMethod is not understood; signing in with yc"')
    expect(said[0]).toContain("google")
    // The token still comes from yc.
    expect(context.storage.get(STORAGE_KEY)).toMatchObject({ token: "t0ken-fresh-0123456789-abcdef" })
  })

  test.skipIf(!POSIX)("the option authMethod is oauth: the plugin signs in through the browser, keeps the refresh token and does not run yc", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    // The browser is the fake one: it signs in at once, the way a person would.
    process.env.BROWSER = FAKE_BROWSER
    const ycLog = join(temp, "yc-oauth.log")
    process.env.FAKE_YC_LOG = ycLog
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      authMethod: "oauth",
      oauthBaseURL: fake.issuer,
      iamBaseURL: fake.iamBaseURL,
      oauthCallbackPort: 0,
    })
    await until("the sign-in", () => context.storage.get(STORAGE_KEY) !== undefined)
    await settle(context)

    expect(context.contractViolations).toEqual([])
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("the way to sign in is chosen"))).toEqual([
      'message="the way to sign in is chosen" method=oauth',
    ])
    // The token comes from the sign-in server and is accepted by the services.
    const token = (context.storage.get(STORAGE_KEY) as { token: string }).token
    expect(fake.accepts(token)).toBe(true)
    expect(fake.requests.filter((request) => request.path === "/oauth/token")).toHaveLength(1)
    // `yc` was not run: not for the token, and not for the folder either.
    expect(existsSync(ycLog)).toBe(false)
    expect(context.storage.get("oauth-sign-in")).toMatchObject({ refreshToken: expect.any(String) })
    // The state and the window of `/yc-debug` name the way and what it keeps; there is no profile.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "valid", method: "oauth" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.token).toMatchObject({
      state: "valid",
      method: "oauth",
      refresh: "present",
      refreshedAt: expect.any(Number),
      key: "present",
    })
    expect(report.options).toMatchObject({ authMethod: "oauth", oauthCallbackPort: 0 })
    expect(context.emitted.find((event) => event.name === "auth.stage")?.payload).toMatchObject({ stage: "browser", method: "oauth" })
    expect(context.emitted.find((event) => event.name === "auth.stage")?.payload).not.toHaveProperty("profile")
    // Nothing of the sign-in that is a secret is in the log.
    const saved = context.storage.get("oauth-sign-in") as { refreshToken: string }
    expect(JSON.stringify(log).includes(saved.refreshToken)).toBe(false)
  })

  test.skipIf(!POSIX)("the option authMethod is oauth: /yc-signout revokes the tokens, forgets the sign-in, and the plugin asks for no new one", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      authMethod: "oauth",
      oauthBaseURL: fake.issuer,
      iamBaseURL: fake.iamBaseURL,
      oauthCallbackPort: 0,
    })
    await until("the sign-in", () => context.storage.get(STORAGE_KEY) !== undefined)
    await settle(context)
    const token = (context.storage.get(STORAGE_KEY) as { token: string }).token

    await context.commands.get("yc-signout")!()
    await settle(context)

    // The server revoked both tokens, and the plugin forgot the sign-in. The access
    // token was asked for afresh first (the one the plugin knew may have ended), so both are revoked.
    expect(fake.accepts(token)).toBe(false)
    expect(fake.requests.filter((request) => request.path === "/iam/v1/tokens:revoke")).toHaveLength(2)
    expect(fake.requests.filter((request) => request.path === "/iam/v1/refreshTokens:revoke")).toHaveLength(1)
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
    expect(context.storage.get("oauth-sign-in")).toEqual({})
    expect(reports(context, "success")[0]).toContain("Signed out of Yandex AI Studio")
    // The token that was revoked is not sent any more, and the quota of the account is not shown.
    expect(settings(context).apiKey).toBe("PENDING-YC-LOGIN")
    expect(await context.handlers.usage(undefined as never)).toBeNull()
    // The state is `signed-out` and the window of `/yc-debug` shows nothing kept.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out", method: "oauth" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.token).toMatchObject({ state: "signed-out", method: "oauth", refresh: "none", key: "not created yet" })
    // No browser opened by itself, and the key of the sign-in is gone.
    expect(fake.requests.filter((request) => request.path === "/oauth/authorize")).toHaveLength(1)
    expect(existsSync(dpopKeyFile())).toBe(false)
    const log = await pluginLog()
    expect(log.info.filter((line) => line.includes("the user signed out"))).toHaveLength(1)
    expect(log.info.filter((line) => line.includes("oauth token revoked"))).toHaveLength(1)
    expect(context.contractViolations).toEqual([])
  })

  test("the command /yc-signout exists only with the OAuth sign-in: the sign-in of yc belongs to yc", async () => {
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start(
      { baseURL: BASE, folderId: FOLDER, ycBin: FAKE_YC, usageEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )
    await settle(context)
    expect(context.commands.get("yc-signout")).toBeUndefined()
    expect(context.commands.get("yc-auth")).toBeDefined()
  })

  test.skipIf(!POSIX)("the option authMethod is oauth and the browser cannot be opened: the sign-in ends with a timeout that names the reason", async () => {
    const fake = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    cleanups.push(() => fake.close())
    passthrough = fake.issuer
    process.env.BROWSER = FAKE_BROWSER
    process.env.FAKE_BROWSER = "never"
    const context = await start({
      baseURL: BASE,
      folderId: FOLDER,
      authMethod: "oauth",
      oauthBaseURL: fake.issuer,
      iamBaseURL: fake.iamBaseURL,
      oauthCallbackPort: 0,
      interactiveTimeoutMs: 200,
      autologin: false,
    })
    await until("the failed attempt", () => context.emitted.some((event) => event.name === "auth.failed"))

    expect(context.contractViolations).toEqual([])
    const failed = context.emitted.find((event) => event.name === "auth.failed")!.payload
    expect(failed).toMatchObject({ method: "oauth", timedOut: true })
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "signed-out", method: "oauth" })
    expect(context.storage.get(STORAGE_KEY)).toBeUndefined()
  })

  test.skipIf(!POSIX)("without the option authMethod nothing is said about it, and the way to sign in is yc", async () => {
    process.env.FAKE_YC_TOKEN = "t0ken-fresh-0123456789-abcdef"
    const context = await start({ baseURL: BASE, folderId: FOLDER })
    await settle(context)

    const log = await pluginLog()
    expect(log.warn.filter((line) => line.includes("authMethod"))).toEqual([])
    expect(log.info.filter((line) => line.includes("the way to sign in is chosen"))).toEqual([
      'message="the way to sign in is chosen" method=yc'
    ])
  })
  test.skipIf(!POSIX)("names the folder found in the subscriptions, its source and the subscription itself", async () => {
    // The sign-in asks the subscriptions for the account of the token: the folder comes with the token.
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE })
    await settle(context)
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
      process.env.FAKE_YC_TOKEN = STORED
      const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD })
      await settle(context)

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
      await flush()
      jest.useRealTimers()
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
      const context = await start({ baseURL: BASE, folderId: FOLDER, yandexCloudEndpoint: CLOUD, ycBin: join(temp, "no-yc-here") })
      await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))

      expect((await debug(context)).subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
      expect(cloudCalls()).toEqual([])
    })

    test("without a folder there is nothing to name", async () => {
      cloudAnswers()
      // A token without an account, and nothing that could name a folder: the yc profile names none, and the subscriptions are switched off.
      const context = await start({ baseURL: BASE, yandexCloudEndpoint: CLOUD, subscriptionsEndpoint: null }, { [STORAGE_KEY]: storedState(STORED, "yc", undefined) })
      // The record is not taken, and there is no `yc` to sign in with: no folder comes.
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
      ycBin: join(temp, "no-yc-here"),
      usageEndpoint: null,
      codexModelsEndpoint: null,
    })
    await until("the failed attempt", () => context.emitted.some((e) => e.name === "auth.failed"))
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(context.contractViolations).toEqual([])
    // No token, and the attempt to get one broke before the browser was asked for.
    expect(report.token).toEqual({
      state: "failed",
      method: "yc",
      refreshing: false,
      window: "closed",
      browserSignIns: 0,
      error: expect.stringContaining("no-yc-here"),
    })
    expect(report.token).not.toHaveProperty("preview")
    // The endpoints were switched off, and that is how the options say it.
    expect(report.options).toMatchObject({ usageEndpoint: null, codexModelsEndpoint: null })
    expect(report.subscription).toEqual({ folder: { id: FOLDER, source: "option" } })
    expect(report.usage).toBeNull()
    // The quota is missing because the endpoint is switched off, and the report says so.
    expect(report.usageError).toBe("the usage endpoint is switched off")
  })

  test("names why there is no quota, when the plugin knows it", async () => {
    const debugOf = async (context: FakeContext) => (await context.handlers.debug(undefined as never)) as DebugReport

    // There is no token to ask with.
    const signedOut = await start({ baseURL: BASE, folderId: FOLDER, ycBin: join(temp, "no-yc-here"), codexModelsEndpoint: null })
    await until("the failed attempt", () => signedOut.emitted.some((e) => e.name === "auth.failed"))
    expect(await debugOf(signedOut)).toMatchObject({ usage: null, usageError: "there is no token to ask with; sign in with the /yc-auth command" })
    expect(signedOut.contractViolations).toEqual([])

    // The request failed: its message, the same that the window of `/yc-usage` reads after the words of its own.
    overrides["/api/codex/usage"] = () => ({ status: 500, body: "boom" })
    const failed = await start({ baseURL: BASE, folderId: FOLDER, codexModelsEndpoint: null }, { [STORAGE_KEY]: storedState() })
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
    context.storage.set("signed-out", { at: Date.now(), method: "yc" })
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
    context.storage.set("failed-sign-in", { at: Date.now(), browser: true, browserSignIns: 2, method: "yc" })
    expect(await count()).toBe(2)
    // The count of another way of signing in is not the count of this plugin.
    context.storage.set("failed-sign-in", { at: Date.now(), browser: true, browserSignIns: 3, method: "oauth" })
    expect(await count()).toBe(0)
    expect(context.contractViolations).toEqual([])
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
    const { fire } = await withHook({ usageEndpoint: null })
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

  // The tests that replace the token run the fake `yc`, which works on POSIX systems only.
  test.skipIf(!POSIX)("a 401 replaces the token the API refused and repeats the request right away; nothing is wrong with the sign-in itself", async () => {
    const fresh = "t0ken-replaced-0123456789"
    process.env.FAKE_YC_TOKEN = fresh
    const ycLog = join(temp, "yc-renewed.log")
    process.env.FAKE_YC_LOG = ycLog
    const calls = () => (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length
    const { context, fire } = await withHook({})
    expect(await fire(error401)).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).toBe(fresh)
    // The request never goes again with the token the API already refused: each such retry gets another one.
    expect(await fire(error401, 2)).toEqual({ retry: true, delay: 500 })
    expect(calls()).toBe(2)
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toEqual([])
  })

  test("a 401 in a window that still has a token another window replaced takes the token of the storage: yc is not run", async () => {
    // The window kept the token of an account that signed out in another window, and that token is revoked.
    // Another window signed in since: its token is in the storage.
    process.env.FAKE_YC_TOKEN = ""
    const ycLog = join(temp, "yc-not-run.log")
    process.env.FAKE_YC_LOG = ycLog
    // The file appears with the first call of `yc`: without it there was none.
    const calls = () => (existsSync(ycLog) ? (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length : 0)
    const { context, fire } = await withHook({})
    const ELSEWHERE = "t0ken-another-window-0123456789"
    context.storage.set(STORAGE_KEY, storedState(ELSEWHERE))
    expect(await fire(error401)).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).toBe(ELSEWHERE)
    expect(calls()).toBe(0)
    expect(context.emitted.filter((e) => e.name === "auth.failed")).toEqual([])
  })

  test.skipIf(!POSIX)("a 401 after a failed attempt, with `autologin` off, starts nothing: the request is not repeated", async () => {
    process.env.FAKE_YC_TOKEN = ""
    const ycLog = join(temp, "yc-autologin-off.log")
    process.env.FAKE_YC_LOG = ycLog
    const calls = () => (readFileSync(ycLog, "utf8").match(/"iam"/g) ?? []).length
    const { context, fire } = await withHook({ autologin: false })
    // The API refuses the stored token: another one is asked for once, and `yc` has none.
    expect(await fire(error401)).toEqual({ retry: false })
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "failed" })
    expect(calls()).toBe(1)
    // From here the plugin makes no attempt of its own: the status line keeps the advice to run `/yc-auth`.
    expect(await fire(error401)).toEqual({ retry: false })
    expect(calls()).toBe(1)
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
    process.env.FAKE_YC_TOKEN = "t0ken-replaced-0123456789"
    const { context, fire } = await withHook({})
    expect(await fire({ message: "Unauthorized" })).toEqual({ retry: true, delay: 500 })
    expect(settings(context).apiKey).toBe("t0ken-replaced-0123456789")
  })
})

describe("cleanup", () => {
  test("stops the background work", async () => {
    const context = await start({ baseURL: BASE, folderId: FOLDER, refreshIntervalMs: 20 }, { [STORAGE_KEY]: storedState() })
    await settle(context)
    cleanups.pop()!()
    const reloads = context.reloads()
    await sleep(80)
    expect(context.reloads()).toBe(reloads)
  })
})

// ---- the saved model list ----

const INVENTORY_KEY = "model-inventory"
const MINUTE_MS = 60_000
const idsOf = (context: FakeContext) => lastProvider(context).models.map((m) => String(m.id))
const pathsCalled = () => http.calls.map((c) => c.url.slice(ENDPOINT.length))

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
    process.env.FAKE_YC_TOKEN = STORED
    // The folder is unknown until the sign-in ends, so the saved list is offered first.
    const context = await start({ baseURL: BASE }, await savedListOf("folder-old"))
    // Offered at the first registration, while the folder is still unknown.
    expect(String(context.providerAdds[0].models[0].id)).toContain("/folder-old/")
    await settle(context)
    // Model ids carry the folder: a list of another folder must not stay.
    expect(idsOf(context).length).toBeGreaterThan(0)
    for (const id of idsOf(context)) expect(id).toContain(`/${FOLDER}/`)
    expect(savedIn(context).folderId).toBe(FOLDER)
  })

  test.skipIf(!POSIX)("stays offered while the sign-in finds no folder: like after a sign-out, the models of a session must not vanish", async () => {
    overrides["/subscriptions"] = () => ({ body: { subscriptions: [] } })
    process.env.FAKE_YC_TOKEN = STORED
    const context = await start({ baseURL: BASE }, await storageWithSavedList())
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

  test.skipIf(!POSIX)("reports the saved token from the start, before `yc` has answered", async () => {
    // `yc` is slow to tell the folder, so the first round has not started yet.
    process.env.FAKE_YC_CONFIG_DELAY_MS = "600"
    const context = await start(
      { baseURL: BASE, ycBin: FAKE_YC, codexModelsEndpoint: null, models: ["m1"], subscriptionsEndpoint: null },
      { [STORAGE_KEY]: storedState() },
    )

    // The token is saved and valid: it is reported as that, not as missing.
    expect(await context.handlers.status(undefined as never)).toMatchObject({ state: "valid" })
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.token).toMatchObject({ state: "valid", refreshing: false, preview: `${STORED.slice(0, 6)}…(${STORED.length})` })
    // The folder is still being looked for: it is not "not found" yet.
    expect(report.subscription).toEqual({ folder: null, folderPending: true })

    // After the first round the folder is nowhere: now it is not found, and nothing is pending.
    const subscriptionAfterTheRound = async () =>
      ((await context.handlers.debug(undefined as never)) as DebugReport).subscription
    for (let i = 0; i < 1_000 && (await subscriptionAfterTheRound()).folderPending !== undefined; i++) await sleep(5)
    expect(await subscriptionAfterTheRound()).toEqual({ folder: null })
    expect(context.contractViolations).toEqual([])
  })

  test.skipIf(!POSIX)("is there before `yc` has told the folder", async () => {
    // `yc` is slow to answer; the provider must not wait for it.
    process.env.FAKE_YC_CONFIG_DELAY_MS = "600"
    process.env.FAKE_YC_FOLDER = FOLDER
    const ids = savedList(await storageWithSavedList()).models.map((m) => m.id)
    const context = await start({ baseURL: BASE, ycBin: FAKE_YC, subscriptionsEndpoint: null }, await storageWithSavedList())
    // The first registration: the saved models, and no folder yet.
    expect(context.providerAdds[0].models.map((m) => String(m.id))).toEqual(ids)
    expect(context.providerAdds[0].info.settings!.headers).toBeUndefined()
    await settle(context)
    expect(settings(context).headers).toEqual({ "OpenAI-Project": FOLDER })
    expect(idsOf(context)).toEqual(ids)
  })
})

const FRESH = "t0ken-fresh-0123456789-abcdef"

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

  // The fake `yc` is started as an executable, which needs a shebang: POSIX only.
  test.skipIf(!POSIX)("with OPENCODE_LOG_LEVEL=debug the steps of the token manager are written as well, with the token only as its beginning", async () => {
    process.env.OPENCODE_LOG_LEVEL = "debug"
    // No token in storage: `yc` gives one, and the token manager tells the log about it.
    process.env.FAKE_YC_TOKEN = FRESH
    const context = await start({ baseURL: BASE, folderId: FOLDER })
    await settle(context)
    const report = (await context.handlers.debug(undefined as never)) as DebugReport
    expect(report.log.level).toBe("DEBUG")
    const log = await pluginLog()
    expect(log.debug.join("\n")).toMatch(/message="(yc returned a token|token refreshed)"/)
    // Every token in the log is its beginning and its length, never the token.
    const tokens = [...`${log.debug.join("\n")}\n${log.info.join("\n")}\n${log.warn.join("\n")}\n${log.error.join("\n")}`.matchAll(/token=("[^"]*"|\S+)/g)]
    expect(tokens.length).toBeGreaterThan(0)
    for (const [, token] of tokens) expect(token.replace(/^"|"$/g, "")).toBe(redact(FRESH))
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
    expect(debug).toContain(`message="options set" options="[\\"baseURL\\",\\"folderId\\",\\"yandexCloudEndpoint\\",\\"ycBin\\"]"`)
    expect(debug).toMatch(/message="api request answered" endpoint=\S+\/models-codex status=200/)
    expect(debug).toMatch(/message="api request answered" endpoint=\S+\/api\/codex\/usage status=200/)
    expect(debug).toContain('message="model listing fetched"')
    expect(debug).toContain('message="usage fetched"')
    expect(debug).toMatch(/message="event emitted to the interface part" event=usage\.updated/)
    // The unload is the last line: the lines that wait are written before the log is closed.
    for (const cleanup of cleanups.splice(0)) cleanup()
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
    context.storage.set("signed-out", { at: Date.now(), method: "yc" })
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
