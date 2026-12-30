import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { RPC_WAIT_LIMIT_MS, RPC_WAIT_PAUSES_MS, checkPlugin, refusalText, serverAbsent, serverOf, updatePlugin, waitForRpc } from "../../src/tui/rpc.js"

/**
 * The refusal of a call made while the server part is not there yet, as the
 * client gives it: a plain object, not an `Error` (seen live in the interface
 * on 2.5.1).
 */
const unavailable = (id = "yandex-ai-studio") => ({ type: "rpc.unavailable", message: `RPC is unavailable: ${id}` })
/** The refusal of a method that failed in the server part, as the client gives it. */
const failed = () => ({ type: "rpc.internal", message: "RPC call failed" })
/** The error of the client itself when the server was not reached (seen live with a request aborted before it was sent). */
const unreachable = () => Object.assign(new Error("Transport: The operation was aborted."), { name: "ClientError", reason: "Transport" })

/** A clock and a sleep that advance the clock instead of waiting. */
function harness() {
  let clock = 0
  const pauses: number[] = []
  const sleep = async (ms: number) => {
    pauses.push(ms)
    clock += ms
  }
  return { pauses, sleep, now: () => clock, advance: (ms: number) => (clock += ms) }
}

describe("serverAbsent: whether the server part is not there yet", () => {
  test("it is not there yet when its domain is not registered, or when the server was not reached", () => {
    expect(serverAbsent(unavailable())).toBe(true)
    expect(serverAbsent(unreachable())).toBe(true)
    // The field decides, not the class: the same refusal carried by an `Error` is read the same way.
    expect(serverAbsent(Object.assign(new Error("RPC is unavailable: yandex-ai-studio"), { type: "rpc.unavailable" }))).toBe(true)
  })

  test("it is there when a method is answered, even by a failure: that answer is final", () => {
    expect(serverAbsent(failed())).toBe(false)
    expect(serverAbsent({ type: "rpc.method_not_found", message: "Unknown RPC method" })).toBe(false)
    expect(serverAbsent(new Error("RPC is unavailable: yandex-ai-studio"))).toBe(false)
    // The shape decides, not the text.
    expect(serverAbsent("RPC is unavailable: yandex-ai-studio")).toBe(false)
    expect(serverAbsent(undefined)).toBe(false)
  })
})

describe("refusalText", () => {
  test("takes the message of a refusal of any shape", () => {
    expect(refusalText(unavailable())).toBe("RPC is unavailable: yandex-ai-studio")
    expect(refusalText(new Error("boom"))).toBe("boom")
    expect(refusalText("just text")).toBe("just text")
  })
})

describe("waitForRpc: a call waits while the server part is not there yet", () => {
  test("returns the first answer, without a pause", async () => {
    const h = harness()
    const result = await waitForRpc(async () => "value", { sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: "value" })
    expect(h.pauses).toEqual([])
  })

  test("asks again, with a growing pause, until the server part is there", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        calls++
        if (calls < 4) throw unavailable()
        return "value"
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: true, value: "value" })
    expect(calls).toBe(4)
    expect(h.pauses).toEqual([250, 500, 1_000])
  })

  test("asks again while the server is not reached as well", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        if (++calls < 3) throw unreachable()
        return "value"
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: true, value: "value" })
    expect(calls).toBe(3)
  })

  test("a method that failed is asked for no more", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        calls++
        throw failed()
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: "RPC call failed" })
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })

  test("a failure after the waits is final too", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        if (++calls < 3) throw unavailable()
        throw failed()
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: "RPC call failed" })
    expect(calls).toBe(3)
  })

  test("gives up after the limit with the text of the last refusal", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        throw unavailable(`attempt ${++calls}`)
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: `RPC is unavailable: attempt ${calls}` })
    // No pause reaches past the limit, and the asks come close to it.
    const total = h.pauses.reduce((sum, ms) => sum + ms, 0)
    expect(h.pauses.slice(3).every((ms) => ms === RPC_WAIT_PAUSES_MS.at(-1))).toBe(true)
    expect(total).toBeLessThanOrEqual(RPC_WAIT_LIMIT_MS)
    expect(total + RPC_WAIT_PAUSES_MS.at(-1)!).toBeGreaterThan(RPC_WAIT_LIMIT_MS)
  })

  test("the time the attempts themselves take counts toward the limit", async () => {
    const h = harness()
    // Each attempt takes 9 s to be refused.
    const result = await waitForRpc(
      async () => {
        h.advance(9_000)
        throw unavailable()
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result.ok).toBe(false)
    // Two more attempts start; the third would run past the limit.
    expect(h.pauses).toEqual([250, 500])
  })

  test("stops asking as soon as what waited is gone", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await waitForRpc(
      async () => {
        calls++
        alive = false
        throw unavailable()
      },
      { sleep: h.sleep, now: h.now, alive: () => alive },
    )
    expect(result.ok).toBe(false)
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })

  test("asks nothing more when what waited is gone by the end of the pause", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await waitForRpc(
      async () => {
        calls++
        throw unavailable()
      },
      {
        // The first pause is where what waited goes away.
        sleep: async (ms) => {
          await h.sleep(ms)
          alive = false
        },
        now: h.now,
        alive: () => alive,
      },
    )
    expect(result).toEqual({ ok: false, error: "RPC is unavailable: yandex-ai-studio" })
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([250])
  })

  test("does not ask again without a pause to keep", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc(
      async () => {
        calls++
        throw unavailable()
      },
      { sleep: h.sleep, now: h.now, pausesMs: [] },
    )
    expect(result.ok).toBe(false)
    expect(calls).toBe(1)
  })
})

