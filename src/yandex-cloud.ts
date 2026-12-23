/**
 * The API of Yandex Cloud: where its services are, and how to ask them.
 *
 * Every service of Yandex Cloud has an address of its own. The document of
 * endpoint discovery lists them by id (`resource-manager`, `iam`, ...):
 * `GET {endpoint}/endpoints`. The document is public: no token is needed to
 * read it. The plugin reads it once, when a service is asked for the first
 * time: the addresses do not change while OpenCode runs, so the document and
 * every address are kept until the plugin is unloaded.
 *
 * A request to a service is made with the IAM token of the account. Today
 * only the window of `/yc-debug` asks Yandex Cloud, for the names of the
 * folder and of its cloud (`src/resource-manager.ts`). Nothing here is a
 * failure of the plugin: an answer that does not come is `undefined`, and the
 * reason is in the log (from `request()`).
 */
import { ApiHttpError, request, type RequestKind, type RequestLog } from "./models.js"

/** The entry point of the API of Yandex Cloud; the option `yandexCloudEndpoint` can name another one. */
export const DEFAULT_YANDEX_CLOUD_ENDPOINT = "https://api.cloud.yandex.net"
/** How long one request may take unless the caller says otherwise. */
const DEFAULT_TIMEOUT_MS = 5_000

/** What a request takes besides its address: the way to cut it short. */
export interface AskOptions {
  /** Cuts the request short: the caller limits several requests together with it. */
  signal?: AbortSignal
  /** How long this one request may take. */
  timeoutMs?: number
}

/** The same, with what a request to a service is authorized with. */
export interface ServiceAskOptions extends AskOptions {
  /** The IAM token of the account. */
  token: string
}

export interface YandexCloud {
  /**
   * The address of a service, as a URL without a trailing slash, by the id the
   * document of endpoint discovery lists it under. `undefined` when the
   * document did not come, or does not list the service.
   */
  address(service: string, opts?: AskOptions): Promise<string | undefined>
  /**
   * Asks a service: `GET {the address of the service}{path}` with the IAM
   * token. The answer as JSON, or `undefined` when nothing came: no address
   * for the service, a refusal, a request that did not complete, an answer
   * that is not JSON.
   */
  get(service: string, path: string, opts: ServiceAskOptions): Promise<unknown>
}

/**
 * The address of a service as a URL. The document of the real API gives a
 * host with a port (`resource-manager.api.cloud.yandex.net:443`), and HTTPS
 * is meant. An address that names its scheme is taken as it is: a fake server
 * in the tests has no HTTPS and says so (`http://127.0.0.1:1234`).
 */
const serviceURL = (address: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address.replace(/\/+$/, "") : `https://${address}`

/** The name of a service for the log: `resource-manager` → `resource manager`. */
const serviceName = (service: string): RequestKind => service.replace(/-/g, " ")

export function createYandexCloud(client: { endpoint: string; log?: RequestLog }): YandexCloud {
  const endpoint = client.endpoint.replace(/\/+$/, "")

  /** The addresses the document gave, by the id of the service. */
  const addresses = new Map<string, string>()
  /** True once the document came: it is not read again, and a service missing from it stays missing. */
  let discovered = false
  /** The reading of the document in progress; several services asked for at once share it. */
  let reading: Promise<boolean> | undefined

  /** One request. The errors are those of every request of the plugin: `ApiHttpError` carries the status. */
  async function ask(url: string, opts: AskOptions, init: RequestInit, kind: RequestKind): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const abort = () => controller.abort()
    opts.signal?.addEventListener("abort", abort)
    try {
      return await request(client.log, url, { ...init, signal: controller.signal }, kind)
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", abort)
    }
  }

  /**
   * The answer of a request as JSON when it came; `undefined` when nothing
   * came, with the reason in the log. A caller that gets an answer may still
   * find it unusable, and says so for itself.
   */
  async function askJson(url: string, opts: AskOptions, init: RequestInit, kind: RequestKind): Promise<{ value: unknown } | undefined> {
    try {
      const res = await ask(url, opts, init, kind)
      if (!res.ok) {
        // The body is not read: the status says enough, and the body may be long.
        void res.body?.cancel().catch(() => undefined)
        throw new ApiHttpError(`${url} → HTTP ${res.status}`, res.status)
      }
      return { value: await res.json() }
    } catch (error) {
      // A refusal or a request that did not complete is written by `request()`; an answer that is not JSON is not.
      if (error instanceof SyntaxError) client.log?.warn(`${kind} request answered with something that is not JSON`, { endpoint: url })
      return undefined
    }
  }

  /**
   * `GET {endpoint}/endpoints`: the services with their addresses, or
   * `undefined` when the document did not come or lists nothing.
   */
  async function discover(opts: AskOptions): Promise<Map<string, string> | undefined> {
    const url = `${endpoint}/endpoints`
    // The document is public: it is asked without the token.
    const answer = await askJson(url, opts, { headers: { accept: "application/json" } }, "yandex cloud")
    // That nothing came is already in the log.
    if (answer === undefined) return undefined
    const list = (answer.value as { endpoints?: unknown } | null)?.endpoints
    if (!Array.isArray(list)) {
      client.log?.warn("the document of the endpoints of yandex cloud lists nothing", { endpoint: url })
      return undefined
    }
    const found = new Map<string, string>()
    for (const entry of list) {
      const { id, address } = (entry ?? {}) as { id?: unknown; address?: unknown }
      // An entry without an id or without an address tells nothing.
      if (typeof id === "string" && id !== "" && typeof address === "string" && address !== "") found.set(id, address)
    }
    return found
  }

  function address(service: string, opts: AskOptions = {}): Promise<string | undefined> {
    if (discovered) return Promise.resolve(addresses.get(service))
    // The document is read once for every service. A reading that did not come is not kept: the next ask reads again.
    reading ??= discover(opts).then((found) => {
      reading = undefined
      if (found === undefined) return false
      for (const [id, address] of found) addresses.set(id, serviceURL(address))
      discovered = true
      return true
    })
    return reading.then((came) => (came ? addresses.get(service) : undefined))
  }

  async function get(service: string, path: string, opts: ServiceAskOptions): Promise<unknown> {
    const base = await address(service, opts)
    if (base === undefined) return undefined
    const url = `${base}${path}`
    const answer = await askJson(url, opts, { headers: { authorization: `Bearer ${opts.token}`, accept: "application/json" } }, serviceName(service))
    return answer?.value
  }

  return { address, get }
}
