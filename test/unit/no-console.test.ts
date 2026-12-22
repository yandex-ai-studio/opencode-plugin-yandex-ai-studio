import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

/** Every file of the plugin's code, under `src/`. */
function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : []
  })
}

describe("the console of the plugin", () => {
  // The messages of the plugin go to its log file (src/log.ts). The console
  // is forbidden even in a comment: a line of the console in the server part
  // can be taken by OpenCode for the readiness line of a standalone server.
  test("no file under src/ uses the console", () => {
    const root = join(import.meta.dir, "..", "..", "src")
    const offenders = sources(root).filter((path) => readFileSync(path, "utf8").includes("console."))
    expect(offenders.map((path) => path.slice(root.length + 1))).toEqual([])
  })
})
