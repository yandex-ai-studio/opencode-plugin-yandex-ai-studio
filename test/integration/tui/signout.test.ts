/**
 * The sign-out by `/yc-signout` in the real `opencode` interface with the
 * OAuth sign-in. The tests are files by scenario that run side by side; the
 * README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { MODEL, PROVIDER } from "../opencode-run/helpers.js"
import { CAN_RUN, DEBUG_DESCRIPTION, OUR_MODEL_LABEL, SIGNOUT_DESCRIPTION, TEST_TIMEOUT, fixture, gone, startSession } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the sign-out in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-signout revokes the tokens: the indicator asks to sign in, the window of /yc-debug shows nothing kept, and no browser opens by itself", async () => {
    // Without the option `folderId`: the folder comes from the subscription of the account, and goes with it at the sign-out.
    // The command is one of the server part, and OpenCode runs such a command inside a session: given on the home
    // screen, it opens a session on the model selected for new sessions. New sessions start on a model of the plugin
    // here, so the session that the command opens keeps the indicators of the plugin.
    fx.box.setConfig({ model: `${PROVIDER}/${MODEL}` })
    const screen = await fx.open({}, { folderId: undefined })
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
    expect(fx.oauth.requests.filter((request) => request.path === "/iam/v1/refreshTokens:revoke")).toHaveLength(1)
    expect(fx.oauth.requests.some((request) => request.path === "/iam/v1/tokens:revoke")).toBe(true)

    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const window = await screen.waitFor("Yandex AI Studio: debug")
    expect(window.some((text) => /Sign-in key\s+not created yet/.test(text))).toBe(true)
    expect(window.some((text) => /Refresh token\s+none/.test(text))).toBe(true)
    // What was found for the account went with it: no folder, and the subscription itself is not shown any more.
    expect(window.some((text) => /Folder\s+not found/.test(text))).toBe(true)
    expect(window.some((text) => /Subscription ID|Tariff ID|Subscription folder/.test(text))).toBe(false)
    // The plugin opens no browser by itself; `/yc-auth` would.
    await Bun.sleep(3_000)
    expect(fx.oauth.requests.filter((request) => request.path === "/oauth/authorize")).toHaveLength(1)
  }, 120_000)

  test("the sign-out while a session is on a model of the plugin: the quota gives way to the indicator, and the advice is the line above the prompt input", async () => {
    // New sessions start on a model of the plugin: it is the default model of OpenCode here.
    fx.box.setConfig({ model: `${PROVIDER}/${MODEL}` })
    const screen = await fx.open()
    await screen.waitFor("YC[29%/35%]", 40_000)
    await screen.waitFor(OUR_MODEL_LABEL)
    // A session on a model of the plugin, with an answer from it.
    await startSession(screen)
    await screen.waitFor("pong", 40_000)
    await screen.waitFor("YC[29%/35%]")

    // The user signs out while the session is open. The models of the plugin stay offered, so the session
    // keeps its model, and the session keeps the indicators: the quota gives way to the indicator that asks
    // to sign in, and the advice is a line of its own above the prompt input.
    await screen.runCommand("/yc-signout", SIGNOUT_DESCRIPTION)
    // The report of the command is a toast. It comes a moment after the advice (seen live: about 50 ms), so
    // it is waited for before it is waited to be gone: otherwise the wait may start before the toast is on
    // the screen, and end at once without the toast having been seen at all.
    const report = "Signed out of Yandex AI Studio"
    await screen.waitFor(report)
    await screen.waitFor("YC[SIGN IN] Yandex AI Studio is not signed in. Run /yc-auth to sign in.")
    // The report of the command goes away by itself, and the advice stays: the report lives about ten seconds.
    await gone(screen, report, 25_000)
    await screen.waitFor("YC[SIGN IN] Yandex AI Studio is not signed in. Run /yc-auth to sign in.")
    const lines = screen.lines()
    expect(lines.some((text) => /^\s*YC\[SIGN IN\] Yandex AI Studio is not signed in\. Run \/yc-auth to sign in\.$/.test(text))).toBe(true)
    expect(lines.some((text) => /YC\[\d+%\/\d+%\]/.test(text))).toBe(false)
    // Under the prompt input the indicator alone, once, in the row of the hints of the keys.
    expect(lines.filter((text) => text.includes("YC[SIGN IN]"))).toHaveLength(2)
    expect(lines.some((text) => /\bYC\[SIGN IN\]\s+.*ctrl\+p commands/.test(text))).toBe(true)

    // The line is indented like the messages of the session: OpenCode puts the
    // title of the answer and its text in one box with a left padding, and the
    // line starts in the same column as the title.
    const column = (text: string) => text.length - text.trimStart().length
    const advice = lines.find((text) => text.includes("YC[SIGN IN] Yandex AI Studio is not signed in"))
    const title = lines.find((text) => /^\s*Build · Alice AI LLM Flash\b/.test(text))
    if (advice === undefined || title === undefined) throw new Error(`no advice or no title:\n${lines.join("\n")}`)
    expect(column(advice)).toBe(column(title))
    // One empty row between the line and the input: the way OpenCode keeps its own "N queued"
    // apart from the input in the same place. (What OpenCode writes to the right of the screen
    // on these rows is not looked at.)
    const rows = screen.rows()
    const at = rows.findIndex((text) => text.includes("YC[SIGN IN] Yandex AI Studio is not signed in"))
    expect(rows[at + 1]?.slice(0, 60).trim()).toBe("")
    // The frame of the input starts on the next row that has anything on the left.
    const frame = rows.slice(at + 2).find((text) => text.slice(0, 60).trim() !== "")
    expect(frame?.includes("┃")).toBe(true)
  }, 120_000)
})
