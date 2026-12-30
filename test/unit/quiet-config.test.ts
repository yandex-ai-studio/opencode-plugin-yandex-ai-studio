// The least disturbing configuration of the plugin — everything the plugin
// does without being asked is switched off — is named in three places:
// `QUIET_OPTIONS` (scripts/demo/quiet.ts), the example of the config in the
// README and the mode `quiet` of the demonstration copy. The test keeps the
// three equal, so that the README does not promise what the copy does not
// show, and every switch is an option of the plugin.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { OPTION_NAMES } from "../../src/index.js"
import { MODES } from "../../scripts/demo/demo.js"
import { QUIET_OPTIONS } from "../../scripts/demo/quiet.js"

// The file may come with the ends of lines of Windows: nothing below depends on them.
const README = readFileSync(new URL("../../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n")
const HEADING = "### Самая тихая конфигурация"

/** The section of the README about the least disturbing configuration: from its heading to the next heading of its level. */
function section(): string {
  const start = README.indexOf(HEADING)
  expect(start).toBeGreaterThan(-1)
  const rest = README.slice(start + HEADING.length)
  const end = rest.search(/\n## /)
  return end === -1 ? rest : rest.slice(0, end)
}

/** The options of the example of the config in the section: the first block of jsonc it holds. */
function exampleOptions(): unknown {
  const block = section().match(/```jsonc\n([\s\S]*?)\n```/)
  expect(block).not.toBeNull()
  // A comment stands on a line of its own; no string of the example holds `//`.
  const json = block![1]!.replace(/^\s*\/\/.*$/gm, "")
  const config = JSON.parse(json) as { plugins: { options: unknown }[] }
  expect(config.plugins).toHaveLength(1)
  return config.plugins[0]!.options
}

describe("the least disturbing configuration", () => {
  test("every switch is an option of the plugin, and each is off", () => {
    const entries = Object.entries(QUIET_OPTIONS)
    expect(entries.length).toBeGreaterThan(0)
    for (const [name, value] of entries) {
      expect(OPTION_NAMES as readonly string[]).toContain(name)
      expect(value === false || value === null).toBe(true)
    }
  })

  test("the README names the same options in its example, and the demonstration copy starts with them", () => {
    expect(exampleOptions()).toEqual(QUIET_OPTIONS)
    expect(MODES.quiet.options).toMatchObject(QUIET_OPTIONS)
    // The reader is told where to look at the configuration.
    expect(section()).toContain("scripts/demo/demo.sh quiet")
  })
})
