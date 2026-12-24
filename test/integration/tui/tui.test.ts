/**
 * The plugin's interface in the real `opencode` TUI, started in a pseudoterminal.
 *
 * What is replaced is the same as in the `opencode run` tests: AI Studio is a
 * server on 127.0.0.1, `yc` is a script, OpenCode gets its own directories.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CLOUD, FAKE_BROWSER, FOLDER, sandbox, startFakeStudio, TOKEN, type ScriptedAnswer } from "../opencode-run/helpers.js"
import { startFakeOAuth } from "../../helpers/fake-oauth.js"
import { CAN_RUN, startTui, type Size, type Tui } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const USAGE = "/v1/api/codex/usage"
const USAGE_DESCRIPTION = "Show Yandex AI Studio subscription usage and rate limits"
const DEBUG_DESCRIPTION = "Options, token, models and quota"
const SIGNOUT_DESCRIPTION = "Sign out of Yandex AI Studio: revoke its tokens"
const DEBUG_TITLE = "Yandex AI Studio: debug"
/**
 * Options that make the window of `/yc-debug` as long as on a real setup: with
 * the lines of the fixtures its body is twenty-eight rows or more (the path of
 * the fake `yc` wraps on some of them). Every value is the default of the
 * plugin, so nothing but the length of the window changes.
 */
const MANY_OPTIONS = {
  providerID: "yandex-ai-studio",
  providerName: "Yandex AI Studio",
  modelsCacheMs: 10 * 60 * 1000,
  refreshIntervalMs: 30 * 60 * 1000,
  quietTimeoutMs: 10_000,
  tokenTtlMs: 12 * 60 * 60 * 1000,
  safetyMs: 60 * 60 * 1000,
  autologin: true,
}

/** What the footer says while the body of the window scrolls: the rows on view, and how many the body has. */
interface OnView {
  first: number
  last: number
  total: number
}

/**
 * Where the window of `/yc-debug` is on the screen: the rows of its title and
 * of its footer, the rows of its body, and the free rows of the screen above
 * it and below it. The dialog of OpenCode has a padded row of its own above
 * the title, and the window one under the footer: they are not free rows.
 */
function frame(screen: Tui) {
  const rows = screen.rows()
  const title = rows.findIndex((row) => row.includes(DEBUG_TITLE))
  const footer = rows.findIndex((row) => /copy\s+c$/.test(row))
  if (title < 0 || footer < 0) throw new Error(`the window is not on the screen:\n${rows.join("\n")}`)
  // The title, a gap, the body, a gap, the footer.
  return { title, footer, rows, body: rows.slice(title + 2, footer - 1), above: title - 1, below: rows.length - footer - 2 }
}

/** Reads from the footer which rows of the body are on view; throws when the footer says nothing of the kind. */
function onView(screen: Tui): OnView | undefined {
  const match = /rows (\d+)–(\d+) of (\d+)/.exec(screen.rows().find((row) => row.includes("scroll ↑/↓")) ?? "")
  return match === null ? undefined : { first: Number(match[1]), last: Number(match[2]), total: Number(match[3]) }
}

/** Waits until the footer names these rows of the body as on view, then tells how many rows the body has. */
async function showsRows(screen: Tui, first: number, last: number): Promise<number> {
  const limit = Date.now() + 5_000
  while (Date.now() < limit) {
    const view = onView(screen)
    if (view?.first === first && view.last === last) return view.total
    await Bun.sleep(100)
  }
  throw new Error(`the footer does not say that rows ${first}–${last} are on view:\n${screen.rows().join("\n")}`)
}

