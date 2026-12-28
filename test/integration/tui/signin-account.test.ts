/**
 * The account of the token in the window of the sign-in of the real
 * `opencode` interface: the folder of the account is asked of the
 * subscriptions, and while they do not answer the window says so and stays
 * open. The tests are files by scenario that run side by side; the README
 * next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, DEBUG_DESCRIPTION, TEST_TIMEOUT, fixture, gone, openDebug } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the account of the token in the window of the sign-in", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("while the subscriptions do not answer, the window stays open and says so; closing it cancels the sign-in, and no token is kept", async () => {
    // No `folderId`: the folder is the one of the subscriptions, and they answer 500 to every request.
    const notAnswering = Array.from({ length: 10 }, () => ({ status: 500 }))
    const screen = await fx.openTui(undefined, { folderId: null }, {}, { "/v1/subscriptions": notAnswering })

    // The quiet sign-in gives the token; the request for its account is asked again, and the window says why.
    const window = await screen.waitFor("The request is asked again.", 120_000)
    // The lines of the window are wrapped: what it says is read as one text.
    const said = window.join(" ").replace(/\s+/g, " ")
    expect(said).toContain("The subscriptions did not answer")
    expect(said).toContain("The request is asked again.")
    expect(said).toContain("Closing this window cancels the sign-in.")
    expect(window.some((text) => /sign-in\s+esc$/.test(text))).toBe(true)
    // The sign-in is not over: the indicator under the prompt input says so, over the quota it would show otherwise.
    expect(screen.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(true)
    const asked = () => fx.studio.requests.filter((request) => request.path === "/v1/subscriptions").length
    expect(asked()).toBeGreaterThan(1)

    // The user closes the window: the sign-in is cancelled, and the window is gone.
    screen.write("\x1b")
    await gone(screen, "Yandex AI Studio: sign-in")
    await screen.waitFor("YC[SIGN IN]", 60_000)
    // Nothing is asked for any more: the plugin signs in by itself no longer, until `/yc-auth` or a new start.
    const askedAtTheEnd = asked()
    await Bun.sleep(3_000)
    expect(asked()).toBe(askedAtTheEnd)
    expect(screen.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)

    // The token that was not saved with the folder of its account is not kept: no token, no folder, no models.
    const debug = await openDebug(screen)
    expect(debug.some((text) => /State\s+signed out/.test(text))).toBe(true)
    expect(debug.some((text) => /^\s*Token\s{2,}\S/.test(text))).toBe(false)
    expect(debug.some((text) => /Folder\s+not found/.test(text))).toBe(true)
    expect(debug.some((text) => /Total\s+0:/.test(text))).toBe(true)
  }, TEST_TIMEOUT)
})
