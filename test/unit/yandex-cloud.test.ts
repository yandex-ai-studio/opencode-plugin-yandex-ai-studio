import { afterEach, describe, expect, test } from "bun:test"
import { createYandexCloud, DEFAULT_YANDEX_CLOUD_ENDPOINT } from "../../src/yandex-cloud.js"
import { CLOUD, cloudFixture, stubFetch, TOKEN, type FetchStub, type Reply } from "./helpers/http.js"

const stubs: FetchStub[] = []
function stub(handler: Parameters<typeof stubFetch>[0]): FetchStub {
  const s = stubFetch(handler)
  stubs.push(s)
  return s
}
afterEach(() => {
  // Newest first: a stub may lie under a newer one.
  for (const s of stubs.splice(0).reverse()) s.restore()
})

/** A log that keeps its lines with their level and fields. */
function fakeLog() {
  const lines: { level: string; message: string; fields: Record<string, unknown> }[] = []
  const at = (level: string) => (message: string, fields: Record<string, unknown> = {}) => void lines.push({ level, message, fields })
  return { lines, log: { debug: at("debug"), warn: at("warn") } }
}

/** Where the document of the endpoints is asked: at the entry point the option names. */
const ENDPOINTS = `${CLOUD}/endpoints`
/** The service of the tests, with the address the real document gives: a host with a port, and no scheme. */
const SERVICE = "resource-manager"
const ADDRESS = "resource-manager.api.cloud.yandex.net:443"
const BASE = `https://${ADDRESS}`
const PATH = "/resource-manager/v1/folders/f1"
const ASK = { token: TOKEN }
const IAM = "https://iam.api.cloud.yandex.net:443"

/** The services of a document for the tests: Resource Manager and IAM, as the real document lists them. */
const listed = (address: string = ADDRESS) => [
  { id: "iam", address: "iam.api.cloud.yandex.net:443" },
  { id: SERVICE, address },
]

/**
 * The API of Yandex Cloud on the fake `fetch`: the document of the endpoints
 * lists the services, and an address that starts with a key of `answers` is
 * answered with what its function returns.
 */
function fakeCloud(endpoints: readonly unknown[], answers: Record<string, () => Reply | Promise<Reply>> = {}) {
  return stub((call) => {
    if (call.url === ENDPOINTS) return { body: { endpoints } }
    const answer = Object.entries(answers).find(([prefix]) => call.url.startsWith(prefix))
    return answer === undefined ? { status: 404, body: `unexpected request ${call.url}` } : answer[1]()
  })
}

