/**
 * A click on the indicator of the plugin in the real `opencode` interface:
 * the quota indicator under the prompt input opens the window of `/yc-usage`
 * on a click, as the command does. OpenCode asks the terminal for mouse events
 * itself (`tui.mouse`, on by default); the test sends what the terminal
 * reports about a press and a release at the cell of the indicator. The tests
 * are files by scenario that run side by side; the README next to this file
 * says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, TEST_TIMEOUT, click, fixture, startSession } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("a click on the indicator", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("a click on the quota indicator on the home screen opens the window of /yc-usage", async () => {
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]", 120_000)
    click(screen, "YC[29%/35%]")
    // The window is waited for by a line of the quota: its title and keys are drawn while the body still
    // says that the quota is being asked for.
    const window = await screen.waitFor(/5h window\s+29%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)

    // Esc closes the window; the indicator stays under the prompt input.
    screen.write("\x1b")
    for (let i = 0; i < 50 && screen.lines().some((line) => line.includes("Yandex AI Studio: usage")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: usage"))).toBe(false)
    expect(screen.lines().some((line) => line.includes("YC[29%/35%]"))).toBe(true)
  }, TEST_TIMEOUT)

  test("a click on the indicator inside a session opens the window too", async () => {
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]", 120_000)
    await startSession(screen)
    await screen.waitFor("pong", 120_000)
    click(screen, "YC[29%/35%]")
    const window = await screen.waitFor(/5h window\s+29%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
  }, TEST_TIMEOUT)
})
