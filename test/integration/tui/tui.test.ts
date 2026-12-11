/**
 * The plugin's interface in the real `opencode` TUI, started in a pseudoterminal.
 *
 * What is replaced is the same as in the `opencode run` tests: AI Studio is a
 * server on 127.0.0.1, `yc` is a script, OpenCode gets its own directories.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { FOLDER, sandbox, startFakeStudio, TOKEN } from "../opencode-run/helpers.js"
import { CAN_RUN, startTui, type Tui } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const USAGE = "/v1/api/codex/usage"
const USAGE_DESCRIPTION = "Show Yandex AI Studio subscription usage and rate limits"
const DEBUG_DESCRIPTION = "Options, token, models and quota"

describe.skipIf(!CAN_RUN)("the plugin in the TUI", () => {
  let studio: ReturnType<typeof startFakeStudio>
  let box: ReturnType<typeof sandbox>
  let tui: Tui | undefined

  // Starting the real interface takes a few seconds.
  const TIMEOUT = 30_000

  /** Starts the real interface with the plugin pointed at the fakes. */
  async function openTui(usage?: Record<string, unknown>) {
    if (usage !== undefined) {
      studio.close()
      studio = startFakeStudio({}, { [USAGE]: () => Response.json(usage) })
    }
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    tui = startTui(
      box.env({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(box.dir, "yc.log") }),
      box.dir,
    )
    // The home screen with its status line means the interface is up.
    await tui.waitFor("ctrl+p commands")
    return tui
  }

  beforeEach(() => {
    studio = startFakeStudio()
    box = sandbox()
  }, TIMEOUT)

  afterEach(async () => {
    await tui?.close()
    tui = undefined
    studio.close()
    box.cleanup()
  }, TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the indicator is in the status line from the start, without /yc-usage", async () => {
    // The server part has usually sent the usage before the interface part
    // listens for it, and the event is not repeated.
    const screen = await openTui()
    await screen.waitFor("YC[29%/35%]")
  }, TIMEOUT)

  test("the plugin is on the screen of connections of OpenCode", async () => {
    const screen = await openTui()
    await screen.waitFor("YC[29%/35%]")
    // The command is submitted with one Enter: a second one would pick the first row of the list.
    screen.write("/connect")
    await screen.waitFor("Connect an integration")
    await Bun.sleep(400)
    screen.write("\r")
    await screen.waitFor("Search")
    // The list is long; the plugin is found through the search.
    screen.write("yandex")
    const list = await screen.waitFor("Yandex AI Studio")
    // The row of the plugin: its name on the screen of connections.
    expect(list.some((line) => line.includes("Yandex AI Studio"))).toBe(true)
  }, TIMEOUT)

  test("/yc-usage opens a window with the quota, and c copies it", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    // A window, not a toast: it has the title and the keys, and it stays.
    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /5h window\s+29%/.test(line))).toBe(true)
    expect(window.some((line) => /7d window\s+35%/.test(line))).toBe(true)
    expect(window.some((line) => /copy\s+c$/.test(line))).toBe(true)

    screen.write("c")
    await screen.waitFor("✓ copied")
    expect(screen.copied()).toHaveLength(1)
    expect(screen.copied()[0]).toContain("5h window: 29%")
    expect(screen.copied()[0]).toContain("Plan: enterprise")

    await screen.waitFor("YC[29%/35%]")
  }, TIMEOUT)

  test("/yc-debug opens a window with the options, the subscription with its quota, the token and the models; Esc closes it", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((line) => line.includes("Options"))).toBe(true)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)
    expect(window.some((line) => /Subscription Info/.test(line))).toBe(true)
    expect(window.some((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /Folder source\s+from the options/.test(line))).toBe(true)
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /State\s+valid/.test(line))).toBe(true)
    expect(window.some((line) => /Windows\s+5h 29% · 7d 35%/.test(line))).toBe(true)
    // The whole window is on the screen: the sections after the quota and the footer with the keys.
    const lines = window
    const quota = lines.findIndex((line) => line.includes("5h 29% · 7d 35%"))
    expect(quota).toBeGreaterThan(0)
    expect(lines.slice(quota + 1).some((line) => /copy\s+c$/.test(line))).toBe(true)
    // The token is shown by its beginning only.
    expect(window.join("\n")).not.toContain(TOKEN)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: debug"))).toBe(false)
  }, TIMEOUT)

  test("the command palette offers the same window under its name", async () => {
    const screen = await openTui()
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("yandex ai studio: debug")
    await screen.waitFor("Yandex AI Studio: debug")
    screen.write("\r")

    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((line) => line.includes("Options"))).toBe(true)
  }, TIMEOUT)

  test("c hands the window as text to the terminal and says so", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("State")

    // The test interface has no display, so the clipboard of the system is out of
    // reach and only the terminal is left. The window must say which of the two it was.
    screen.write("c")
    const window = await screen.waitFor("✓ copied")
    expect(window.some((line) => line.includes("Debug info handed to the terminal"))).toBe(true)

    // The terminal gets the text of the window, without the token in full.
    const copied = screen.copied()
    expect(copied).toHaveLength(1)
    expect(copied[0]).toContain("Options")
    expect(copied[0]).toContain(`folderId: ${FOLDER}`)
    expect(copied[0]).toContain("State: valid")
    expect(copied[0]).toContain("Windows: 5h 29% · 7d 35%")
    expect(copied[0]).not.toContain(TOKEN)
  }, TIMEOUT)

  test("the status line shows a window that is almost exhausted", async () => {
    const screen = await openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 85, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /5h window\s+85%/.test(line))).toBe(true)
    await screen.waitFor("YC[85%/35%]")
  }, TIMEOUT)

  test("an exhausted limit is reported as an error", async () => {
    const screen = await openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    // The window is waited for by its title: the indicator shows the same numbers from the start,
    // and a toast says the same words. In the window a value follows the name without a colon.
    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /5h window\s+100%/.test(line))).toBe(true)
    expect(window.some((line) => /Limit reached!\s*$/.test(line))).toBe(true)
    await screen.waitFor("YC[100%/35%]")
  }, TIMEOUT)

  test("an exhausted limit does not also come as a toast over the window", async () => {
    const screen = await openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    const aboutLimit = (line: string) => line.includes("Subscription limit reached")
    // The quota read at the start may report the limit with a toast; it goes away by itself.
    const gone = Date.now() + 20_000
    while (screen.lines().some(aboutLimit) && Date.now() < gone) await Bun.sleep(100)
    expect(screen.lines().some(aboutLimit)).toBe(false)

    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)
    const window = await screen.waitFor("Limit reached!")
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    // The window has the numbers of its own refresh, so the event of that refresh has come and gone.
    await Bun.sleep(1_000)
    expect(screen.lines().some(aboutLimit)).toBe(false)
  }, TIMEOUT)
})
