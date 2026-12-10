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
const DEBUG_DESCRIPTION = "Настройки, токен, модели и квота"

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

  test("/yc-debug opens a window with the options, the folder, the token, the models and the quota; Esc closes it", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    const window = await screen.waitFor("Yandex AI Studio — отладка")
    expect(window.some((line) => line.includes("Загруженные настройки"))).toBe(true)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)
    expect(window.some((line) => /b1gfixtures000000000 \(из опций\)/.test(line))).toBe(true)
    expect(window.some((line) => /Состояние\s+действует/.test(line))).toBe(true)
    expect(window.some((line) => /Окна\s+5ч 29% · 7д 35%/.test(line))).toBe(true)
    // The whole window is on the screen: the last section and the footer with the keys.
    const lines = window
    const quota = lines.findIndex((line) => line.includes("5ч 29% · 7д 35%"))
    expect(quota).toBeGreaterThan(0)
    expect(lines.slice(quota + 1).some((line) => /копировать\s+c$/.test(line))).toBe(true)
    // The token is shown by its beginning only.
    expect(window.join("\n")).not.toContain(TOKEN)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio — отладка")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio — отладка"))).toBe(false)
  }, TIMEOUT)

  test("the command palette offers the same window under its name", async () => {
    const screen = await openTui()
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("отладка")
    await screen.waitFor("Yandex AI Studio: отладка")
    screen.write("\r")

    const window = await screen.waitFor("Yandex AI Studio — отладка")
    expect(window.some((line) => line.includes("Загруженные настройки"))).toBe(true)
  }, TIMEOUT)

  test("c hands the window as text to the terminal and says so", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Состояние")

    // The test interface has no display, so the clipboard of the system is out of
    // reach and only the terminal is left. The window must say which of the two it was.
    screen.write("c")
    const window = await screen.waitFor("✓ скопировано")
    expect(window.some((line) => line.includes("Сведения переданы терминалу"))).toBe(true)

    // The terminal gets the text of the window, without the token in full.
    const copied = screen.copied()
    expect(copied).toHaveLength(1)
    expect(copied[0]).toContain("Загруженные настройки")
    expect(copied[0]).toContain(`folderId: ${FOLDER}`)
    expect(copied[0]).toContain("Состояние: действует")
    expect(copied[0]).toContain("Окна: 5ч 29% · 7д 35%")
    expect(copied[0]).not.toContain(TOKEN)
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
