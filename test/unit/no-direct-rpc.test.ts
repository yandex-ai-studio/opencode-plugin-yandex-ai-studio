import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

/**
 * What it means to take the client of the server in the source of the
 * interface part: reading it off something (`context.client`), taking it
 * out of the context (`const { client } = context`), or passing it on as a
 * shorthand property (`{ client }`).
 */
const DIRECT_CLIENT_USE = /\.client\b|[[{(,]\s*client\s*[,}:]/

/** Every file of the interface part, under `src/tui/`. */
function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : []
  })
}

describe("the way from the interface part to the server part", () => {
  // A call to the server part waits while the server part is not there yet,
  // and that waiting lives in one place, `src/tui/rpc.ts`. OpenCode loads the
  // server part of a directory anew long after the window of that directory
  // was opened, and a call made around that place is refused: so the window
  // of `/yc-usage` showed "RPC is unavailable" once.
  test("the guard knows every way of taking the client", () => {
    const taken = [
      "context.client.rpc(YandexAuth)",
      "props.context.client",
      "const { client } = context",
      "const { theme, client } = context",
      "const { client: c } = context",
      "function draw({ client }: Plugin.Context) {}",
      "pass({ client })",
    ]
    const notTaken = [
      "const server = serverOf(context)",
      'server.call("status", {})',
      "the client of the SDK types each of them on its own",
      "// A sentence that ends with client.",
      "const clients = 1",
    ]
    for (const source of taken) expect(DIRECT_CLIENT_USE.test(source)).toBe(true)
    for (const source of notTaken) expect(DIRECT_CLIENT_USE.test(source)).toBe(false)
  })

  test("no file of the interface part but rpc.ts takes the client of the server", () => {
    const root = join(import.meta.dir, "..", "..", "src", "tui")
    const door = join("tui", "rpc.ts")
    const offenders = sources(root)
      .filter((path) => !path.endsWith(door))
      .filter((path) => DIRECT_CLIENT_USE.test(readFileSync(path, "utf8")))
    expect(offenders.map((path) => path.slice(root.length + 1))).toEqual([])
  })
})
