/**
 * A click on the indicator of the plugin in the real `opencode` interface:
 * the quota indicator under the prompt input opens the window of `/yc-usage`
 * on a click, as the command does, and the indicator asking to sign in starts
 * the sign-in, as `/yc-auth` does. OpenCode asks the terminal for mouse events
 * itself (`tui.mouse`, on by default); the test sends what the terminal
 * reports about a press and a release at the cell of the indicator. The tests
 * are files by scenario that run side by side; the README next to this file
 * says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, SIGNOUT_DESCRIPTION, TEST_TIMEOUT, click, fixture, startSession } from "./helpers.js"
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
    await click(screen, "YC[29%/35%]")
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
    await click(screen, "YC[29%/35%]")
    const window = await screen.waitFor(/5h window\s+29%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
  }, TEST_TIMEOUT)

  test("a click on the indicator asking to sign in starts the sign-in: the browser signs in, and the quota returns", async () => {
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]", 120_000)
    // The user signs out: the indicator asks to sign in, and the plugin opens no browser by itself.
    await screen.runCommand("/yc-signout", SIGNOUT_DESCRIPTION)
    await screen.waitFor("YC[SIGN IN]", 120_000)

    // A click on the indicator is the sign-in asked for, as `/yc-auth` does: the browser — the fake one here — signs in.
    await click(screen, "YC[SIGN IN]")
    await screen.waitFor("YC[29%/35%]", 120_000)
    // The sign-out, the sign-in and the command of the sign-out take longer than a test of one window.
  }, 360_000)
})
