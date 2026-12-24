/**
 * The OAuth sign-in in the real `opencode` interface. The sign-in server and
 * the API of IAM are a fake on 127.0.0.1, and the browser is the stand-in
 * started through `BROWSER`. The tests are files by scenario that run side by
 * side; the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, DEBUG_DESCRIPTION, TEST_TIMEOUT, fixture } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the OAuth sign-in in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the sign-in through the browser ends by itself: the quota is in the status line, and /yc-debug names what is kept", async () => {
    const screen = await fx.open()
    await screen.waitFor("YC[29%/35%]", 40_000)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((text) => /Refresh token\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /Last refresh\s+(just now|\d+ \S+ ago)/.test(text))).toBe(true)
    expect(window.some((text) => /Sign-in key\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /State\s+valid/.test(text))).toBe(true)
  }, 90_000)

  test("the window of the sign-in speaks of the OAuth sign-in; Esc closes it and cancels the sign-in", async () => {
    // The browser stays open and nobody signs in: without the cancel the plugin would wait a whole minute.
    const screen = await fx.open({ FAKE_BROWSER: "never" }, { interactiveTimeoutMs: 60_000 })
    const window = await screen.waitFor("Yandex AI Studio: sign-in", 40_000)
    expect(window.some((text) => text.includes("A browser is open for you to sign in to Yandex AI"))).toBe(true)

    screen.write("\x1b")
    await screen.waitFor("YC[SIGN IN]", 40_000)
    // The window is gone, and the indicator is on the screen once.
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(screen.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
  }, 120_000)
})
