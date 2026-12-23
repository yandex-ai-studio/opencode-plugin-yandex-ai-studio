import { afterEach, describe, expect, jest, test } from "bun:test"
import { createResourceManager } from "../../src/resource-manager.js"
import { createYandexCloud } from "../../src/yandex-cloud.js"
import { CLOUD, CLOUD_ID, cloudFixture, FOLDER, stubFetch, TOKEN, type FetchStub, type Reply } from "./helpers/http.js"

const stubs: FetchStub[] = []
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

/** A log that keeps its lines with their level and fields. */
function fakeLog() {
  const lines: { level: string; message: string; fields: Record<string, unknown> }[] = []
  const at = (level: string) => (message: string, fields: Record<string, unknown> = {}) => void lines.push({ level, message, fields })
  return { lines, log: { debug: at("debug"), warn: at("warn") } }
}

/**
 * Lets the promises of the finished request settle before the fake clock
 * moves: Bun fires timers synchronously, before pending microtasks run.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

/** Where the document of the endpoints is asked. */
const ENDPOINTS = `${CLOUD}/endpoints`
/** Resource Manager at the address the recorded document gives: the full address of every request of these tests. */
const BASE = "https://resource-manager.api.cloud.yandex.net:443"
const FOLDER_PATH = `/resource-manager/v1/folders/${FOLDER}`
const CLOUD_PATH = `/resource-manager/v1/clouds/${CLOUD_ID}`
const ASK = { token: TOKEN }
/** Far away: the limit of one call is tested by the two tests that move the clock. */
const NO_LIMIT = { ...ASK, timeoutMs: 60_000 }
const FOLDER_ANSWER: Reply = { body: cloudFixture("folder.json") }
const CLOUD_ANSWER: Reply = { body: cloudFixture("cloud.json") }
const FOLDER_INFO = { id: FOLDER, name: "fixtures-folder", cloudId: CLOUD_ID }

/**
 * The API of Yandex Cloud on the fake `fetch`: the recorded document of the
 * endpoints, and the answers of Resource Manager by the end of the address.
 */
function fakeManager(answers: Record<string, () => Reply | Promise<Reply>>) {
  return stub((call) => {
    if (call.url === ENDPOINTS) return { body: cloudFixture("endpoints.json") }
    const answer = Object.entries(answers).find(([path]) => call.url.endsWith(path))
    return answer === undefined ? { status: 404, body: `unexpected request ${call.url}` } : answer[1]()
  })
}
const manager = (log?: ReturnType<typeof fakeLog>["log"]) => createResourceManager(createYandexCloud({ endpoint: CLOUD, log }), log)
const urls = (s: FetchStub) => s.calls.map((call) => call.url)

describe("createResourceManager", () => {
  test("the folder: its name and the cloud it is in, asked for once and kept", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => FOLDER_ANSWER })
    const rm = manager()

    const first = await rm.folder(FOLDER, ASK)
    expect(first).toEqual(FOLDER_INFO)
    // The same answer, not a copy: nothing is asked again.
    expect(await rm.folder(FOLDER, ASK)).toBe(first)
    expect(urls(s)).toEqual([ENDPOINTS, `${BASE}${FOLDER_PATH}`])
    expect(s.calls[1].headers.authorization).toBe(`Bearer ${TOKEN}`)
  })

  test("the cloud: its name, kept the same way", async () => {
    const s = fakeManager({ [CLOUD_PATH]: () => CLOUD_ANSWER })
    const rm = manager()

    const first = await rm.cloud(CLOUD_ID, ASK)
    expect(first).toEqual({ id: CLOUD_ID, name: "fixtures-cloud" })
    expect(await rm.cloud(CLOUD_ID, ASK)).toBe(first)
    expect(urls(s)).toEqual([ENDPOINTS, `${BASE}${CLOUD_PATH}`])
  })

  test("two asks of one folder at once are one request", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => FOLDER_ANSWER })
    const rm = manager()

    const [first, second] = await Promise.all([rm.folder(FOLDER, ASK), rm.folder(FOLDER, ASK)])
    expect(second).toBe(first)
    expect(s.calls).toHaveLength(2)
  })

  test("the id goes into the address of the request, escaped", async () => {
    const s = fakeManager({})
    const rm = manager()

    await rm.folder("a/b c", ASK)
    expect(urls(s)[1]).toBe(`${BASE}/resource-manager/v1/folders/a%2Fb%20c`)
  })

  test("a refusal is not kept: the next ask tries again, and takes the answer when it comes", async () => {
    let attempt = 0
    const s = fakeManager({ [FOLDER_PATH]: () => (++attempt === 1 ? { status: 403, body: "PERMISSION_DENIED" } : FOLDER_ANSWER) })
    const rm = manager()

    expect(await rm.folder(FOLDER, ASK)).toBeUndefined()
    expect(await rm.folder(FOLDER, ASK)).toEqual(FOLDER_INFO)
    // The document once, then the folder twice.
    expect(s.calls).toHaveLength(3)
  })

  test("an answer without the fields of a folder is no answer: nothing is kept, and the log names the fields that came", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => ({ body: { id: FOLDER } }) })
    const { lines, log } = fakeLog()
    const rm = manager(log)

    expect(await rm.folder(FOLDER, ASK)).toBeUndefined()
    expect(await rm.folder(FOLDER, ASK)).toBeUndefined()
    expect(s.calls).toHaveLength(3)
    expect(lines.filter((line) => line.message.startsWith("resource manager gave"))).toEqual([
      { level: "warn", message: "resource manager gave an answer without the fields of a folder", fields: { id: FOLDER, fields: ["id"] } },
      { level: "warn", message: "resource manager gave an answer without the fields of a folder", fields: { id: FOLDER, fields: ["id"] } },
    ])
  })

  test("a cloud without a name is no answer either", async () => {
    fakeManager({ [CLOUD_PATH]: () => ({ body: { id: CLOUD_ID } }) })
    const { lines, log } = fakeLog()
    const rm = manager(log)

    expect(await rm.cloud(CLOUD_ID, ASK)).toBeUndefined()
    expect(lines.filter((line) => line.message.startsWith("resource manager gave"))).toEqual([
      { level: "warn", message: "resource manager gave an answer without the fields of a cloud", fields: { id: CLOUD_ID, fields: ["id"] } },
    ])
  })

  test("an empty name is as good as none", async () => {
    fakeManager({ [FOLDER_PATH]: () => ({ body: { id: FOLDER, name: "", cloudId: CLOUD_ID } }) })
    const rm = manager()

    expect(await rm.folder(FOLDER, ASK)).toBeUndefined()
  })

  test("the fields written in snake case are taken as well as those in camel case", async () => {
    fakeManager({ [FOLDER_PATH]: () => ({ body: { id: FOLDER, name: "the folder", cloud_id: "the cloud" } }) })
    const rm = manager()

    expect(await rm.folder(FOLDER, ASK)).toEqual({ id: FOLDER, name: "the folder", cloudId: "the cloud" })
  })
})