describe("waitForRpc with `until`: an answer that is not final yet", () => {
  const notYet = { until: (value: number | null) => value !== null }

  test("asks again until the answer is final", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc<number | null>(async () => (++calls < 3 ? null : 42), { ...notYet, sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: 42 })
    expect(calls).toBe(3)
    expect(h.pauses).toEqual([250, 500])
  })

  test("returns that answer as it is when the limit passes", async () => {
    const h = harness()
    const result = await waitForRpc<number | null>(async () => null, { ...notYet, sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: null })
    // It was asked for until the limit.
    const total = h.pauses.reduce((sum, ms) => sum + ms, 0)
    expect(total).toBeLessThanOrEqual(RPC_WAIT_LIMIT_MS)
    expect(total + RPC_WAIT_PAUSES_MS.at(-1)!).toBeGreaterThan(RPC_WAIT_LIMIT_MS)
  })

  test("waits for the server part and for the answer alike", async () => {
    const h = harness()
    // Refused twice while the server part is not there, then answered `null`
    // until the quota is there.
    const answers: Array<(() => Promise<number | null>)> = [
      async () => {
        throw unavailable()
      },
      async () => {
        throw unavailable()
      },
      async () => null,
      async () => 7,
    ]
    const result = await waitForRpc<number | null>(async () => answers.shift()!(), { ...notYet, sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: 7 })
    expect(h.pauses).toEqual([250, 500, 1_000])
    expect(answers).toEqual([])
  })

  test("the last refusal is a refusal, whatever came before it", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc<number | null>(
      async () => {
        if (++calls === 1) return null
        throw unavailable()
      },
      { ...notYet, sleep: h.sleep, now: h.now, limitMs: 300 },
    )
    expect(result).toEqual({ ok: false, error: "RPC is unavailable: yandex-ai-studio" })
  })

  test("a method that failed is asked for no more here either", async () => {
    const h = harness()
    let calls = 0
    const result = await waitForRpc<number | null>(
      async () => {
        calls++
        throw failed()
      },
      { ...notYet, sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: "RPC call failed" })
    expect(calls).toBe(1)
  })

  test("asks no more once what waited is gone", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await waitForRpc<number | null>(
      async () => {
        calls++
        alive = false
        return null
      },
      { ...notYet, sleep: h.sleep, now: h.now, alive: () => alive },
    )
    expect(result).toEqual({ ok: true, value: null })
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })
})

describe("serverOf: the way from the interface part to the server part", () => {
  test("a call goes to the client the context has at that moment, at every attempt", async () => {
    const h = harness()
    // The client is new after the server restarts; the server part is not
    // there for the first two attempts.
    let made = 0
    const context = {
      client: {
        rpc: () => {
          made++
          return {
            debug: async (input: object) => {
              if (made < 3) throw unavailable()
              return { input, made }
            },
            events: { on: () => () => {} },
          }
        },
      },
    } as unknown as Plugin.Context
    const server = serverOf(context)
    const result = await server.call<{ input: object; made: number }>("debug", {}, { sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: { input: {}, made: 3 } })
    expect(made).toBe(3)
    expect(h.pauses).toEqual([250, 500])
  })

  test("a call ends with what waited: it passes `alive` on", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const context = {
      client: {
        rpc: () => ({
          status: async () => {
            calls++
            alive = false
            throw unavailable()
          },
          events: { on: () => () => {} },
        }),
      },
    } as unknown as Plugin.Context
    const result = await serverOf(context).call("status", {}, { sleep: h.sleep, now: h.now, alive: () => alive })
    expect(result.ok).toBe(false)
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })

  test("the events are those of the client", () => {
    const registered: string[] = []
    const context = {
      client: {
        rpc: () => ({
          events: {
            on: (name: string) => {
              registered.push(name)
              return () => {}
            },
          },
        }),
      },
    } as unknown as Plugin.Context
    const stop = serverOf(context).events.on("auth.stage", () => {})
    expect(registered).toEqual(["auth.stage"])
    expect(stop).toBeInstanceOf(Function)
  })
})

