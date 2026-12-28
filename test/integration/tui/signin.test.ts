/**
 * The window of the sign-in in the real `opencode` interface: the sign-in
 * through the browser, which the stand-in of the sandbox either completes or
 * leaves open. The tests are files by scenario that run side by side; the
 * README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, TEST_TIMEOUT, fixture, openDebug } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the window of the sign-in in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the sign-in through the browser ends by itself: the quota is in the status line, and /yc-debug names what is kept", async () => {
    const screen = await fx.open()
    await screen.waitFor("YC[29%/35%]", 120_000)
    await openDebug(screen)
    const window = screen.lines()
    expect(window.some((text) => /Refresh token\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /Last refresh\s+(just now|\d+ \S+ ago)/.test(text))).toBe(true)
    expect(window.some((text) => /Sign-in key\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /State\s+valid/.test(text))).toBe(true)
    // The browser was asked for once.
    expect(fx.box.browserOpens()).toBe(1)
  }, 270_000)

  test("a browser sign-in that is not completed in time leaves the window with the reason; the advice to sign in follows when the window is closed", async () => {
    // The browser stays open and nobody signs in; the plugin gives up after 4 seconds.
    const screen = await fx.open({ FAKE_BROWSER: "never" }, { interactiveTimeoutMs: 4_000 })
    // The attempt failed while the window was open: the window stays with the reason, until the user closes it.
    const window = await screen.waitFor("The sign-in did not happen.", 120_000)
    expect(window.some((text) => text.includes("Close this window to go on. To sign in, run /yc-auth."))).toBe(true)
    expect(window.some((text) => /sign-in\s+esc$/.test(text))).toBe(true)

    // The browser is no longer waited for: the indicator under the prompt input asks to sign in.
    // (The window with the reason comes by the event of the stage, the state of the indicator by the event of the outcome that follows: on a slow runner it is a moment later.)
    await screen.waitFor("YC[SIGN IN]", 30_000)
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
    // The browser stays open and nobody signs in: without the cancel the plugin would wait a whole minute.
    const screen = await fx.open({ FAKE_BROWSER: "never" }, { interactiveTimeoutMs: 60_000 })
    const window = await screen.waitFor("Yandex AI Studio: sign-in", 120_000)
    expect(window.some((text) => text.includes("A browser is open for you to sign in to Yandex AI"))).toBe(true)
    expect(window.some((text) => /cancels the sign-in/.test(text))).toBe(true)

    // The window has no key of its own: enter is pressed by habit too easily to cancel a sign-in.
    screen.write("\r")
    await Bun.sleep(1_500)
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(true)

    screen.write("\x1b")
    await screen.waitFor("YC[SIGN IN]", 120_000)
    // The window is gone, the browser is no longer waited for, and the indicator is on the screen once.
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(screen.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
    // The browser was asked for once: the sign-in was not started again by itself.
    expect(fx.box.browserOpens()).toBe(1)
  }, 360_000)
})
