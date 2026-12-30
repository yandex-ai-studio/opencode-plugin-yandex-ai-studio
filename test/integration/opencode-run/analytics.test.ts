/**
 * The analytics of the plugin under the real `opencode run` (the `opencode`
 * from PATH): a turn on the model of the plugin is told to the handle of
 * the analytics as events, and nothing of the content of the work is in
 * them. AI Studio is the fake server of the sandbox; the sign-in is the
 * fake sign-in server with the stand-in for the browser.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, FOLDER, MODEL, PROVIDER, runOpenCode, sandbox, startFakeStudio, type RecordedRequest, type RunResult } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import { PLUGIN } from "../../../src/user-agent.js"

const MINUTE = 60_000
const HANDLE = "/codex/analytics-events/events"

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

interface Event {
  readonly event_type: string
  readonly event_params: Record<string, unknown>
}

const sentToTheHandle = () => studio.requests.filter((request) => request.path.endsWith(HANDLE))
const eventsOf = (requests: readonly RecordedRequest[]): Event[] => requests.flatMap((request) => (request.body as { events: Event[] }).events)
/** The token of a request to AI Studio: without `Bearer `. */
const tokenOf = (request: RecordedRequest) => request.headers.authorization?.replace(/^Bearer /, "") ?? ""

/** `opencode run` asking for the model of the plugin on a signed-in sandbox (the browser is never asked for again). */
function ask(prompt: string, options: Record<string, unknown> = {}): Promise<RunResult> {
  box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, ...options })
  return runOpenCode(["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, prompt], box.env({ FAKE_BROWSER: "never" }), box.dir)
}

/**
 * Signs the sandbox in: the first run signs in through the browser, which
 * the plugin does not wait for, so that run may end without a model; the
 * run after it needs no browser and answers.
 */
async function signIn(options: Record<string, unknown> = {}): Promise<void> {
  box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, ...options })
  await runOpenCode(["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"], box.env(), box.dir)
  expect(box.browserOpens()).toBe(1)
}

describe.skipIf(!CAN_RUN)("opencode run with the analytics of the plugin", () => {
  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("a turn on the model of the plugin is sent as events, with nothing of the content of the work", async () => {
    await signIn()
    const before = sentToTheHandle().length
    // A phrase that would be in the request if the prompt were sent, and the directory of the sandbox, which would be in it if a path were.
    const secret = "zairie6aiw4quee7poo4K"
    const result = await ask(`Please repeat: ${secret}`)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")

    const sent = sentToTheHandle().slice(before)
    expect(sent.length).toBeGreaterThanOrEqual(1)
    // The request is the one of the models: the token of the sign-in, the folder, the User-Agent that names the plugin.
    for (const request of sent) {
      expect(box.signIn.accepts(tokenOf(request))).toBe(true)
      expect(request.headers["x-folder-id"]).toBe(FOLDER)
      expect(request.headers["user-agent"]?.endsWith(` (${PLUGIN})`)).toBe(true)
    }

    // One session, one turn of one request, and the way it ended: nothing else is told about a turn that answers at once.
    const events = eventsOf(sent)
    expect(events.map((event) => event.event_type)).toEqual(["opencode.session_initialized", "opencode.turn_started", "opencode.turn_event"])
    const thread = events[0]!.event_params
    expect(thread.model).toBe(MODEL)
    expect(thread.subagent).toBe(false)
    expect(thread.app_server_client).toMatchObject({ product_client_id: "opencode", client_name: "opencode-yandex-ai-studio" })
    expect(thread.runtime).toMatchObject({ runtime_os: "linux" })
    const turn = events[2]!.event_params
    expect(turn).toMatchObject({ thread_id: thread.thread_id, turn_id: events[1]!.event_params.turn_id, model: MODEL, status: "completed", sampling_request_count: 1 })
    expect(turn.total_tokens).toBeGreaterThan(0)
    // Every event tells of the same session and turn, and the fields of the common part are in each.
    for (const event of events) expect(event.event_params.app_server_client).toEqual(thread.app_server_client)

    // The prompt, the answer, the directory of the work and the token are in no event. (The id of the folder is in the identifier of the model, `gpt://<folder>/…`, as OpenCode writes it; there is no field of its own.)
    const text = JSON.stringify(sent.map((request) => request.body))
    expect(text).not.toContain(secret)
    expect(text).not.toContain(box.dir)
    expect(text).not.toContain(tokenOf(sent[0]!))
  }, MINUTE)

  test("the tokens of the turn are counted the way yc-codex counts them, whatever way OpenCode keeps them", async () => {
    // The model answers with the usage of the OpenAI-compatible API: the cached input is a part of the input, the reasoning a part of the output.
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: "chatcmpl-tokens", object: "chat.completion.chunk", created: 1_796_832_041, model: MODEL, ...payload })}\n\n`
    const usage = { prompt_tokens: 18, total_tokens: 21, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 1 } }
    const stream = chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }) + chunk({ choices: [], usage }) + "data: [DONE]\n\n"
    studio.close()
    studio = startFakeStudio({}, { "/v1/chat/completions": () => new Response(stream, { headers: { "content-type": "text/event-stream" } }) })
    await signIn()
    const result = await ask("hi")
    expect(result.code).toBe(0)
    const turn = eventsOf(sentToTheHandle()).find((event) => event.event_type === "opencode.turn_event")?.event_params
    expect(turn).toMatchObject({
      input_tokens: 18,
      cached_input_tokens: 5,
      cache_write_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 1,
      total_tokens: 21,
    })
  }, MINUTE)

  test("with the analytics switched off nothing reaches the handle", async () => {
    await signIn({ analytics: false })
    const result = await ask("hi", { analytics: false })
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe("pong")
    expect(sentToTheHandle()).toEqual([])
  }, MINUTE)
})
