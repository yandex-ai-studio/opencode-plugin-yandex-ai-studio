/**
 * The window of the sign-in that a process of OpenCode that is gone left
 * open, in the real `opencode` interface: the next start does not open it.
 * The tests are files by scenario that run side by side; the README next to
 * this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { fixtureText, TOKEN } from "../opencode-run/helpers.js"
import { AUTH_DESCRIPTION, CAN_RUN, DEBUG_DESCRIPTION, TEST_TIMEOUT, fixture, openDebug } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the window of the sign-in left open by a process that is gone", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("OpenCode was closed while the window said that the account of the token was asked for again: the next start opens no window", async () => {
    // No `folderId`: the folder is the one of the subscriptions. The fake server gives the scripted answers starting
    // from the end of the list: the sign-in of this start gets the subscriptions and is saved, and every request
    // after it does not pass.
    const subscriptions = [
      ...Array.from({ length: 10 }, () => ({ status: 500 })),
      { status: 200, body: fixtureText("subscriptions.json") },
    ]
    const screen = await fx.openTui(undefined, { folderId: null }, {}, { "/v1/subscriptions": subscriptions })
    // Signed in: the quota is in the status line, and the sign-in is saved together with the folder of its account.
    await screen.waitFor("YC[29%/35%]", 40_000)

    // The user asks for a new token. The request for the account of that token does not pass, and the window says so.
    await screen.runCommand("/yc-auth", AUTH_DESCRIPTION)
    await screen.waitFor("The request is asked again.", 40_000)

    // OpenCode is closed with the window open: the record of the stage stays as it is.
    await screen.kill()

    // OpenCode is started again in the same place. The sign-in that was saved is valid still, so no sign-in starts
    // that could change the stage: without the check the window would be opened for the sign-in that is over.
    const again = await fx.start({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(fx.box.dir, "yc.log") })
    await again.waitFor("ctrl+p commands", 40_000)
    await again.waitFor("YC[29%/35%]", 40_000)
    await Bun.sleep(2_000)
    expect(again.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(again.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)
    const debug = await openDebug(again)
    expect(debug.some((text) => /Sign-in window\s+closed/.test(text))).toBe(true)
  }, 90_000)
})
