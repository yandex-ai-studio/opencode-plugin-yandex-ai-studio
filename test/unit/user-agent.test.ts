import { describe, expect, test } from "bun:test"
import pkg from "../../package.json" with { type: "json" }
import { openCodeUserAgent, PLUGIN, pluginUserAgent } from "../../src/user-agent.js"

/** What OpenCode tells the plugin about itself (`ctx.app`). */
const app = { name: "opencode", version: "2.5.1", channel: "stable" }
const OPENCODE = "opencode/stable/2.5.1/opencode"

describe("the User-Agent of the requests to Yandex AI Studio", () => {
  test("the one of OpenCode follows the formula of OpenCode: opencode/<channel>/<version>/<name>", () => {
    expect(openCodeUserAgent(app)).toBe(OPENCODE)
  })

  test("the plugin is named with the name and the version of its package", () => {
    expect(PLUGIN).toBe(`${pkg.name}/${pkg.version}`)
    expect(PLUGIN).toBe("opencode-yandex-ai-studio/0.1.1")
    expect(pluginUserAgent(app, OPENCODE)).toBe(`${OPENCODE} (opencode-yandex-ai-studio/0.1.1)`)
  })

  test("without the one of OpenCode the User-Agent is built from what OpenCode told about itself", () => {
    const built = pluginUserAgent(app, OPENCODE)
    expect(pluginUserAgent(app, null)).toBe(built)
    expect(pluginUserAgent(app, undefined)).toBe(built)
    expect(pluginUserAgent(app, "")).toBe(built)
  })

  test("a value that already names the plugin is kept as it is", () => {
    const once = pluginUserAgent(app, OPENCODE)
    expect(pluginUserAgent(app, once)).toBe(once)
  })
})