describe("the names of a folder and of its cloud", () => {
  test("both are asked for in one call, and kept", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => FOLDER_ANSWER, [CLOUD_PATH]: () => CLOUD_ANSWER })
    const rm = manager()

    const names = await rm.names(FOLDER, NO_LIMIT)
    expect(names).toEqual({ folderName: "fixtures-folder", cloudName: "fixtures-cloud" })
    expect(await rm.names(FOLDER, NO_LIMIT)).toEqual(names)
    // The document, the folder and the cloud: once each.
    expect(urls(s)).toEqual([ENDPOINTS, `${BASE}${FOLDER_PATH}`, `${BASE}${CLOUD_PATH}`])
  })

  test("the cloud is the one the answer about the folder names, whatever the caller knows", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => FOLDER_ANSWER, [CLOUD_PATH]: () => CLOUD_ANSWER })
    const rm = manager()

    expect(await rm.names(FOLDER, { ...NO_LIMIT, cloudId: "another-cloud" })).toEqual({ folderName: "fixtures-folder", cloudName: "fixtures-cloud" })
    expect(s.calls.some((call) => call.url.includes("another-cloud"))).toBe(false)
  })

  test("when the folder is refused, the cloud the caller knows is named all the same", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => ({ status: 403 }), [CLOUD_PATH]: () => CLOUD_ANSWER })
    const rm = manager()

    expect(await rm.names(FOLDER, { ...NO_LIMIT, cloudId: CLOUD_ID })).toEqual({ cloudName: "fixtures-cloud" })
    expect(urls(s)).toEqual([ENDPOINTS, `${BASE}${FOLDER_PATH}`, `${BASE}${CLOUD_PATH}`])
  })

  test("when nothing comes, nothing is named", async () => {
    const s = fakeManager({ [FOLDER_PATH]: () => ({ status: 403 }), [CLOUD_PATH]: () => ({ status: 403 }) })
    const rm = manager()

    expect(await rm.names(FOLDER, { ...NO_LIMIT, cloudId: CLOUD_ID })).toEqual({})
    expect(await rm.names(FOLDER, NO_LIMIT)).toEqual({})
  })

  test("the limit is one for all the requests: when it runs out, the names that came are given and the rest is not waited for", async () => {
    jest.useFakeTimers()
    // The folder answers at once; the cloud never does.
    fakeManager({ [FOLDER_PATH]: () => FOLDER_ANSWER, [CLOUD_PATH]: () => new Promise<never>(() => {}) })
    const rm = manager()

    let named: unknown = "not yet"
    rm.names(FOLDER, { ...ASK, timeoutMs: 5_000 }).then((value) => {
      named = value
    })
    await settle()
    await jest.advanceTimersByTime(4_999)
    await settle()
    expect(named).toBe("not yet")

    await jest.advanceTimersByTime(1)
    await settle()
    expect(named).toEqual({ folderName: "fixtures-folder" })
  })

  test("a request cut by the limit is not kept: the next call asks for the resource again", async () => {
    jest.useFakeTimers()
    let attempt = 0
    const s = fakeManager({
      [FOLDER_PATH]: () => (++attempt === 1 ? new Promise<never>(() => {}) : FOLDER_ANSWER),
    })
    const rm = manager()

    const first = rm.names(FOLDER, { ...ASK, timeoutMs: 5_000 })
    await settle()
    await jest.advanceTimersByTime(5_000)
    await settle()
    expect(await first).toEqual({})

    expect(await rm.names(FOLDER, NO_LIMIT)).toEqual({ folderName: "fixtures-folder" })
    expect(urls(s)).toEqual([ENDPOINTS, `${BASE}${FOLDER_PATH}`, `${BASE}${FOLDER_PATH}`, `${BASE}${CLOUD_PATH}`])
  })
})
