/**
 * Test doubles for the plugin's HTTP calls: a recording `fetch` stub and
 * access to the recorded AI Studio responses.
 */
import { readFileSync } from "node:fs"

export interface HttpCall {
  readonly url: string
  readonly method: string
  /** Header names are lower-case, as `Headers` stores them. */
  readonly headers: Record<string, string>
  readonly body: string | undefined
  readonly signal: AbortSignal | null
}

export interface Reply {
  readonly status?: number
  readonly body?: string | object
  readonly headers?: Record<string, string>
}

export type Handler = (call: HttpCall) => Reply | Promise<Reply>

export interface FetchStub {
  readonly calls: HttpCall[]
  restore(): void
}

/** Replaces `globalThis.fetch` for the test; `restore()` puts the guard's fetch back. */
export function stubFetch(handler: Handler): FetchStub {
  const real = globalThis.fetch
  const calls: HttpCall[] = []
  const stubbed = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value
    })
    const call: HttpCall = {
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal ?? null,
    }
    calls.push(call)
    const reply = await new Promise<Reply>((resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(call.signal?.reason), { once: true })
      Promise.resolve(handler(call)).then(resolve, reject)
    })
    const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {})
    return new Response(body, { status: reply.status ?? 200, headers: reply.headers })
  }) as typeof fetch
  globalThis.fetch = stubbed
  return {
    calls,
    restore: () => {
      // A test may install another stub on top of this one: put the previous
      // function back only while this stub is still the active one.
      if (globalThis.fetch === stubbed) globalThis.fetch = real
    },
  }
}

/** A recorded AI Studio response (see test/fixtures/aistudio/README.md). */
export function fixture(name: string): object {
  return JSON.parse(readFileSync(`${import.meta.dir}/../../fixtures/aistudio/generated/${name}`, "utf8")) as object
}

export const ENDPOINT = "https://aistudio.invalid/v1"
export const TOKEN = "t0ken-0123456789-abcdefghijklmnop"
export const FOLDER = "b1gfixtures000000000"
/** Where the API of Yandex Cloud is in unit tests: the option `yandexCloudEndpoint` of the plugin; answered by the same fake `fetch`. */
export const CLOUD = "https://cloud.invalid"
/** The cloud of the folder of the fixtures, as in `subscriptions.json` and in the fixtures of Yandex Cloud. */
export const CLOUD_ID = "yc.fixtures.cloud"

/** A fixture of the API of Yandex Cloud (see test/fixtures/yandex-cloud/README.md). */
export function cloudFixture(name: string): object {
  return JSON.parse(readFileSync(`${import.meta.dir}/../../fixtures/yandex-cloud/${name}`, "utf8")) as object
}