describe.skipIf(!CAN_RUN)("the plugin in the TUI", () => {
  let studio: ReturnType<typeof startFakeStudio>
  let box: ReturnType<typeof sandbox>
  let tui: Tui | undefined

  // Starting the real interface takes a few seconds.
  const TIMEOUT = 30_000

  /** Starts the real interface, of the given size, with the plugin pointed at the fakes. */
  async function openTui(
    usage?: Record<string, unknown>,
    pluginOptions: Record<string, unknown> = {},
    size: Size = {},
    /** The answers the fake Resource Manager gives before its fixtures (see `startFakeStudio`). */
    script: Record<string, ScriptedAnswer[]> = {},
    /** Keys of the configuration of OpenCode itself, on top of the one the sandbox writes (see `sandbox`). */
    config: Record<string, unknown> = {},
  ) {
    if (usage !== undefined || Object.keys(script).length > 0) {
      studio.close()
      studio = startFakeStudio(script, usage === undefined ? {} : { [USAGE]: () => Response.json(usage) })
    }
    // Yandex Cloud is the fake server as well: an opening of `/yc-debug` asks it for the names of the folder and of its cloud.
    box.setOptions({ baseURL: studio.baseURL, yandexCloudEndpoint: studio.cloudEndpoint, folderId: FOLDER, ...pluginOptions })
    const env = box.env({ FAKE_YC_TOKEN: TOKEN, FAKE_YC_LOG: join(box.dir, "yc.log") })
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}"), ...config })
    tui = startTui(env, box.dir, size)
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

  test("the indicator is in the status line from the start, without /yc-usage", async () => {
    // The server part has usually sent the usage before the interface part
    // listens for it, and the event is not repeated.
    const screen = await openTui()
    await screen.waitFor("YC[29%/35%]")
  }, TIMEOUT)

  test("/yc-usage opens a window with the quota, and c copies it", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)

    // A window, not a toast: it has the title and the keys, and it stays.
    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /5h window\s+29%/.test(line))).toBe(true)
    expect(window.some((line) => /7d window\s+35%/.test(line))).toBe(true)
    expect(window.some((line) => /copy\s+c$/.test(line))).toBe(true)

    screen.write("c")
    await screen.waitFor("✓ copied")
    expect(screen.copied()).toHaveLength(1)
    expect(screen.copied()[0]).toContain("5h window: 29%")
    expect(screen.copied()[0]).toContain("Plan: enterprise")

    await screen.waitFor("YC[29%/35%]")
  }, TIMEOUT)

  test("/yc-usage shows the quota the first time after OpenCode unloaded the server part of the directory", async () => {
    // OpenCode unloads the server part of a directory that saw no session
    // activity for an hour, and the window of the directory stays open. The
    // first request after that loads the server part again, but is answered
    // before it is there: so `/yc-usage` showed "RPC is unavailable" once.
    // Here a directory is unloaded after a second without activity, and
    // OpenCode looks for such directories once a minute: the wait is up to
    // about a minute.
    const screen = await openTui(undefined, {}, {}, {}, { experimental: { location_idle_timeout: "1 second" } })
    await screen.waitFor("YC[29%/35%]")
    const log = join(box.dir, "data", "opencode", "log", "opencode.log")
    const serverSays = async (text: string) => (await Bun.file(log).text().catch(() => "")).includes(text)
    const limit = Date.now() + 90_000
    while (Date.now() < limit && !(await serverSays("location services evicted"))) await Bun.sleep(500)
    expect(await serverSays("location services evicted")).toBe(true)

    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)
    await screen.waitFor("Yandex AI Studio: usage")
    // The quota, not the refusal: the window waited for the server part.
    await screen.waitFor("5h window")
    expect(screen.rows().some((line) => /RPC is unavailable|Could not get the usage data/.test(line))).toBe(false)
  }, 150_000)

  test("/yc-debug opens a window with the options, the subscription with its quota, the token and the models; Esc closes it", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((line) => line.includes("Options"))).toBe(true)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)
    expect(window.some((line) => /Subscription Info/.test(line))).toBe(true)
    expect(window.some((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /Folder source\s+from the options/.test(line))).toBe(true)
    expect(window.some((line) => /Plan\s+enterprise/.test(line))).toBe(true)
    expect(window.some((line) => /State\s+valid/.test(line))).toBe(true)
    // The log of the plugin: its file, to look into when something is off.
    expect(window.some((line) => /File\s+.*opencode-plugin-yandex-ai-studio\.log/.test(line))).toBe(true)
    expect(window.some((line) => /Level\s+INFO/.test(line))).toBe(true)
    expect(window.some((line) => /Windows\s+5h 29% · 7d 35%/.test(line))).toBe(true)
    // The whole window is on the screen: the sections after the quota and the footer with the keys.
    const lines = window
    const quota = lines.findIndex((line) => line.includes("5h 29% · 7d 35%"))
    expect(quota).toBeGreaterThan(0)
    expect(lines.slice(quota + 1).some((line) => /copy\s+c$/.test(line))).toBe(true)
    // The token is shown by its beginning only.
    expect(window.join("\n")).not.toContain(TOKEN)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: debug"))).toBe(false)
  }, TIMEOUT)

  test("/yc-debug names the folder and its cloud: they are asked of Yandex Cloud with the token, and kept", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    await screen.waitFor("Folder name")
    const window = screen.rows()
    // The id of each of the folder and of its cloud comes first, with its name right under it.
    const folder = window.findIndex((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))
    expect(folder).toBeGreaterThanOrEqual(0)
    const cloud = new RegExp(`Cloud\\s+${CLOUD.replaceAll(".", "\\.")}\\s*$`)
    expect(window.slice(folder, folder + 5)).toEqual([
      expect.stringMatching(/Folder\s+b1gfixtures000000000\s*$/),
      expect.stringMatching(/Folder name\s+fixtures-folder\s*$/),
      expect.stringMatching(/Folder source\s+from the options/),
      expect.stringMatching(cloud),
      expect.stringMatching(/Cloud name\s+fixtures-cloud\s*$/),
    ])
    // The names are in the copy as well, under their ids.
    screen.write("c")
    await screen.waitFor("✓ copied")
    expect(screen.copied().at(-1)).toContain("Folder name: fixtures-folder")
    expect(screen.copied().at(-1)).toContain("Cloud name: fixtures-cloud")
    expect(screen.copied().at(-1)).toContain(`Cloud: ${CLOUD}`)

    // The plugin read the document of the endpoints (public: no token), then asked Resource Manager with the token of the account.
    const asked = studio.requests.filter((request) => request.path === "/endpoints" || request.path.startsWith("/resource-manager/"))
    expect(asked.map((request) => request.path)).toEqual(["/endpoints", `/resource-manager/v1/folders/${FOLDER}`, `/resource-manager/v1/clouds/${CLOUD}`])
    expect(asked[0].headers.authorization).toBeUndefined()
    expect(asked.slice(1).map((request) => request.headers.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`])

    // Opened once more, the window comes from the answers that were kept: Yandex Cloud is not asked again.
    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) await Bun.sleep(100)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Folder name")
    expect(screen.rows().some((line) => /Cloud name\s+fixtures-cloud/.test(line))).toBe(true)
    expect(studio.requests.filter((request) => request.path.startsWith("/resource-manager/"))).toHaveLength(2)
  }, TIMEOUT)

  test("when Resource Manager refuses, the window opens all the same, with the ids and without the names", async () => {
    // The account has no role on the folder: the real API answers 403.
    const screen = await openTui(undefined, {}, {}, { [`/resource-manager/v1/folders/${FOLDER}`]: [{ status: 403 }] })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    await screen.waitFor("Yandex AI Studio: debug")
    await screen.waitFor("Folder source")
    await Bun.sleep(300)
    expect(screen.rows().some((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))).toBe(true)
    expect(screen.rows().some((line) => /Folder name|Cloud name/.test(line))).toBe(false)
    // The rest of the window is there.
    expect(screen.rows().some((line) => /State\s+valid/.test(line))).toBe(true)
  }, TIMEOUT)

  test("with the folder from the subscription, the folder and the cloud are two rows each, and are not repeated among the fields of the subscription", async () => {
    // No `folderId`: the folder is the one of the first subscription of the account.
    const screen = await openTui(undefined, { folderId: null })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Cloud name")
    await Bun.sleep(300)

    // Every row is a label and a value, separated by the width of the column of the labels.
    const labelled = screen
      .rows()
      .map((line) => /^\s*(.+?)\s\s+(.*?)\s*$/.exec(line))
      .filter((match) => match !== null)
      .map((match) => `${match[1]}: ${match[2]}`)
    const ofTheSection = labelled.filter((line) => /^(Folder|Folder name|Folder source|Cloud|Cloud name|Subscription ID|Subscription folder|Cloud ID|Organization ID): /.test(line))
    // The ids and the names of the folder and of its cloud are four rows; the answer of the
    // subscriptions names the same folder and the same cloud, and that is not said twice.
    expect(ofTheSection).toEqual([
      `Folder: ${FOLDER}`,
      "Folder name: fixtures-folder",
      "Folder source: from the subscription",
      `Cloud: ${CLOUD}`,
      "Cloud name: fixtures-cloud",
      "Subscription ID: assfixturesubscription",
      "Organization ID: yc.organization-manager.fixtures",
    ])
  }, TIMEOUT)

  test("/yc-debug is in the middle of the screen and whole on it, with a body as long as on a real setup", async () => {
    // A terminal forty-three rows high: with a body of this length the window
    // used to run down to the last row of the screen, with the footer on it.
    const screen = await openTui(undefined, MANY_OPTIONS, { rows: 43, cols: 184 })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    // The last line of the window is on view: the whole body is.
    await screen.waitFor("Level")
    await Bun.sleep(500)

    const place = frame(screen)
    // The window does not touch the edges of the screen, the footer with its keys included, ...
    expect(place.above).toBeGreaterThanOrEqual(1)
    expect(place.below).toBeGreaterThanOrEqual(1)
    // ... and is in the middle of it: as much room above as below, give or take a row.
    expect(Math.abs(place.above - place.below)).toBeLessThanOrEqual(1)
    expect(place.body[0]).toMatch(/Options/)
    expect(place.body.at(-1)).toMatch(/Level\s+INFO/)
    // The whole body is on view, so there is nothing to scroll.
    expect(place.rows[place.footer]).not.toContain("scroll")
  }, TIMEOUT)

  test("a body longer than the window scrolls, and the footer says which rows are on view", async () => {
    const screen = await openTui(undefined, MANY_OPTIONS, { rows: 24 })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("scroll ↑/↓")

    // The window is whole on the small screen, with the first rows of the body on view.
    const place = frame(screen)
    expect(place.above).toBeGreaterThanOrEqual(1)
    expect(place.below).toBeGreaterThanOrEqual(1)
    expect(place.body[0]).toMatch(/Options/)
    expect(screen.lines().some((line) => /Level\s+INFO/.test(line))).toBe(false)
    const total = await showsRows(screen, 1, 16)
    expect(total).toBeGreaterThan(16)
    // The footer with its keys is on view, to the right of the hint.
    expect(place.rows[place.footer]).toMatch(/home\/end\s+copy\s+c$/)

    // The keys scroll the body inside the window: the title and the footer stay where they are.
    screen.write("\x1b[B")
    await showsRows(screen, 2, 17)
    screen.write("\x1b[H")
    await showsRows(screen, 1, 16)
    // At the start the body does not scroll any further up.
    screen.write("\x1b[A")
    await Bun.sleep(300)
    expect(onView(screen)).toEqual({ first: 1, last: 16, total })
    // At the end the last row of the body is the last one on view.
    screen.write("\x1b[F")
    await showsRows(screen, total - 15, total)
    expect(screen.lines().some((line) => /Level\s+INFO/.test(line))).toBe(true)
    expect(screen.lines().some((line) => /Options/.test(line))).toBe(false)
    screen.write("\x1b[A")
    await showsRows(screen, total - 16, total - 1)
    // Page after page the end of the body is reached, whatever its length:
    // a page is one row shorter than what is on view.
    screen.write("\x1b[H")
    await showsRows(screen, 1, 16)
    for (let pages = 0; pages < 10 && onView(screen)?.last !== total; pages++) {
      screen.write("\x1b[6~")
      await Bun.sleep(300)
    }
    await showsRows(screen, total - 15, total)

    expect(frame(screen).title).toBe(place.title)
    expect(frame(screen).footer).toBe(place.footer)
  }, TIMEOUT)

  test("PgUp and PgDn turn the pages of the body, one row of each page shared with the next one", async () => {
    // Twenty rows: the body shows twelve of them, so a page is eleven rows.
    const screen = await openTui(undefined, MANY_OPTIONS, { rows: 20 })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const total = await showsRows(screen, 1, 12)
    expect(total).toBeGreaterThan(23)

    // The last row of a page is the first row of the next one: nothing is skipped.
    screen.write("\x1b[6~")
    await showsRows(screen, 12, 23)
    // The last page ends with the last row of the body.
    screen.write("\x1b[6~")
    await showsRows(screen, total - 11, total)
    // A page back from the end is a whole page above it.
    screen.write("\x1b[5~")
    await showsRows(screen, total - 22, total - 11)
    screen.write("\x1b[5~")
    await showsRows(screen, 1, 12)
  }, TIMEOUT)

  test("the window follows the terminal when its size changes", async () => {
    const screen = await openTui(undefined, MANY_OPTIONS, { rows: 43, cols: 184 })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Level")
    await Bun.sleep(500)
    expect(onView(screen)).toBeUndefined()

    // The terminal becomes small: the body keeps to the screen, and scrolls now.
    screen.resize({ rows: 24 })
    await screen.waitFor("scroll ↑/↓")
    await Bun.sleep(500)
    const small = frame(screen)
    expect(small.above).toBeGreaterThanOrEqual(1)
    expect(small.below).toBeGreaterThanOrEqual(1)
    await showsRows(screen, 1, 16)
    expect(screen.lines().some((line) => /Level\s+INFO/.test(line))).toBe(false)

    // And large again: the whole body is on view once more.
    screen.resize({ rows: 43 })
    await screen.waitFor("Level")
    await Bun.sleep(500)
    expect(onView(screen)).toBeUndefined()
    const large = frame(screen)
    expect(large.body.at(-1)).toMatch(/Level\s+INFO/)
    expect(Math.abs(large.above - large.below)).toBeLessThanOrEqual(1)
  }, TIMEOUT)

  test("a key of the config that is not an option of this version is named as ignored, not listed as an option", async () => {
    const screen = await openTui(undefined, { modelsEndpoint: null })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((line) => /Ignored\s+options this version does not read: modelsEndpoint\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /modelsEndpoint\s+null\s*$/.test(line))).toBe(false)
    expect(window.some((line) => /folderId\s+b1gfixtures000000000/.test(line))).toBe(true)

    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) {
      await Bun.sleep(100)
    }
    expect(screen.lines().some((line) => line.includes("Yandex AI Studio: debug"))).toBe(false)
  }, TIMEOUT)

  test("the command palette offers the same window under its name", async () => {
    const screen = await openTui()
    screen.write("\x10")
    await screen.waitFor("Search commands")
    screen.write("yandex ai studio: debug")
    await screen.waitFor("Yandex AI Studio: debug")
    screen.write("\r")

    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((line) => line.includes("Options"))).toBe(true)
  }, TIMEOUT)

  test("c hands the window as text to the terminal and says so", async () => {
    const screen = await openTui()
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("State")

    // The test interface has no display, so the clipboard of the system is out of
    // reach and only the terminal is left. The window must say which of the two it was.
    screen.write("c")
    const window = await screen.waitFor("✓ copied")
    expect(window.some((line) => line.includes("Debug info handed to the terminal"))).toBe(true)

    // The terminal gets the text of the window, without the token in full.
    const copied = screen.copied()
    expect(copied).toHaveLength(1)
    expect(copied[0]).toContain("Options")
    expect(copied[0]).toContain(`folderId: ${FOLDER}`)
    expect(copied[0]).toContain("State: valid")
    expect(copied[0]).toContain("Windows: 5h 29% · 7d 35%")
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

    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /5h window\s+85%/.test(line))).toBe(true)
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

    // The window is waited for by its title: the indicator shows the same numbers from the start,
    // and a toast says the same words. In the window a value follows the name without a colon.
    const window = await screen.waitFor("Yandex AI Studio: usage")
    expect(window.some((line) => /5h window\s+100%/.test(line))).toBe(true)
    expect(window.some((line) => /Limit reached!\s*$/.test(line))).toBe(true)
    await screen.waitFor("YC[100%/35%]")
  }, TIMEOUT)

  test("an exhausted limit does not also come as a toast over the window", async () => {
    const screen = await openTui({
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
    const gone = Date.now() + 20_000
    while (screen.lines().some(aboutLimit) && Date.now() < gone) await Bun.sleep(100)
    expect(screen.lines().some(aboutLimit)).toBe(false)

    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)
    const window = await screen.waitFor("Limit reached!")
    expect(window.some((line) => line.includes("Yandex AI Studio: usage"))).toBe(true)
    // The window has the numbers of its own refresh, so the event of that refresh has come and gone.
    await Bun.sleep(1_000)
    expect(screen.lines().some(aboutLimit)).toBe(false)
  }, TIMEOUT)

  test("without a sign-in the status line shows the indicator with the advice", async () => {
    // The fake `yc` answers with no token: the attempt fails before any browser is asked for.
    const ycLog = join(box.dir, "yc-failed.log")
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    tui = startTui(box.env({ FAKE_YC_TOKEN: "", FAKE_YC_LOG: ycLog }), box.dir)
    await tui.waitFor("YC[ERROR]")

    // The home screen: the indicator under the prompt input, and nowhere else: the footer of the home
    // screen is not used any more, so the indicator is on the screen once. The quota is not shown
    // without a sign-in. (The version of OpenCode stands at the right end of the row.)
    expect(tui.lines().filter((text) => text.includes("YC[ERROR]"))).toHaveLength(1)
    expect(tui.lines().some((text) => /\bYC\[ERROR\] Run \/yc-auth\b/.test(text))).toBe(false)
    expect(tui.lines().some((text) => /YC\[\d+%\/\d+%\]/.test(text))).toBe(false)
    // The sentence is a line of the plugin's own at the bottom of the screen; it does not share the row
    // of the indicator, which keeps its width there.
    const sentence = tui.lines().find((text) => text.trimStart().startsWith("Yandex AI Studio could not get a token."))
    expect(sentence?.trimEnd().endsWith("Run /yc-auth to try again.")).toBe(true)
    // The sentence is centred on the axis of the prompt input: the middle of the line of the sentence
    // is the middle of the bottom border of the input (the row of `▀` right above the row of the indicator).
    const border = tui.lines().find((text) => text.includes("╹▀▀"))
    if (sentence === undefined || border === undefined) throw new Error("no sentence or no border of the input")
    const middle = (text: string) => (text.length - text.trimStart().length + text.trimEnd().length) / 2
    expect(Math.abs(middle(sentence) - middle(border))).toBeLessThanOrEqual(1)
    expect(tui.lines().find((text) => text.includes("YC[ERROR]"))?.includes("shift+tab agents")).toBe(true)
    // The plugin made one attempt; the status line stays until the state changes.
    await Bun.sleep(1_500)
    expect(readFileSync(ycLog, "utf8").match(/"iam"/g)).toHaveLength(1)
    expect(tui.lines().some((text) => text.includes("YC[ERROR]"))).toBe(true)

    // Inside a session: a line of its own above the prompt input, and under the input the indicator
    // alone, next to the hints of the keys (that row has no room for more).
    tui.write("hello")
    await Bun.sleep(300)
    tui.write("\r")
    await Bun.sleep(300)
    tui.write("\r")
    await tui.waitFor("YC[ERROR] Yandex AI Studio could not get a token. Run /yc-auth to try again.")
    expect(tui.lines().some((text) => /^\s*YC\[ERROR\] Yandex AI Studio could not get a token\. Run \/yc-auth to try again\./.test(text))).toBe(true)
    expect(tui.lines().some((text) => /\bYC\[ERROR\]\s+shift\+tab agents\s+ctrl\+p commands\b/.test(text))).toBe(true)
    await Bun.sleep(1_500)

    // The line is indented like the messages of the session: OpenCode puts the
    // title of the answer and its text in one box with a left padding, and the
    // line starts in the same column as the title. (The answer itself does not
    // come in this scenario: without a sign-in the provider has no model, and
    // the request goes to the model of OpenCode, which the network of the test
    // does not reach.)
    const column = (text: string) => text.length - text.trimStart().length
    const advice = tui.lines().find((text) => text.includes("YC[ERROR] Yandex AI Studio could not get a token"))
    // One empty row between the line and the input: the way OpenCode keeps its own "N queued"
    // apart from the input in the same place. The frame of the input starts on the next row. (On the
    // right of the screen OpenCode may tell about its other models in that row; it is not looked at.)
    const below = tui.lines()[tui.lines().indexOf(advice!) + 1] ?? ""
    expect(below.slice(0, 60).trim()).toBe("")
    expect(tui.lines()[tui.lines().indexOf(advice!) + 2]?.includes("┃")).toBe(true)
    const title = tui.lines().find((text) => text.trim() === "Build · Big Pickle")
    expect(advice).toBeDefined()
    expect(title).toBeDefined()
    expect(column(advice!)).toBe(column(title!))
  }, TIMEOUT)

  test("a browser sign-in that is not completed in time leaves the window with the reason; the advice to sign in follows when the window is closed", async () => {
    // The fake `yc` opens the "browser" and waits; the plugin gives up after 4 seconds.
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, interactiveTimeoutMs: 4_000 })
    tui = startTui(box.env({ FAKE_YC_INTERACTIVE: "1" }), box.dir)
    // The attempt failed while the window was open: the window stays with the reason, until the user closes it.
    const window = await tui.waitFor("The sign-in did not happen.", 40_000)
    expect(window.some((text) => text.includes("Close this window to go on. To sign in, run /yc-auth."))).toBe(true)
    expect(window.some((text) => /sign-in\s+esc$/.test(text))).toBe(true)

    // The browser is no longer waited for: the indicator under the prompt input asks to sign in.
    // (The window with the reason comes by the event of the stage, the state of the indicator by the event of the outcome that follows: on a slow runner it is a moment later.)
    await tui.waitFor("YC[SIGN IN]", 10_000)
    expect(tui.lines().some((text) => text.includes("YC[AUTH…]"))).toBe(false)
    expect(tui.lines().some((text) => text.includes("YC[SIGN IN]"))).toBe(true)

    // The user closes the window. (The indicator under the prompt input asks to sign in already while the window
    // is open: what is waited for is the window going away.)
    tui.write("\x1b")
    for (let i = 0; i < 400 && tui.lines().some((text) => text.includes("Yandex AI Studio: sign-in")); i++) await Bun.sleep(100)
    // The window is gone, and the indicator is on the screen once: under the prompt input.
    expect(tui.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(tui.lines().some((text) => text.includes("The sign-in did not happen."))).toBe(false)
    expect(tui.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
  }, TIMEOUT)

  test("the window of the sign-in is open while the browser waits; enter does nothing, Esc closes it and cancels the sign-in", async () => {
      // The fake `yc` opens the "browser" and waits: without the cancel the plugin would wait a whole minute.
      box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER, interactiveTimeoutMs: 60_000 })
      const ycLog = join(box.dir, "yc.log")
      tui = startTui(box.env({ FAKE_YC_INTERACTIVE: "1", FAKE_YC_LOG: ycLog }), box.dir)
      const window = await tui.waitFor("Yandex AI Studio: sign-in", 40_000)
      expect(window.some((text) => /cancels the sign-in/.test(text))).toBe(true)

      // The window has no key of its own: enter is pressed by habit too easily to cancel a sign-in.
      tui.write("\r")
      await Bun.sleep(1_500)
      expect(tui.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(true)

      tui.write("\x1b")
      await tui.waitFor("YC[SIGN IN]", 40_000)
      // The window is gone, the browser is no longer waited for, and the indicator is on the screen once.
      expect(tui.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
      expect(tui.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
      expect(readFileSync(ycLog, "utf8").match(/"iam"/g)).toHaveLength(1)
    }, 120_000)
})

/**
 * The OAuth sign-in in the real interface. The sign-in server and the API of IAM
 * are a fake on 127.0.0.1, and the browser is the stand-in started through `BROWSER`.
 */
describe.skipIf(!CAN_RUN)("the OAuth sign-in in the TUI", () => {
  let studio: ReturnType<typeof startFakeStudio>
  let oauth: ReturnType<typeof startFakeOAuth>
  let box: ReturnType<typeof sandbox>
  let tui: Tui | undefined

  const TIMEOUT = 30_000

  /** Starts the interface with the OAuth sign-in; `browser` says what the stand-in browser does. */
  async function open(browser: Record<string, string> = {}, options: Record<string, unknown> = {}) {
    box.setOptions({
      baseURL: studio.baseURL,
      // The names of the folder and of its cloud are asked of the fake Yandex Cloud, with the token of this sign-in.
      yandexCloudEndpoint: studio.cloudEndpoint,
      folderId: FOLDER,
      authMethod: "oauth",
      oauthBaseURL: oauth.issuer,
      iamBaseURL: oauth.iamBaseURL,
      // The system chooses a port: the real one (1455) may be taken on the machine that runs the tests.
      oauthCallbackPort: 0,
      ...options,
    })
    tui = startTui(box.env({ BROWSER: FAKE_BROWSER, ...browser }), box.dir)
    await tui.waitFor("ctrl+p commands")
    return tui
  }

  beforeEach(() => {
    studio = startFakeStudio()
    oauth = startFakeOAuth({ redirectUris: ["http://localhost:*/auth/callback"] })
    box = sandbox()
  }, TIMEOUT)

  afterEach(async () => {
    await tui?.close()
    tui = undefined
    oauth.close()
    studio.close()
    box.cleanup()
  }, TIMEOUT)

  test("the sign-in through the browser ends by itself: the quota is in the status line, and /yc-debug names what is kept", async () => {
    const screen = await open()
    await screen.waitFor("YC[29%/35%]", 40_000)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((text) => /Refresh token\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /Last refresh\s+(just now|\d+ \S+ ago)/.test(text))).toBe(true)
    expect(window.some((text) => /Sign-in key\s+present/.test(text))).toBe(true)
    expect(window.some((text) => /State\s+valid/.test(text))).toBe(true)
  }, 90_000)

  test("the window of the sign-in speaks of the OAuth sign-in; Esc closes it and cancels the sign-in", async () => {
    // The browser stays open and nobody signs in: without the cancel the plugin would wait a whole minute.
    const screen = await open({ FAKE_BROWSER: "never" }, { interactiveTimeoutMs: 60_000 })
    const window = await screen.waitFor("Yandex AI Studio: sign-in", 40_000)
    expect(window.some((text) => text.includes("A browser is open for you to sign in to Yandex AI"))).toBe(true)

    screen.write("\x1b")
    await screen.waitFor("YC[SIGN IN]", 40_000)
    // The window is gone, and the indicator is on the screen once.
    expect(screen.lines().some((text) => text.includes("Yandex AI Studio: sign-in"))).toBe(false)
    expect(screen.lines().filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(1)
  }, 120_000)

  test("/yc-signout revokes the tokens: the indicator asks to sign in, the window of /yc-debug shows nothing kept, and no browser opens by itself", async () => {
    // Without the option `folderId`: the folder comes from the subscription of the account, and goes with it at the sign-out.
    const screen = await open({}, { folderId: undefined })
    await screen.waitFor("YC[29%/35%]", 40_000)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const signedIn = await screen.waitFor("Yandex AI Studio: debug")
    expect(signedIn.some((text) => /Folder source\s+from the subscription/.test(text))).toBe(true)
    screen.write("\x1b")
    const closingBy = Date.now() + 20_000
    while (screen.lines().some((text) => text.includes("Yandex AI Studio: debug")) && Date.now() < closingBy) await Bun.sleep(100)

    await screen.runCommand("/yc-signout", SIGNOUT_DESCRIPTION)
    await screen.waitFor("Signed out of Yandex AI Studio")
    await screen.waitFor("YC[SIGN IN]", 40_000)
    // The server was asked to revoke both tokens.
    expect(oauth.requests.filter((request) => request.path === "/iam/v1/refreshTokens:revoke")).toHaveLength(1)
    expect(oauth.requests.some((request) => request.path === "/iam/v1/tokens:revoke")).toBe(true)

    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((text) => /Sign-in key\s+not created yet/.test(text))).toBe(true)
    expect(window.some((text) => /Refresh token\s+none/.test(text))).toBe(true)
    // What was found for the account went with it: no folder, and the subscription itself is not shown any more.
    expect(window.some((text) => /Folder\s+not found/.test(text))).toBe(true)
    expect(window.some((text) => /Subscription ID|Tariff ID|Subscription folder/.test(text))).toBe(false)
    // The plugin opens no browser by itself; `/yc-auth` would.
    await Bun.sleep(3_000)
    expect(oauth.requests.filter((request) => request.path === "/oauth/authorize")).toHaveLength(1)
  }, 120_000)
})