describe("createYandexCloud", () => {
  test("the entry point is the real API of Yandex Cloud unless the option names another one", () => {
    expect(DEFAULT_YANDEX_CLOUD_ENDPOINT).toBe("https://api.cloud.yandex.net")
  })

  test("reads the document once, then asks the service at the address the document gives, with the token", async () => {
    const s = fakeCloud(listed(), { [BASE]: () => ({ body: { id: "f1" } }) })
    const cloud = createYandexCloud({ endpoint: CLOUD })

    expect(await cloud.get(SERVICE, PATH, ASK)).toEqual({ id: "f1" })
    expect(s.calls.map((call) => call.url)).toEqual([ENDPOINTS, `${BASE}${PATH}`])
    // The document is public: it is asked without the token.
    expect(s.calls[0].headers).toEqual({ accept: "application/json" })
    expect(s.calls[1].headers).toEqual({ authorization: `Bearer ${TOKEN}`, accept: "application/json" })
  })

  test("the recorded document of the real API is understood: the service is found among all of them", async () => {
    const document = cloudFixture("endpoints.json")
    expect((document as { endpoints: unknown[] }).endpoints.length).toBeGreaterThan(100)
    const s = stub((call) => (call.url === ENDPOINTS ? { body: document } : { status: 404 }))
    const cloud = createYandexCloud({ endpoint: CLOUD })

    // The address is a host with a port, and HTTPS is meant.
    expect(await cloud.address(SERVICE)).toBe(BASE)
    expect(await cloud.address("iam")).toBe(IAM)
    expect(await cloud.address("organization-manager")).toBe("https://organization-manager.api.cloud.yandex.net:443")
    expect(s.calls.map((call) => call.url)).toEqual([ENDPOINTS])
  })

  test("the document is read once for all the services, asked one after the other or at once", async () => {
    // The entry point with a slash at its end: the document is asked for without doubling it.
    const s = fakeCloud(listed())
    const cloud = createYandexCloud({ endpoint: `${CLOUD}/` })

    expect(await Promise.all([cloud.address(SERVICE), cloud.address("iam"), cloud.address(SERVICE)])).toEqual([BASE, IAM, BASE])
    expect(s.calls.map((call) => call.url)).toEqual([ENDPOINTS])
  })

  test("an address that names its scheme is taken as it is, without the slashes at its end", async () => {
    fakeCloud(listed("http://127.0.0.1:1234///"))
    const cloud = createYandexCloud({ endpoint: CLOUD })

    expect(await cloud.address(SERVICE)).toBe("http://127.0.0.1:1234")
  })

  test("a service the document does not list has no address: nothing is asked of it, now or next time", async () => {
    const s = fakeCloud(listed())
    const cloud = createYandexCloud({ endpoint: CLOUD })

    expect(await cloud.address("no-such-service")).toBeUndefined()
    expect(await cloud.get("no-such-service", "/x", ASK)).toBeUndefined()
    expect(await cloud.get("no-such-service", "/x", ASK)).toBeUndefined()
    // The document came, and it is not read again for a service missing from it.
    expect(s.calls.map((call) => call.url)).toEqual([ENDPOINTS])
  })

  test("an entry of the document without an id or without an address tells nothing", async () => {
    fakeCloud([{ id: "iam", address: "iam.api.cloud.yandex.net:443" }, { id: "no-address" }, { id: "", address: "x:443" }, { address: "y:443" }, null, { id: 7, address: 8 }])
    const cloud = createYandexCloud({ endpoint: CLOUD })

    expect(await cloud.address("iam")).toBe(IAM)
    for (const service of ["no-address", "", "x", "y"]) expect(await cloud.address(service)).toBeUndefined()
  })

  test("a document that did not come is not kept: the next ask reads it again", async () => {
    let attempt = 0
    const s = stub((call) => (call.url === ENDPOINTS ? (++attempt === 1 ? { status: 503 } : { body: { endpoints: listed() } }) : { status: 404 }))
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.address(SERVICE)).toBeUndefined()
    expect(await cloud.address(SERVICE)).toBe(BASE)
    expect(s.calls.map((call) => call.url)).toEqual([ENDPOINTS, ENDPOINTS])
    // The refusal is in the log once, with the status; the answer that came is a debug line.
    expect(lines.map((line) => [line.level, line.message, line.fields.status])).toEqual([
      ["warn", "yandex cloud request rejected", 503],
      ["debug", "yandex cloud request answered", 200],
    ])
    expect(lines[0].fields.endpoint).toBe(ENDPOINTS)
  })

  test.each([
    ["without a list", { endpoints: "none" }],
    ["that is a list and not an object", []],
    ["that is empty", {}],
  ])("a document %s gives no address and says so in the log", async (_, body) => {
    stub(() => ({ body }))
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.address(SERVICE)).toBeUndefined()
    // The answer came (a debug line), and it lists nothing (a warning).
    expect(lines.map((line) => [line.level, line.message])).toEqual([
      ["debug", "yandex cloud request answered"],
      ["warn", "the document of the endpoints of yandex cloud lists nothing"],
    ])
    expect(lines.at(-1)!.fields.endpoint).toBe(ENDPOINTS)
  })

  test("a document that is not JSON gives no address, and the log says that it is not JSON", async () => {
    stub(() => ({ body: "no endpoints here" }))
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.address(SERVICE)).toBeUndefined()
    expect(lines.map((line) => [line.level, line.message])).toEqual([
      ["debug", "yandex cloud request answered"],
      ["warn", "yandex cloud request answered with something that is not JSON"],
    ])
  })

  test("a service that refuses gives nothing, and the refusal is in the log with the status", async () => {
    const s = fakeCloud(listed(), { [BASE]: () => ({ status: 403, body: "PERMISSION_DENIED" }) })
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.get(SERVICE, PATH, ASK)).toBeUndefined()
    // The service is named for the log as it is spoken.
    expect(lines.map((line) => [line.level, line.message, line.fields.status])).toEqual([
      ["debug", "yandex cloud request answered", 200],
      ["warn", "resource manager request rejected", 403],
    ])
    expect(lines[1].fields.endpoint).toBe(`${BASE}${PATH}`)
    expect(s.calls).toHaveLength(2)
  })

  test("an answer that is not JSON gives nothing, and the log says so", async () => {
    fakeCloud(listed(), { [BASE]: () => ({ body: "<html>maintenance</html>" }) })
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.get(SERVICE, PATH, ASK)).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({ level: "warn", message: "resource manager request answered with something that is not JSON" })
    expect(lines.at(-1)!.fields.endpoint).toBe(`${BASE}${PATH}`)
  })

  test("a request that does not complete gives nothing, and the log says why", async () => {
    fakeCloud(listed(), {
      [BASE]: () => {
        throw new Error("connection reset")
      },
    })
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.get(SERVICE, PATH, ASK)).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({ level: "warn", message: "resource manager request did not complete", fields: { error: "connection reset" } })
  })

  test("a request that takes too long is cut and gives nothing", async () => {
    fakeCloud(listed(), { [BASE]: () => new Promise<never>(() => {}) })
    const { lines, log } = fakeLog()
    const cloud = createYandexCloud({ endpoint: CLOUD, log })

    expect(await cloud.get(SERVICE, PATH, { ...ASK, timeoutMs: 20 })).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({ level: "warn", message: "resource manager request did not complete" })
  })

  test("the signal of the caller cuts the request too", async () => {
    fakeCloud(listed(), { [BASE]: () => new Promise<never>(() => {}) })
    const cloud = createYandexCloud({ endpoint: CLOUD })
    const controller = new AbortController()

    const asking = cloud.get(SERVICE, PATH, { ...ASK, signal: controller.signal })
    controller.abort()
    expect(await asking).toBeUndefined()
  })

  test("nothing is written without a log", async () => {
    fakeCloud(listed(), { [BASE]: () => ({ body: { id: "f1" } }) })
    const cloud = createYandexCloud({ endpoint: CLOUD })

    await expect(cloud.get(SERVICE, PATH, ASK)).resolves.toEqual({ id: "f1" })
  })
})