describe("checkPlugin and updatePlugin: the way from the interface part to OpenCode itself, for /yc-update", () => {
  const PACKAGE = "opencode-yandex-ai-studio"
  /**
   * A context whose OpenCode answers the two calls as the test says, and
   * records what it was asked.
   */
  function opencode(check: () => unknown, update: () => unknown, location: unknown = { directory: "/project" }) {
    const calls: { method: string; input: unknown }[] = []
    const context = {
      location,
      data: { location: { default: () => ({ directory: "/default" }) } },
      client: {
        plugin: {
          check: async (input: object) => {
            calls.push({ method: "check", input })
            return check()
          },
          update: async (input: object) => {
            calls.push({ method: "update", input })
            return update()
          },
        },
      },
    } as unknown as Plugin.Context
    return { context, calls }
  }
  /** The list of the plugins as `plugin.check` answers it: the plugin with the marks OpenCode gave. */
  const listed = (marks: Record<string, unknown>) => ({ data: [{ id: "yandex-ai-studio", source: { type: "package", target: PACKAGE, version: "1.4.5", ...marks } }] })

  test("the check asks OpenCode for the package at the location of the window, and the plugin is read out of the answer as the server part reads it", async () => {
    const { context, calls } = opencode(() => listed({ outdated: true }), () => ({}))
    expect(await checkPlugin(context, PACKAGE)).toEqual({ ok: true, value: { state: "available", version: "1.4.5", target: PACKAGE } })
    expect(calls).toEqual([{ method: "check", input: { location: { directory: "/project" }, target: PACKAGE } }])
    // A fresh answer without the mark: npm has nothing newer.
    const fresh = opencode(() => listed({}), () => ({}))
    expect(await checkPlugin(fresh.context, PACKAGE)).toEqual({ ok: true, value: { state: "current", version: "1.4.5", target: PACKAGE } })
    // A plugin OpenCode does not list is not a package to update.
    const absent = opencode(() => ({ data: [] }), () => ({}))
    expect(await checkPlugin(absent.context, PACKAGE)).toEqual({ ok: true, value: { state: "unknown" } })
  })

  test("the update asks OpenCode to install the package at the location of the window", async () => {
    const { context, calls } = opencode(() => ({}), () => ({ data: undefined }))
    expect(await updatePlugin(context, PACKAGE)).toEqual({ ok: true, value: undefined })
    expect(calls).toEqual([{ method: "update", input: { location: { directory: "/project" }, targets: [PACKAGE] } }])
  })

  test("a window without a location of its own names the default one of OpenCode, as its dialog /plugins does", async () => {
    const calls: unknown[] = []
    const context = {
      location: undefined,
      data: { location: { default: () => ({ directory: "/default" }) } },
      client: {
        plugin: {
          check: async (input: object) => {
            calls.push(input)
            return listed({})
          },
          update: async (input: object) => {
            calls.push(input)
            return {}
          },
        },
      },
    } as unknown as Plugin.Context
    await checkPlugin(context, PACKAGE)
    await updatePlugin(context, PACKAGE)
    expect(calls).toEqual([
      { location: { directory: "/default" }, target: PACKAGE },
      { location: { directory: "/default" }, targets: [PACKAGE] },
    ])
  })

  test("a refusal of OpenCode is returned as text, and the call is not repeated", async () => {
    let checks = 0
    let updates = 0
    const { context } = opencode(
      () => {
        checks++
        throw { type: "rpc.internal", message: "npm could not be reached" }
      },
      () => {
        updates++
        throw new Error("Transport: the request was aborted")
      },
    )
    expect(await checkPlugin(context, PACKAGE)).toEqual({ ok: false, error: "npm could not be reached" })
    expect(await updatePlugin(context, PACKAGE)).toEqual({ ok: false, error: "Transport: the request was aborted" })
    // Unlike a call to the server part, a call to OpenCode is not waited for: OpenCode is there when its interface part is.
    expect([checks, updates]).toEqual([1, 1])
  })
})
