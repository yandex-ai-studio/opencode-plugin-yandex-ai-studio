/**
 * The option `providerID` in the real `opencode` interface: a plugin that
 * registered its provider under an id of its own is still recognised by its
 * indicators inside a session on a model of the plugin. The options of the
 * plugin do not reach the interface part (checked live on 2.5.1 and 2.6.7:
 * `context.options` was `{}` however the plugin was configured), so the
 * interface part learns the id from the answer of the method `status`. The
 * tests are files by scenario that run side by side; the README next to this
 * file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { MODEL } from "../opencode-run/helpers.js"
import { CAN_RUN, OUR_MODEL_LABEL, TEST_TIMEOUT, fixture, openDebug, startSession } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

/** The id the plugin registers its provider under in this file. */
const ID = "my-studio"

describe.skipIf(!CAN_RUN)("the option providerID in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("under an id of its own the plugin has its indicators inside a session on a model of the plugin", async () => {
    // New sessions start on a model of the plugin, which is the default model of OpenCode here.
    fx.box.setConfig({ model: `${ID}/${MODEL}` })
    const screen = await fx.openTui(undefined, { providerID: ID })
    await screen.waitFor("YC[29%/35%]")
    await screen.waitFor(OUR_MODEL_LABEL)

    // A session on a model of the plugin: the indicator is under the prompt input.
    await startSession(screen)
    await screen.waitFor("pong", 120_000)
    await screen.waitFor("YC[29%/35%]")

    // The window of `/yc-debug` says why.
    const window = await openDebug(screen)
    expect(window.some((line) => /Indicators\s+shown: a model of this provider is selected in the prompt/.test(line))).toBe(true)
  }, TEST_TIMEOUT)
})
