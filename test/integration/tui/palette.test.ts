/**
 * The commands of the plugin chosen in the command palette (Ctrl+P) in the
 * real `opencode` interface. The sign-in and the sign-out are commands of the
 * server part, which OpenCode runs inside a session; chosen in the palette,
 * the interface part asks the server part for the action itself, and no
 * session is opened. The tests are files by scenario that run side by side;
 * the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, TEST_TIMEOUT, fixture, gone } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the commands of the plugin in the command palette", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the palette offers the sign-in, and from the palette it opens no session", async () => {
    const screen = await fx.openTui()
    // The plugin signs in at its start, and its toast lives three seconds. The quota comes after that sign-in,
    // so once it is shown the toast can be waited to be gone: the same words come again after the command.
    await screen.waitFor("YC[29%/35%]", 40_000)
    await gone(screen, "IAM token refreshed")
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("yandex ai studio: sign in")
    await screen.waitFor("Yandex AI Studio: sign in")
    screen.write("\r")

    // The outcome is a toast — the report of the action or the event of the sign-in, whichever is on the
    // screen last — and the home screen stays: given in the prompt, the same command is a command of the
    // server, and OpenCode runs it inside a session.
    await screen.waitFor("IAM token refreshed")
    expect(screen.lines().some((line) => line.includes("ctrl+p commands"))).toBe(true)
  }, 60_000)

  test("the palette offers the sign-out with the OAuth sign-in alone, and from the palette it opens no session", async () => {
    // Without the option `folderId`: the folder comes from the subscription of the account, and goes with it at the sign-out.
    const screen = await fx.open({}, { folderId: undefined })
    await screen.waitFor("YC[29%/35%]", 40_000)
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("yandex ai studio: sign out")
    await screen.waitFor("Yandex AI Studio: sign out")
    screen.write("\r")

    await screen.waitFor("Signed out of Yandex AI Studio")
    await screen.waitFor("YC[SIGN IN]", 40_000)
    // The tokens are revoked as the command does it, and the home screen stays.
    expect(fx.oauth.requests.filter((request) => request.path === "/iam/v1/refreshTokens:revoke")).toHaveLength(1)
    expect(screen.lines().some((line) => line.includes("ctrl+p commands"))).toBe(true)
  }, 120_000)
})
