/**
 * The plugin under the real `opencode run` (the `opencode` from PATH).
 *
 * Everything the plugin talks to is faked: AI Studio is a server on 127.0.0.1
 * that answers with the recorded responses, `yc` is a script. OpenCode gets its
 * own configuration, data and cache directories and an environment without any
 * credentials of this machine.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  CAN_RUN,
  FOLDER,
  fixtureText,
  MODEL,
  PROVIDER,
  runOpenCode,
  sandbox,
  startFakeStudio,
  TOKEN,
  type RecordedRequest,
  type RunResult,
} from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const MINUTE = 60_000

let studio: ReturnType<typeof startFakeStudio>
let box: ReturnType<typeof sandbox>

beforeEach(() => {
  studio = startFakeStudio()
  box = sandbox()
})

afterEach(() => {
  studio.close()
  box.cleanup()
})

/** The request of the conversation itself: the one that carries the agent's tools (not the title request). */
const isMainChat = (request: RecordedRequest) =>
  request.method === "POST" &&
  request.path.endsWith("/chat/completions") &&
  Array.isArray((request.body as { tools?: unknown }).tools)
const requestsTo = (suffix: string) => studio.requests.filter((request) => request.path.endsWith(suffix))
const mainChats = () => studio.requests.filter(isMainChat)
const bodyOf = (request: RecordedRequest) => request.body as { model: string; stream?: boolean; messages: unknown[] }

/** `opencode run` asking for one model of the plugin's provider. */
function ask(extraEnv: Record<string, string> = {}): Promise<RunResult> {
  return runOpenCode(
    ["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"],
    box.env({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(box.dir, "yc.log"), ...extraEnv }),
    box.dir,
  )
}

