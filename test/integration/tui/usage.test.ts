/**
 * The quota in the real `opencode` interface: the window of `/yc-usage` and
 * the limit in the status line. The tests are files by scenario that run side
 * by side; the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CAN_RUN, TEST_TIMEOUT, USAGE_DESCRIPTION, fixture, unloadLocation } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the quota in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-usage opens a window with the quota, and c copies it", async () => {
    const screen = await fx.openTui()
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    // The window is waited for by a line of its body: the title is drawn while the quota is still being fetched.
    // A window, not a toast: it has the title and the keys, and it stays.
    const window = await screen.waitFor(/5h window\s+29%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /7d window\s+35%/.test(line))).toBe(true)
    expect(window.some((line) => /copy\s+c$/.test(line))).toBe(true)

    screen.write("c")
    await screen.waitFor("✓ copied")
    expect(screen.copied()).toHaveLength(1)
    expect(screen.copied()[0]).toContain("5h window: 29%")
    expect(screen.copied()[0]).toContain("Plan: enterprise")

    await screen.waitFor("YC[29%/35%]")
  }, TEST_TIMEOUT)

  test("/yc-usage shows the quota the first time after OpenCode unloaded the server part of the directory", async () => {
    // OpenCode unloads the server part of a directory that saw no session
    // activity for an hour, and the window of the directory stays open. The
    // first request after that loads the server part again, but is answered
    // before it is there: so `/yc-usage` showed "RPC is unavailable" once.
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]")

    // The directory is unloaded once the command is typed and right before
    // Enter runs it: unloaded earlier, it can be loaded again by one of the
    // requests the starting interface still makes.
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION, () => unloadLocation(fx.box.dir))
    await screen.waitFor("Yandex AI Studio: usage")
    // The quota, not the refusal: the window waited for the server part.
    await screen.waitFor("5h window")
    expect(screen.rows().some((line) => /RPC is unavailable|Could not get the usage data/.test(line))).toBe(false)
    // The server part was really not there at the first call of the window:
    // the server refused that call, as its log says. The server writes its
    // log in its own time, so the refusal is waited for.
    const log = join(fx.box.dir, "data", "opencode", "log", "opencode.log")
    const refusals = () => (readFileSync(log, "utf8").match(/http\.url=\/api\/rpc\/yandex-ai-studio\/.*http\.status=400/g) ?? []).length
    const limit = Date.now() + 15_000
    while (Date.now() < limit && refusals() === 0) await Bun.sleep(100)
    if (refusals() === 0) throw new Error("the server did not refuse the first call of /yc-usage: the server part of the directory was already there")
  }, TEST_TIMEOUT)

  test("the status line shows a window that is almost exhausted", async () => {
    const screen = await fx.openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 85, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    const window = await screen.waitFor(/5h window\s+85%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    await screen.waitFor("YC[85%/35%]")
  }, TEST_TIMEOUT)

  test("an exhausted limit is reported as an error", async () => {
    const screen = await fx.openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    // The window is waited for by a line of its body, not by its title: the title is drawn while the quota is still
    // being fetched. The indicator shows the same numbers from the start, and a toast says the same words; only in
    // the window does the percent follow the name of the window.
    const window = await screen.waitFor(/5h window\s+100%/)
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    expect(window.some((line) => /Limit reached!\s*$/.test(line))).toBe(true)
    await screen.waitFor("YC[100%/35%]")
  }, TEST_TIMEOUT)

  test("an exhausted limit does not also come as a toast over the window", async () => {
    const screen = await fx.openTui({
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 60, reset_at: Date.now() / 1000 + 60 },
        secondary_window: { used_percent: 35, reset_after_seconds: 600, reset_at: Date.now() / 1000 + 600 },
      },
    })
    const aboutLimit = (line: string) => line.includes("Subscription limit reached")
    // The quota read at the start may report the limit with a toast; it goes away by itself.
    const gone = Date.now() + 60_000
    while (screen.lines().some(aboutLimit) && Date.now() < gone) await Bun.sleep(100)
    expect(screen.lines().some(aboutLimit)).toBe(false)

    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)
    const window = await screen.waitFor("Limit reached!")
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    // The window has the numbers of its own refresh, so the event of that refresh has come and gone.
    await Bun.sleep(1_000)
    expect(screen.lines().some(aboutLimit)).toBe(false)
  }, TEST_TIMEOUT)
})
