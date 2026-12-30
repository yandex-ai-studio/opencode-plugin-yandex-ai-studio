/**
 * The window of `/yc-debug` in the real `opencode` interface: what it shows
 * and how it is opened and copied. The tests are files by scenario that run
 * side by side; the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, TEST_TIMEOUT, accessToken, fixture, openDebug, withoutBar } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the window of /yc-debug in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-debug opens a window with the options, the subscription with its quota, the token and the models; Esc closes it", async () => {
    // The whole window is to be on the screen here, to the log and the footer: the body is longer than the
    // window at forty rows, so the terminal is taller.
    const screen = await fx.openTui(undefined, {}, { rows: 60 })
    const window = await openDebug(screen)
    expect(window.some((line) => line.includes("Options"))).toBe(true)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)
    expect(window.some((line) => /Subscription Info/.test(line))).toBe(true)
    expect(window.some((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /Folder source\s+from the options/.test(line))).toBe(true)
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /State\s+valid/.test(line))).toBe(true)
    // The log of the plugin: its file, to look into when something is off.
    expect(window.some((line) => /File\s+.*opencode-yandex-ai-studio\.log/.test(line))).toBe(true)
    expect(window.some((line) => /Level\s+INFO/.test(line))).toBe(true)
    expect(window.some((line) => /Windows\s+5h 29% · 7d 35%/.test(line))).toBe(true)
    // The whole window is on the screen: the sections after the quota and the footer with the keys.
    const lines = window
    const quota = lines.findIndex((line) => line.includes("5h 29% · 7d 35%"))
    expect(quota).toBeGreaterThan(0)
    expect(lines.slice(quota + 1).some((line) => /copy\s+c$/.test(line))).toBe(true)
    // The token is shown by its beginning only.
    const token = accessToken(fx)
    expect(window.join("\n")).toContain(`${token.slice(0, 6)}…`)
    expect(window.join("\n")).not.toContain(token)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: debug"))).toBe(false)
  }, TEST_TIMEOUT)

  test("a key of the config that is not an option of this version is named as ignored, not listed as an option", async () => {
    const screen = await fx.openTui(undefined, { modelsEndpoint: null })
    // The body scrolls at this height of the terminal, and the window draws its bar at the right of every row:
    // the rows are read without it.
    await openDebug(screen)
    const window = withoutBar(screen)
    expect(window.some((line) => /Ignored\s+options this version does not read: modelsEndpoint\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /modelsEndpoint\s+null\s*$/.test(line))).toBe(false)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: debug"))).toBe(false)
  }, TEST_TIMEOUT)

  test("the command palette offers the same window under its name", async () => {
    const screen = await fx.openTui()
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("yandex ai studio: debug")
    await screen.waitFor("Yandex AI Studio: debug")
    screen.write("\r")

    // The palette names the command by the title of its window, so right after Enter the title is on the screen
    // whether the window is drawn or not (seen as a failure in a parallel run). The window is waited for by a
    // line that only it has.
    const window = await screen.waitFor("Subscription Info")
    expect(window.some((line) => line.includes("Yandex AI Studio: debug"))).toBe(true)
    expect(window.some((line) => line.includes("Options"))).toBe(true)
  }, TEST_TIMEOUT)

  test("c hands the window as text to the terminal and says so", async () => {
    // A dialog of OpenCode stands above its toasts. With the body as long as it is, at forty rows the window
    // takes all the height it may, and the toast of the copy is hidden behind it; on a taller terminal the
    // window leaves the top of the screen free, and the toast is read there.
    const screen = await fx.openTui(undefined, {}, { rows: 60 })
    await openDebug(screen)

    // The test interface has no display, so the clipboard of the system is out of
    // reach and only the terminal is left. The window must say which of the two it was.
    screen.write("c")
    const window = await screen.waitFor("Debug info handed to the terminal")
    expect(window.some((line) => line.includes("✓ copied"))).toBe(true)

    // The terminal gets the text of the window, without the token in full.
    const copied = screen.copied()
    expect(copied).toHaveLength(1)
    expect(copied[0]).toContain("Options")
    expect(copied[0]).toContain(`folderId: ${FOLDER}`)
    expect(copied[0]).toContain("State: valid")
    expect(copied[0]).toContain("Windows: 5h 29% · 7d 35%")
    expect(copied[0]).not.toContain(accessToken(fx))
  }, TEST_TIMEOUT)
})
