/**
 * The plugin under the real `opencode run` (the `opencode` from PATH).
 *
 * Everything the plugin talks to is faked: AI Studio is a server on 127.0.0.1
 * that answers with the recorded responses, and the sign-in goes to the fake
 * sign-in server of the sandbox, with the stand-in for the browser. OpenCode
 * gets its own configuration, data and cache directories and an environment
 * without any credentials of this machine.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  CAN_RUN,
  FOLDER,
  fixtureText,
  MODEL,
  PROVIDER,
  runOpenCode,
  sandbox,
  startFakeStudio,
  type RecordedRequest,
  type RunResult,
} from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import { PLUGIN } from "../../../src/user-agent.js"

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
/** The token of a request to AI Studio: without `Bearer `. */
const tokenOf = (request: RecordedRequest) => request.headers.authorization?.replace(/^Bearer /, "") ?? ""

/** `opencode run` asking for one model of the plugin's provider. */
function ask(extraEnv: Record<string, string> = {}, options: Record<string, unknown> = {}): Promise<RunResult> {
  box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, ...options })
  return runOpenCode(["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"], box.env(extraEnv), box.dir)
}

/**
 * Signs the sandbox in: the first run signs in through the browser. The
 * plugin does not hold the start of OpenCode for a browser (`setup()` in
 * `src/index.ts`), so whether that run gets its model in time is not decided
 * by the plugin, and both of its ends are accepted. The run after it needs no
 * browser: the sign-in of the first run is kept, and this is what is checked.
 * The answer of the second run is returned.
 */
async function signIn(options: Record<string, unknown> = {}): Promise<RunResult> {
  await ask({}, options)
  const kept = await ask({ FAKE_BROWSER: "never" }, options)
  expect(kept.code).toBe(0)
  expect(kept.stdout.trim()).toBe("pong")
  // The browser was asked for once: by the first run.
  expect(box.browserOpens()).toBe(1)
  return kept
}

