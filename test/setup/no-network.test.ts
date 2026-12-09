/**
 * The guard itself must hold: if Bun routes a request around every patched
 * entry point, these tests fail instead of letting traffic leave silently.
 */
import { describe, expect, test } from "bun:test"
import http from "node:http"
import net from "node:net"

const isGuardError = (err: unknown) =>
  err instanceof Error && err.message.includes("Network access is blocked in tests")

/** Runs `run` and returns the error it failed with. */
async function errorOf(run: () => unknown): Promise<unknown> {
  try {
    await run()
  } catch (err) {
    return err
  }
  return undefined
}

describe("network guard", () => {
  test("fetch to an external host is blocked", async () => {
    expect(isGuardError(await errorOf(() => fetch("https://apps.ai.api.cloud.yandex.net/v1/models")))).toBe(true)
  })

  test("http.get to an external host is blocked", async () => {
    const err = await errorOf(
      () =>
        new Promise((_resolve, reject) => {
          const req = http.get("http://example.com/", () =>
            // A response from an external host would mean the guard did not hold.
            reject(new Error("external request was not blocked")),
          )
          req.on("error", reject)
        }),
    )
    expect(isGuardError(err)).toBe(true)
  })

  test("http.request to an external address is blocked", async () => {
    const err = await errorOf(
      () =>
        new Promise((_resolve, reject) => {
          const req = http.request({ host: "192.0.2.1", port: 80, path: "/" }, () =>
            reject(new Error("external request was not blocked")),
          )
          req.on("error", reject)
          req.end()
        }),
    )
    expect(isGuardError(err)).toBe(true)
  })

  test("a raw socket to an external address is blocked", async () => {
    expect(isGuardError(await errorOf(() => net.connect({ host: "192.0.2.1", port: 9 })))).toBe(true)
  })

  test("name resolution of an external host is blocked", async () => {
    expect(isGuardError(await errorOf(() => net.connect({ host: "example.com", port: 80 })))).toBe(true)
  })

  test("loopback HTTP is reachable", async () => {
    const server = http.createServer((_req, res) => res.end("pong"))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as net.AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/`)
      expect(await res.text()).toBe("pong")
      const viaHttp = await new Promise<string>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/`, (r) => {
            let body = ""
            r.on("data", (chunk: Buffer) => (body += chunk.toString()))
            r.on("end", () => resolve(body))
          })
          .on("error", reject)
      })
      expect(viaHttp).toBe("pong")
    } finally {
      server.close()
    }
  })
})
