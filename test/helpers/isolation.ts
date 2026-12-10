/**
 * Checks that the test process has no way to leave the machine.
 *
 * The tests that start the real `opencode` run inside a network namespace on
 * Linux (`test/helpers/netns.sh`). OpenCode is a child process and inherits
 * it, so it cannot reach anything beyond the fakes on 127.0.0.1, whatever its
 * own switches say.
 */
import { spawnSync } from "node:child_process"

/** Exit status of `netns.sh` when it cannot create the network namespace. */
export const NETNS_UNAVAILABLE = 70

/**
 * The error code of a connection attempt to an address outside: `ENETUNREACH`
 * inside the namespace. A connect that succeeds, times out or is refused
 * means the network is not cut off.
 *
 * The attempt is made by a child Node process: the test-wide network guard
 * stops such connections inside the test process itself, before the OS does,
 * and Bun reports this failure differently.
 */
export function outsideConnectError(address: string): string | undefined {
  const [host, port] = address.split(":")
  const script = `
    const socket = require("node:net").connect({ host: ${JSON.stringify(host)}, port: ${Number(port)} })
    const done = (code) => { console.log(code); process.exit(0) }
    socket.on("connect", () => done("CONNECTED"))
    socket.on("error", (error) => done(error.code ?? "ERROR"))
    setTimeout(() => done("TIMEOUT"), 8000).unref()
  `
  const child = spawnSync("node", ["-e", script], { encoding: "utf8", timeout: 12_000 })
  return child.status === 0 ? child.stdout.trim() : `EXIT ${child.status ?? child.signal}`
}

/** Fails with an explanation when the test process can reach the network. */
export function expectNetworkIsolated(): void {
  const code = outsideConnectError("1.1.1.1:443")
  if (code === "ENETUNREACH") return
  const reason =
    code === "CONNECTED"
      ? "the connection succeeded"
      : code === "TIMEOUT"
        ? "the connection attempt did not fail at once"
        : `the connection attempt ended with "${code}"`
  throw new Error(
    `The tests run with access to the network: ${reason}. ` +
      `Start them through test/helpers/netns.sh (as the npm scripts do), ` +
      `which on Linux cuts the network down to loopback.`,
  )
}
