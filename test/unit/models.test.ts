import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  ApiHttpError,
  fetchCodexModels,
  fetchCodexUsage,
  fetchModels,
  fetchSubscriptions,
} from "../../src/models.js"
import { ENDPOINT, FOLDER, fixture, stubFetch, TOKEN, type FetchStub, type Reply } from "./helpers/http.js"

const stubs: FetchStub[] = []
/** One rate-limit window as the raw API reports it. */
interface RawWindow {
  used_percent: number
  reset_after_seconds: number
  reset_at: number
}
function stub(handler: Parameters<typeof stubFetch>[0]): FetchStub {
  const s = stubFetch(handler)
  stubs.push(s)
  return s
}
afterEach(() => {
  // Newest first: a stub may lie under a newer one.
  for (const s of stubs.splice(0).reverse()) s.restore()
  jest.useRealTimers()
})

/**
 * Lets the promises of the finished attempt settle before the fake clock
 * moves: Bun fires timers synchronously, before pending microtasks run.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

describe("fetchSubscriptions", () => {
  test("sends the bearer token without a folder header and maps the fields", async () => {
    const s = stub(() => ({ body: fixture("subscriptions.json") }))
    const subs = await fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN)
    expect(s.calls).toHaveLength(1)
    expect(s.calls[0].url).toBe(`${ENDPOINT}/subscriptions`)
    expect(s.calls[0].headers).toEqual({ authorization: `Bearer ${TOKEN}`, accept: "application/json" })
    expect(subs).toEqual([
      {
        id: "assfixturesubscription",
        cloudId: "yc.fixtures.cloud",
        folderId: FOLDER,
        organizationId: "yc.organization-manager.fixtures",
        tariffId: "assfixturestariff0000",
        // Every field of the answer stays for the debug window.
        raw: {
          id: "assfixturesubscription",
          cloud_id: "yc.fixtures.cloud",
          folder_id: FOLDER,
          organization_id: "yc.organization-manager.fixtures",
          created_at: "2026-01-01T00:00:00.000000Z",
          tariff_id: "assfixturestariff0000",
        },
      },
    ])
  })

  test("drops entries without an id and tolerates a missing list", async () => {
    stub(() => ({
      body: { subscriptions: [{ id: "a", folder_id: "f1" }, { folder_id: "no-id" }, { id: 7, cloud_id: 42 }] },
    }))
    expect(await fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN)).toEqual([
      { id: "a", cloudId: "", folderId: "f1", organizationId: undefined, tariffId: undefined, raw: { id: "a", folder_id: "f1" } },
      // A field that is not a string becomes its JSON text.
      { id: "7", cloudId: "42", folderId: "", organizationId: undefined, tariffId: undefined, raw: { id: "7", cloud_id: "42" } },
    ])
    stub(() => ({ body: {} }))
    expect(await fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN)).toEqual([])
  })

  test("retries a 5xx twice and then succeeds", async () => {
    jest.useFakeTimers()
    let attempt = 0
    const s = stub(() => (++attempt < 3 ? { status: 500, body: "internal server error" } : { body: { subscriptions: [] } }))
    const promise = fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN)
    await settle()
    await jest.advanceTimersByTime(2_000)
    expect((await promise).length).toBe(0)
    expect(s.calls).toHaveLength(3)
  })

  test("waits 500 ms before the second attempt and 1 s before the third", async () => {
    jest.useFakeTimers()
    jest.setSystemTime(0)
    const times: number[] = []
    stub(() => {
      times.push(Date.now())
      return { status: 503 }
    })
    const promise = fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN).catch((err: unknown) => err)
    await settle()
    await jest.advanceTimersByTime(499)
    expect(times).toEqual([0])
    await jest.advanceTimersByTime(2)
    expect(times).toEqual([0, 500])
    // The second pause is twice as long as the first one: 900 ms is not enough for it.
    await settle()
    await jest.advanceTimersByTime(900)
    expect(times).toEqual([0, 500])
    await jest.advanceTimersByTime(200)
    expect(times).toHaveLength(3)
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1_000)
    await settle()
    await jest.advanceTimersByTime(2_000)
    expect(await promise).toBeInstanceOf(ApiHttpError)
  })

  test("gives up after three 5xx answers and throws the last status", async () => {
    jest.useFakeTimers()
    const s = stub(() => ({ status: 502, body: "bad gateway" }))
    const promise = fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN).catch((err: unknown) => err)
    await settle()
    await jest.advanceTimersByTime(2_000)
    const err = (await promise) as ApiHttpError
    expect(err).toBeInstanceOf(ApiHttpError)
    expect(err.status).toBe(502)
    expect(s.calls).toHaveLength(3)
  })

  test.each([401, 403, 404, 429])("does not retry HTTP %i", async (status) => {
    const s = stub(() => ({ status }))
    const err = (await fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN).catch((e: unknown) => e)) as ApiHttpError
    expect(err.status).toBe(status)
    expect(s.calls).toHaveLength(1)
  })

  test("a request that hangs is aborted by the timeout", async () => {
    stub(() => new Promise<Reply>(() => {}))
    const err = (await fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN, { timeoutMs: 20 }).catch((e: unknown) => e)) as Error
    expect(err.name).toBe("AbortError")
  })

  test("a caller's abort signal stops the request", async () => {
    stub(() => new Promise<Reply>(() => {}))
    const controller = new AbortController()
    const promise = fetchSubscriptions(`${ENDPOINT}/subscriptions`, TOKEN, { signal: controller.signal })
    controller.abort()
    expect(((await promise.catch((e: unknown) => e)) as Error).name).toBe("AbortError")
  })
})

describe("HTTP errors", () => {
  test("carry the status, the endpoint and a redacted token", async () => {
    stub(() => ({ status: 403, body: "x".repeat(400) }))
    const err = (await fetchModels(`${ENDPOINT}/models`, TOKEN).catch((e: unknown) => e)) as ApiHttpError
    expect(err).toBeInstanceOf(ApiHttpError)
    expect(err.status).toBe(403)
    expect(err.message).toContain(`${ENDPOINT}/models → HTTP 403`)
    expect(err.message).toContain(`token=${TOKEN.slice(0, 6)}…`)
    expect(err.message).not.toContain(TOKEN)
    expect(err.message).toContain("x".repeat(300))
    expect(err.message).not.toContain("x".repeat(301))
  })

  test("a response without a body is reported", async () => {
    stub(() => ({ status: 500, body: "" }))
    const err = (await fetchModels(`${ENDPOINT}/models`, TOKEN).catch((e: unknown) => e)) as ApiHttpError
    expect(err.status).toBe(500)
  })
})

describe("fetchCodexModels", () => {
  test("parses the recorded catalog", async () => {
    const s = stub(() => ({ body: fixture("models-codex.json") }))
    const models = await fetchCodexModels(`${ENDPOINT}/models-codex`, TOKEN, { folderId: FOLDER })
    expect(s.calls[0].headers).toEqual({
      authorization: `Bearer ${TOKEN}`,
      accept: "application/json",
      "x-folder-id": FOLDER,
    })
    expect(models).toHaveLength(4)
    expect(models[0]).toEqual({
      id: `gpt://${FOLDER}/aliceai-llm-flash/latest`,
      slug: "aliceai-llm-flash",
      name: "Alice AI LLM Flash",
      context: 65536,
      vision: false,
      visible: true,
      supportedInApi: true,
      efforts: [{ effort: "none", description: "No reasoning" }],
      defaultEffort: "none",
    })
    const glm = models.find((m) => m.slug === "glm-5.4")!
    expect(glm).toMatchObject({
      context: 256_000,
      vision: true,
      defaultEffort: "medium",
      efforts: [
        { effort: "low", description: "Fast responses with lighter reasoning" },
        { effort: "medium", description: "Balanced reasoning depth" },
        { effort: "high", description: "Greater reasoning depth for complex tasks" },
        { effort: "max", description: "Maximum reasoning depth" },
      ],
    })
    expect(models.map((m) => m.visible && m.supportedInApi)).toEqual([true, true, true, true])
  })

  test("applies the defaults for models with sparse metadata", async () => {
    stub(() => ({
      body: {
        models: [
          { slug: "bare" },
          { slug: "", display_name: "no slug" },
          { slug: "hidden-api", visibility: "hidden", supported_in_api: false, input_modalities: ["text", "image"] },
          {
            slug: "efforts",
            context_window: -1,
            supported_reasoning_levels: [{ effort: "high", description: "" }, { description: "no effort" }, {}],
            default_reasoning_level: "medium",
          },
        ],
      },
    }))
    const models = await fetchCodexModels(`${ENDPOINT}/models-codex`, TOKEN, { folderId: FOLDER })
    expect(models.map((m) => m.slug)).toEqual(["bare", "hidden-api", "efforts"])
    expect(models[0]).toMatchObject({ name: "bare", context: undefined, vision: false, visible: true, supportedInApi: true, efforts: [], defaultEffort: undefined })
    expect(models[1]).toMatchObject({ name: "hidden-api", visible: false, supportedInApi: false, vision: true })
    expect(models[2]).toMatchObject({
      context: undefined,
      // Levels without an effort name are dropped.
      efforts: [{ effort: "high", description: "" }],
      defaultEffort: "medium",
    })
  })

  test("the folder header is omitted without a folder id", async () => {
    const s = stub(() => ({ body: { models: [] } }))
    await fetchCodexModels(`${ENDPOINT}/models-codex`, TOKEN)
    expect(s.calls[0].headers["x-folder-id"]).toBeUndefined()
  })
})

describe("fetchModels", () => {
  test("sends the folder as OpenAI-Project and keeps the ids as they are", async () => {
    const s = stub(() => ({ body: fixture("models.json") }))
    const models = await fetchModels(`${ENDPOINT}/models`, TOKEN, { folderId: FOLDER })
    expect(s.calls[0].headers["openai-project"]).toBe(FOLDER)
    expect(s.calls[0].headers["x-folder-id"]).toBeUndefined()
    expect(models).toHaveLength(20)
    expect(models[0]).toEqual({ id: `gpt://${FOLDER}/aliceai-llm/latest` })
  })

  test("drops models without an id", async () => {
    stub(() => ({ body: { data: [{ id: "one" }, { id: "" }, {}] } }))
    expect(await fetchModels(`${ENDPOINT}/models`, TOKEN)).toEqual([{ id: "one" }])
  })
})

describe("fetchCodexUsage", () => {
  test("parses the recorded usage snapshot", async () => {
    const s = stub(() => ({ body: fixture("usage.json") }))
    const usage = await fetchCodexUsage(`${ENDPOINT}/api/codex/usage`, TOKEN, { folderId: FOLDER })
    expect(s.calls[0].headers["x-folder-id"]).toBe(FOLDER)
    const raw = fixture("usage.json") as {
      plan_type: string
      rate_limit: { primary_window: RawWindow; secondary_window: RawWindow }
    }
    expect(usage).toEqual({
      planType: raw.plan_type,
      primaryPercent: raw.rate_limit.primary_window.used_percent,
      secondaryPercent: raw.rate_limit.secondary_window.used_percent,
      limitReached: false,
      // The stricter (weekly) window is not exhausted either: it decides the reset time.
      resetAfterSeconds: raw.rate_limit.secondary_window.reset_after_seconds,
      primaryResetAt: raw.rate_limit.primary_window.reset_at * 1000,
      secondaryResetAt: raw.rate_limit.secondary_window.reset_at * 1000,
    })
  })

  test("reports an exhausted window with the seconds until it resets", async () => {
    stub(() => ({
      body: {
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 100, reset_after_seconds: 30 },
          secondary_window: { used_percent: 55, reset_after_seconds: 700 },
        },
      },
    }))
    const usage = await fetchCodexUsage(`${ENDPOINT}/api/codex/usage`, TOKEN)
    expect(usage.limitReached).toBe(true)
    expect(usage.resetAfterSeconds).toBe(30)
    expect(usage.planType).toBe("unknown")
  })

  test("`allowed: false` alone means the limit is reached", async () => {
    stub(() => ({ body: { rate_limit: { allowed: false } } }))
    const usage = await fetchCodexUsage(`${ENDPOINT}/api/codex/usage`, TOKEN)
    expect(usage).toMatchObject({ limitReached: true, primaryPercent: 0, secondaryPercent: 0, resetAfterSeconds: undefined })
  })

  test("clamps percentages to 0..100 and ignores non-numeric fields", async () => {
    stub(() => ({
      body: {
        rate_limit: {
          primary_window: { used_percent: 150, reset_after_seconds: "soon", reset_at: "1" },
          secondary_window: { used_percent: -5 },
        },
      },
    }))
    const usage = await fetchCodexUsage(`${ENDPOINT}/api/codex/usage`, TOKEN)
    expect(usage.primaryPercent).toBe(100)
    expect(usage.secondaryPercent).toBe(0)
    expect(usage.resetAfterSeconds).toBeUndefined()
    expect(usage.primaryResetAt).toBeUndefined()
  })

  test("an empty answer is an unknown plan with zero usage", async () => {
    stub(() => ({ body: {} }))
    expect(await fetchCodexUsage(`${ENDPOINT}/api/codex/usage`, TOKEN)).toEqual({
      planType: "unknown",
      primaryPercent: 0,
      secondaryPercent: 0,
      limitReached: false,
      primaryResetAt: undefined,
      secondaryResetAt: undefined,
      resetAfterSeconds: undefined,
    })
  })
})
