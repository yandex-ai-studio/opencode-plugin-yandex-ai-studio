/**
 * The window of the sign-in in the real `opencode` interface while the
 * fake `yc` waits for the "browser". The tests are files by scenario that
 * run side by side; the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, TEST_TIMEOUT, fixture } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the window of the sign-in in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("a browser sign-in that is not completed in time leaves the window with the reason; the advice to sign in follows when the window is closed", async () => {
    // The fake `yc` opens the "browser" and waits; the plugin gives up after 4 seconds.
    fx.box.setOptions({ baseURL: fx.studio.baseURL, folderId: FOLDER, interactiveTimeoutMs: 4_000 })
    const screen = fx.start({ FAKE_YC_INTERACTIVE: "1" })
    // The attempt failed while the window was open: the window stays with the reason, until the user closes it.
    const window = await screen.waitFor("The sign-in did not happen.", 40_000)
    expect(window.some((text) => text.includes("Close this window to go on. To sign in, run /yc-auth."))).toBe(true)
    expect(window.some((text) => /sign-in\s+esc$/.test(text))).toBe(true)

    // The browser is no longer waited for: the indicator under the prompt input asks to sign in.
    // (The window with the reason comes by the event of the stage, the state of the indicator by the event of the outcome that follows: on a slow runner it is a moment later.)
    await screen.waitFor("YC[SIGN IN]", 10_000)
    expect(screen.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)
    expect(screen.lines().some((text) => text.includes("YC[SIGN IN]"))).toBe(true)

    // The user closes the window. (The indicator under the prompt input asks to sign in already while the window
    // is open: what is waited for is the window going away.)
    screen.write("\x1b")
    for (let i = 0; i < 400 && screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in")); i++) await Bun.sleep(100)
    // The window is gone, and the indicator is on the screen once: under the prompt input.
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(screen.lines().some((text) => text.includes("The sign-in did not happen."))).toBe(false)
    expect(screen.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
  }, TEST_TIMEOUT)

  test("the window of the sign-in is open while the browser waits; enter does nothing, Esc closes it and cancels the sign-in", async () => {
    // The fake `yc` opens the "browser" and waits: without the cancel the plugin would wait a whole minute.
    fx.box.setOptions({ baseURL: fx.studio.baseURL, folderId: FOLDER, interactiveTimeoutMs: 60_000 })
    const ycLog = join(fx.box.dir, "yc.log")
    const screen = fx.start({ FAKE_YC_INTERACTIVE: "1", FAKE_YC_LOG: ycLog })
    const window = await screen.waitFor("Yandex AI Studio: sign-in", 40_000)
    expect(window.some((text) => /cancels the sign-in/.test(text))).toBe(true)

    // The window has no key of its own: enter is pressed by habit too easily to cancel a sign-in.
    screen.write("\r")
    await Bun.sleep(1_500)
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(true)

    screen.write("\x1b")
    await screen.waitFor("YC[SIGN IN]", 40_000)
    // The window is gone, the browser is no longer waited for, and the indicator is on the screen once.
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(screen.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
    expect(readFileSync(ycLog, "utf8").match(/"iam"/g)).toHaveLength(1)
  }, 120_000)
})
