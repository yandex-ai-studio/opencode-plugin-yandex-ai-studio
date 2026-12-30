/**
 * The option `defaultModel: false` in the real `opencode` interface: the
 * plugin gives no model to new sessions — neither to the agents nor as the
 * default of the server — so after the sign-in the home screen goes on naming
 * a model of OpenCode itself, and the window of `/yc-debug` says why there is
 * no default model.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, TEST_TIMEOUT, fixture, openDebug } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

/** What the window of `/yc-debug` says in the row `Default model` with the option off. */
const OFF = "the model of new sessions is switched off: the option defaultModel of the plugin is false"

/** The lines of the window as one line of words: a row longer than the window goes on at the next line of the terminal. */
const words = (lines: readonly string[]) => lines.join(" ").replace(/[│|]/g, " ").replace(/\s+/g, " ")

describe.skipIf(!CAN_RUN)("the option defaultModel: false in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("after the sign-in the home screen still names a model of OpenCode, and /yc-debug says the model of new sessions is switched off", async () => {
    const screen = await fx.openTui(undefined, { defaultModel: false })
    // The plugin is signed in and knows its quota: only the model of new sessions is not given.
    await screen.waitFor("YC[", 120_000)
    // The prompt of the home screen names a model of OpenCode itself, as before the sign-in, and never a model of the plugin.
    await screen.waitFor(/Build · .* OpenCode/)
    expect(screen.lines().some((line) => line.includes("Build ·") && line.includes("Yandex AI Studio"))).toBe(false)

    const window = await openDebug(screen)
    expect(words(window)).toContain(`Default model ${OFF}`)
  }, TEST_TIMEOUT)
})
