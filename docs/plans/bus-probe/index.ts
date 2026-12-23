import { brief, log } from "./log.js"
import { Contract } from "./rpc.js"

/**
 * The server part of the probe. Every copy the server makes writes one line
 * when it starts, listens for the event of the contract through the plugin's
 * own subscription, sends the event by itself every seven seconds, and answers
 * the method `hello` with the directory it serves.
 */
export default {
  id: "bus-probe",
  async setup(ctx) {
    const any = ctx as unknown as Record<string, unknown>
    const location = any.location as { directory?: string } | undefined
    const dir = location?.directory ?? "?"
    log("server", "setup", { dir })

    const subscribe = any.event as { subscribe?: (input: { types: string[] }) => Promise<AsyncIterable<unknown>> | AsyncIterable<unknown> } | undefined
    if (!subscribe?.subscribe) log("server", "ctx.event.subscribe is absent", { dir })
    else {
      void (async () => {
        try {
          const stream = await subscribe.subscribe!({ types: ["rpc.bus-probe.changed"] })
          log("server", "subscribed through ctx.event.subscribe", { dir })
          for await (const event of stream) log("server", "RECEIVED through ctx.event.subscribe", { dir, event: brief(event) })
          log("server", "subscription ended", { dir })
        } catch (err) {
          log("server", "subscription failed", { dir, error: String(err) })
        }
      })()
    }

    let n = 0
    const rpc = await ctx.rpc.register(Contract, {
      hello: async (input) => {
        log("server", "method hello called", { dir, input })
        return { dir, pid: process.pid }
      },
    })
    log("server", "ready", { dir })
    const tick = () => {
      const k = n++
      void rpc.events
        .emit("changed", { n: k })
        .then(() => log("server", "event sent", { dir, n: k }))
        .catch((err) => log("server", "sending the event failed", { dir, error: String(err) }))
    }
    const timer = setInterval(tick, 7_000)
    return async () => {
      clearInterval(timer)
      log("server", "disposed", { dir })
    }
  },
}
