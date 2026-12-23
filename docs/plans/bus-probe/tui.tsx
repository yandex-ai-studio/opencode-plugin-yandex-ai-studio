import { Plugin } from "@opencode/plugin/tui"
import { log } from "./log.js"
import { Contract } from "./rpc.js"

/**
 * The interface part of the probe: one line when it starts and the answer of
 * the method `hello` (it says which copy of the plugin answered). The answer
 * is asked on start and then every twenty seconds.
 */
export default Plugin.define({
  id: "bus-probe.tui",
  setup(context) {
    const any = context as unknown as Record<string, unknown>
    const location = any.location as { directory?: string } | undefined
    const dir = location?.directory ?? process.cwd()
    log("tui", "setup", { dir, cwd: process.cwd() })
    const client = context.client.rpc(Contract)

    const call = () => {
      client
        .hello({ label: `tui of ${process.cwd()}` })
        .then((answer) => log("tui", "method hello answered", { dir, answeredBy: answer.dir }))
        .catch((err) => log("tui", "method hello failed", { dir, error: JSON.stringify(err) }))
    }
    setTimeout(call, 3_000)
    const timer = setInterval(call, 20_000)
    return () => {
      clearInterval(timer)
      log("tui", "disposed", { dir })
    }
  },
})