describe.skipIf(!CAN_RUN)("opencode run with the plugin", () => {
  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("answers with the token of the sign-in and the recorded responses", async () => {
    await signIn()
    const before = mainChats().length
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    const chat = mainChats().slice(before)
    expect(chat).toHaveLength(1)
    // The token is the one the sign-in server issued, and the browser was not asked for again.
    expect(tokenOf(chat[0]!)).toMatch(/^t1\./)
    expect(box.signIn.accepts(tokenOf(chat[0]!))).toBe(true)
    expect(box.browserOpens()).toBe(1)
    expect(bodyOf(chat[0]!).model).toBe(MODEL)
    expect(bodyOf(chat[0]!).stream).toBe(true)

    // The catalog names the folder in its header; the raw listing is not asked.
    const catalog = requestsTo("/models-codex").slice(-1)
    expect(tokenOf(catalog[0]!)).toBe(tokenOf(chat[0]!))
    expect(catalog[0]!.headers["x-folder-id"]).toBe(FOLDER)
    expect(requestsTo("/models")).toHaveLength(0)
    expect(requestsTo("/api/codex/usage").length).toBeGreaterThan(0)
    expect(requestsTo("/subscriptions")).toHaveLength(0)
  }, MINUTE)

  test("every request to AI Studio goes with the User-Agent of OpenCode that names the plugin", async () => {
    await signIn()
    const before = mainChats().length
    const result = await ask()
    expect(result.code).toBe(0)

    // The User-Agent of OpenCode — `opencode/<channel>/<version>/<name>` — with the name and the version of the
    // package in brackets; the hook `http.request` puts it on the request to the model.
    const chats = mainChats().slice(before)
    expect(chats).toHaveLength(1)
    const userAgent = chats[0]!.headers["user-agent"]
    expect(userAgent).toMatch(/^opencode\/\S+ \([^()]+\)$/)
    expect(userAgent?.endsWith(` (${PLUGIN})`)).toBe(true)
    // The requests of the plugin to the API carry the same one as the request to the model.
    expect(requestsTo("/models-codex").at(-1)!.headers["user-agent"]).toBe(userAgent)
    expect(requestsTo("/api/codex/usage").at(-1)!.headers["user-agent"]).toBe(userAgent)
  }, MINUTE)

  test("a later run answers from the saved model list when the API gives none", async () => {
    // The saved list is what OpenCode keeps between runs: the same sandbox,
    // a new process. Both runs talk to the same address: the saved list
    // belongs to the base URL it was built for.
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
    expect((await signIn()).stdout.trim()).toBe("pong")

    listingsAsked = 0
    listingsFail = true
    const later = await ask()
    expect(later.code).toBe(0)
    expect(later.stdout.trim()).toBe("pong")
    // The list came from the storage: the saved one is fresh, and the API was not asked.
    expect(listingsAsked).toBe(0)
    const chat = mainChats().at(-1)!
    expect(bodyOf(chat).model).toBe(MODEL)
    expect(box.signIn.accepts(tokenOf(chat))).toBe(true)

    // Without a saved list the same API leaves the run without the model.
    const fresh = sandbox()
    try {
      fresh.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
      const result = await runOpenCode(["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"], fresh.env(), fresh.dir)
      expect(result.code).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).toContain("Model unavailable")
    } finally {
      fresh.cleanup()
    }
  }, 3 * MINUTE)

  test("takes the folder from the subscriptions when it is not configured", async () => {
    await signIn({ folderId: undefined })
    const result = await ask({}, { folderId: undefined })
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    // The subscriptions were read during the sign-in; the folder of the account is kept with the token, so the
    // runs after it ask for the usage and the catalog with that folder, and not for the subscriptions again.
    expect(requestsTo("/subscriptions").length).toBeGreaterThan(0)
    const last = studio.requests.lastIndexOf(requestsTo("/subscriptions").at(-1)!)
    expect(studio.requests.slice(last, last + 3).map((request) => request.path)).toEqual([
      "/v1/subscriptions",
      "/v1/api/codex/usage",
      "/v1/models-codex",
    ])
    expect(requestsTo("/models-codex").at(-1)!.headers["x-folder-id"]).toBe(FOLDER)
    expect(box.signIn.accepts(tokenOf(mainChats().at(-1)!))).toBe(true)
  }, MINUTE)

  test("recovers from a 401 by signing in again and retrying with the new token", async () => {
    await signIn()
    studio.close()
    // The catalog rejects the token it sees first, as the real API does with an expired one.
    let rejected: string | undefined
    studio = startFakeStudio({}, {
      "/v1/models-codex": (request) =>
        (rejected ??= request.headers.authorization) === request.headers.authorization
          ? new Response("token expired", { status: 401 })
          : new Response(fixtureText("models-codex.json"), { headers: { "content-type": "application/json" } }),
    })
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    const tokens = requestsTo("/models-codex").map((request) => tokenOf(request))
    expect(tokens).toHaveLength(2)
    // The second token is another one, and the sign-in server issued both.
    expect(tokens[1]).not.toBe(tokens[0])
    for (const token of tokens) expect(box.signIn.accepts(token)).toBe(true)
    expect(tokenOf(mainChats()[0]!)).toBe(tokens[1])
    // The browser was asked for once: the new token comes from the saved refresh token.
    expect(box.browserOpens()).toBe(1)
  }, MINUTE)

  test("waits for the rate-limit window after a 429 and then answers", async () => {
    await signIn()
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
    const result = await ask()
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    // The plugin asks the usage endpoint when the window resets and sleeps
    // until then plus a margin: 2 s + 5 s here.
    const chat = mainChats()
    expect(chat).toHaveLength(2)
    expect(chat[1]!.at - chat[0]!.at).toBeGreaterThanOrEqual(7_000)
    expect(requestsTo("/api/codex/usage").length).toBeGreaterThanOrEqual(2)
    expect(box.browserOpens()).toBe(1)
  }, MINUTE)

  test("fails with a clear error when no browser can be opened", async () => {
    const result = await ask({ FAKE_BROWSER: "fail" })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Model unavailable")
    expect(mainChats()).toHaveLength(0)
    // The program of the browser was started, and it found no browser: the sign-in server was asked for nothing.
    expect(box.browserOpens()).toBe(1)
    expect(box.signIn.requests).toEqual([])
  }, MINUTE)
})
