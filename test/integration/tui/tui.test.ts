/**
 * The plugin's interface in the real `opencode` TUI, started in a pseudoterminal.
 *
 * What is replaced is the same as in the `opencode run` tests: AI Studio is a
 * server on 127.0.0.1, `yc` is a script, OpenCode gets its own directories.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { FOLDER, sandbox, startFakeStudio, TOKEN } from "../opencode-run/helpers.js"
import { CAN_RUN, startTui, type Tui } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const USAGE = "/v1/api/codex/usage"
const USAGE_DESCRIPTION = "Show Yandex AI Studio subscription usage and rate limits"

describe.skipIf(!CAN_RUN)("the plugin in the TUI", () => {
  let studio: ReturnType<typeof startFakeStudio>
  let box: ReturnType<typeof sandbox>
  let tui: Tui | undefined

  // Starting the real interface takes a few seconds.
  const TIMEOUT = 30_000

  /** Starts the real interface with the plugin pointed at the fakes. */
  async function openTui(usage?: Record<string, unknown>) {
    if (usage !== undefined) {
      studio.close()
      studio = startFakeStudio({}, { [USAGE]: () => Response.json(usage) })
    }
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    tui = startTui(
      box.env({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(box.dir, "yc.log") }),
      box.dir,
    )
    // The home screen with its status line means the interface is up.
    await tui.waitFor("ctrl+p commands")
    return tui
  }

  beforeEach(() => {
    studio = startFakeStudio()
    box = sandbox()
  }, TIMEOUT)

  afterEach(async () => {
    await tui?.close()
    tui = undefined
    studio.close()
    box.cleanup()
  }, TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-usage shows the quota as a toast and in the status line", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    const toast = await screen.waitFor("Yandex AI Studio")
    expect(toast.some((line) => line.includes("Окно 5ч: 29%"))).toBe(true)
    expect(toast.some((line) => line.includes("Окно 7д: 35%"))).toBe(true)

    await screen.waitFor("YC[29%/35%]")
  }, TIMEOUT)

  test("the status line shows a window that is almost exhausted", async () => {
    const screen = await openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 85, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    const toast = await screen.waitFor("Yandex AI Studio")
    expect(toast.some((line) => line.includes("Окно 5ч: 85%"))).toBe(true)
    await screen.waitFor("YC[85%/35%]")
  }, TIMEOUT)

  test("an exhausted limit is reported as an error", async () => {
    const screen = await openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    const toast = await screen.waitFor("YC[100%/35%]")
    expect(toast.some((line) => line.includes("Лимит исчерпан!"))).toBe(true)
    expect(toast.some((line) => line.includes("Окно 5ч: 100%"))).toBe(true)
  }, TIMEOUT)
})