/** What the fake `yc` was asked to do, in order. */
function ycCalls(): string[] {
  return readFileSync(join(box.dir, "yc.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).args.join(" "))
}

describe.skipIf(!CAN_RUN)("opencode run with the plugin", () => {
  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("answers with the token from yc and the recorded responses", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    expect(ycCalls()).toEqual(["iam create-token"])
    const chat = mainChats()
    expect(chat).toHaveLength(1)
    expect(chat[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(bodyOf(chat[0]).model).toBe(MODEL)
    expect(bodyOf(chat[0]).stream).toBe(true)

    // The catalog names the folder in its header; the raw listing is not asked.
    const catalog = requestsTo("/models-codex")
    expect(catalog).toHaveLength(1)
    expect(catalog[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(catalog[0].headers["x-folder-id"]).toBe(FOLDER)
    expect(requestsTo("/models")).toHaveLength(0)
    expect(requestsTo("/api/codex/usage")).toHaveLength(1)
    expect(requestsTo("/subscriptions")).toHaveLength(0)
  }, MINUTE)

  test("a later run answers from the saved model list when the API gives none", async () => {
    // The saved list is what OpenCode keeps between runs: the same sandbox,
    // a new process. Both runs talk to the same address: the saved list
    // belongs to the base URL it was built for.
    // The later run also starts with a saved sign-in, so the plugin has a
    // connection on the screen of connections: the token must still reach the
    // request.
    let listingsFail = false
    let listingsAsked = 0
    const listing = (file: string) => () => {
      listingsAsked++
      return listingsFail
        ? new Response("boom", { status: 500 })
        : new Response(fixtureText(file), { headers: { "content-type": "application/json" } })
    }
    studio.close()
    studio = startFakeStudio({}, { "/v1/models-codex": listing("models-codex.json") })
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    expect((await ask()).stdout.trim()).toBe("pong")

    listingsAsked = 0
    listingsFail = true
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const later = await ask()
    expect(later.code).toBe(0)
    expect(later.stdout.trim()).toBe("pong")
    // The list came from the storage: the saved one is fresh, and the API was not asked.
    expect(listingsAsked).toBe(0)
    const chat = mainChats().at(-1)!
    expect(bodyOf(chat).model).toBe(MODEL)
    expect(chat.headers.authorization).toBe(`Bearer ${TOKEN}`)

    // Without a saved list the same API leaves the run without the model.
    const fresh = sandbox()
    try {
      fresh.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
      const result = await runOpenCode(
        ["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"],
        fresh.env({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(fresh.dir, "yc.log") }),
        fresh.dir,
      )
      expect(result.code).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).toContain("Model unavailable")
    } finally {
      fresh.cleanup()
    }
  }, 3 * MINUTE)

  test("takes the folder from the subscriptions when it is not configured", async () => {
    box.setOptions({ baseURL: studio.baseURL })
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    expect(ycCalls()).toEqual(["config get folder-id", "iam create-token"])
    // The subscriptions are read first; then the usage and the catalog follow with their folder.
    expect(studio.requests.slice(0, 3).map((request) => request.path)).toEqual([
      "/v1/subscriptions",
      "/v1/api/codex/usage",
      "/v1/models-codex",
    ])
    expect(requestsTo("/models-codex")[0].headers["x-folder-id"]).toBe(FOLDER)
    expect(mainChats()[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
  }, MINUTE)

  test("recovers from a 401 by asking yc for a new token and retrying with it", async () => {
    const stale = "t0ken-stale-0123456789-abcdef"
    const fresh = "t0ken-fresh-0123456789-abcdef"
    studio.close()
    // The catalog rejects the first token, as the real API does with an expired one.
    studio = startFakeStudio({}, {
      "/v1/models-codex": (request) =>
        request.headers.authorization === `Bearer ${stale}`
          ? new Response("token expired", { status: 401 })
          : new Response(fixtureText("models-codex.json"), { headers: { "content-type": "application/json" } }),
    })
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask({ FAKE_YC_TOKENS: `${stale},${fresh}` })
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    expect(ycCalls()).toEqual(["iam create-token", "iam create-token"])
    expect(requestsTo("/models-codex").map((request) => request.headers.authorization)).toEqual([
      `Bearer ${stale}`,
      `Bearer ${fresh}`,
    ])
    expect(mainChats()[0].headers.authorization).toBe(`Bearer ${fresh}`)
  }, MINUTE)

  test("waits for the rate-limit window after a 429 and then answers", async () => {
    studio.close()
    const exhausted = {
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 2 },
        secondary_window: { used_percent: 40, reset_after_seconds: 3_000 },
      },
    }
    studio = startFakeStudio(
      { "/v1/chat/completions": [{ status: 429, body: "rate limited", when: isMainChat }] },
      { "/v1/api/codex/usage": () => Response.json(exhausted) },
    )
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    // The plugin asks the usage endpoint when the window resets and sleeps
    // until then plus a margin: 2 s + 5 s here.
    const chat = mainChats()
    expect(chat).toHaveLength(2)
    expect(chat[1].at - chat[0].at).toBeGreaterThanOrEqual(7_000)
    expect(requestsTo("/api/codex/usage")).toHaveLength(2)
    expect(ycCalls()).toEqual(["iam create-token"])
  }, MINUTE)

  test("fails with a clear error when yc gives no token", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask({ FAKE_YC_TOKEN: "" })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Model unavailable")
    expect(mainChats()).toHaveLength(0)
    expect(ycCalls()).toEqual(["iam create-token"])
  }, MINUTE)

  test("does not hold the application back for a browser login", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask({ FAKE_YC_INTERACTIVE: "1" })
    expect(result.code).toBe(1)
    // `yc` waits for a login that never comes; the run still ends at once.
    expect(result.seconds).toBeLessThan(4)
  }, MINUTE)

  test("waits for a slow token refresh for a few seconds at most", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const result = await ask({ FAKE_YC_DELAY_MS: "12000" })
    expect(result.code).toBe(1)
    expect(result.seconds).toBeGreaterThanOrEqual(5)
    expect(result.seconds).toBeLessThan(12)
  }, MINUTE)
})
