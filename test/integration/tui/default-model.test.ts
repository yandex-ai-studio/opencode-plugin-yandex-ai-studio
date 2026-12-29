/**
 * The model of new sessions in the real `opencode` interface: the plugin
 * gives its model to the agents without a model of their own, so after the
 * sign-in the home screen names it for a new session, and the session asks
 * it — without `model` in the config, which the interface reads itself and
 * the plugin cannot see. Before the sign-in the provider offers no models,
 * and the home screen names a model of OpenCode itself.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, DEFAULT_MODEL_LABEL, TEST_TIMEOUT, fixture, startSession } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const OURS = new RegExp(`^gpt://${FOLDER}/`)

describe.skipIf(!CAN_RUN)("the model of new sessions in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("after the sign-in the home screen names a model of the plugin, and a new session asks it", async () => {
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]")
    // The model of new sessions stands in the prompt of the home screen.
    await screen.waitFor(`Build · ${DEFAULT_MODEL_LABEL}`)

    await startSession(screen)
    await screen.waitFor("pong", 120_000)
    const asked = fx.studio.requests
      .filter((request) => request.method === "POST" && request.path.endsWith("/chat/completions"))
      .map((request) => (request.body as { model?: string }).model)
    expect(asked.length).toBeGreaterThan(0)
    for (const model of asked) expect(model).toMatch(OURS)
  }, TEST_TIMEOUT)

  test("before the sign-in the home screen names a model of OpenCode itself", async () => {
    const screen = await fx.open({ FAKE_BROWSER: "never" })
    await screen.waitFor("YC[AUTH…", 120_000)
    await screen.waitFor(/Build · .* OpenCode/)
    expect(screen.lines().some((line) => line.includes("Build ·") && line.includes("Yandex AI Studio"))).toBe(false)
  }, TEST_TIMEOUT)
})
