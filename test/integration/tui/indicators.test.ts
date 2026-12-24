/**
 * The indicators of the plugin in the status line of the real `opencode`
 * interface: from the start, without a sign-in, and following the model of
 * the session. The tests are files by scenario that run side by side; the
 * README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { FOLDER, MODEL, PROVIDER } from "../opencode-run/helpers.js"
import {
  CAN_RUN,
  DEBUG_DESCRIPTION,
  DEBUG_TITLE,
  OPENCODE_MODEL_LABEL,
  OUR_MODEL_LABEL,
  TEST_TIMEOUT,
  chooseModel,
  fixture,
  gone,
  interrupt,
  startSession,
} from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the indicators of the plugin in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the indicator is in the status line from the start, without /yc-usage", async () => {
    // The server part has usually sent the usage before the interface part
    // listens for it, and the event is not repeated.
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]")
  }, TEST_TIMEOUT)

  test("without a sign-in the home screen shows the indicator with the advice; a session on a model of another provider shows nothing", async () => {
    // The fake `yc` answers with no token: the attempt fails before any browser is asked for.
    const ycLog = join(fx.box.dir, "yc-failed.log")
    fx.box.setOptions({ baseURL: fx.studio.baseURL, folderId: FOLDER })
    const screen = fx.start({ FAKE_YC_TOKEN: "", FAKE_YC_LOG: ycLog })
    await screen.waitFor("YC[ERROR]")

    // The home screen: the indicator under the prompt input, and nowhere else: the footer of the home
    // screen is not used any more, so the indicator is on the screen once. The quota is not shown
    // without a sign-in. (The version of OpenCode stands at the right end of the row.)
    expect(screen.lines().filter((text) => text.includes("YC[ERROR]"))).toHaveLength(1)
    expect(screen.lines().some((text) => /\bYC\[ERROR\] Run \/yc-auth\b/.test(text))).toBe(false)
    expect(screen.lines().some((text) => /YC\[\d+%\/\d+%\]/.test(text))).toBe(false)
    // The sentence is a line of the plugin's own at the bottom of the screen; it does not share the row
    // of the indicator, which keeps its width there.
    const sentence = screen.lines().find((text) => text.trimStart().startsWith("Yandex AI Studio could not get a token."))
    expect(sentence?.trimEnd().endsWith("Run /yc-auth to try again.")).toBe(true)
    // The sentence is centred on the axis of the prompt input: the middle of the line of the sentence
    // is the middle of the bottom border of the input (the row of `▀` right above the row of the indicator).
    const border = screen.lines().find((text) => text.includes("╹▀▀"))
    if (sentence === undefined || border === undefined) throw new Error("no sentence or no border of the input")
    const middle = (text: string) => (text.length - text.trimStart().length + text.trimEnd().length) / 2
    expect(Math.abs(middle(sentence) - middle(border))).toBeLessThanOrEqual(1)
    expect(screen.lines().find((text) => text.includes("YC[ERROR]"))?.includes("shift+tab agents")).toBe(true)
    // The plugin made one attempt; the status line stays until the state changes.
    await Bun.sleep(1_500)
    expect(readFileSync(ycLog, "utf8").match(/"iam"/g)).toHaveLength(1)
    expect(screen.lines().some((text) => text.includes("YC[ERROR]"))).toBe(true)

    // Inside a session on a model of another provider the plugin has nothing to say: OpenCode has models of
    // its own, and the session is on one of them, so neither the indicator under the prompt input nor the
    // advice above it is shown. (The provider of the plugin has no model here: without a sign-in its models
    // were never known, so the session could not start on one of them.)
    await startSession(screen)
    await interrupt(screen, "hello")
    await gone(screen, "YC[ERROR]")
    // The toast that told the state when it began goes away by itself; the advice line is not here at all.
    await gone(screen, "Yandex AI Studio could not get a token.")
    // The window of `/yc-debug` says why.
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const window = await screen.waitFor("Indicators")
    expect(window.some((line) => /Indicators\s+hidden: a model of another provider is selected in the prompt/.test(line))).toBe(true)
  }, TEST_TIMEOUT)

  test("inside a session the indicators follow the model selected in the prompt", async () => {
    // New sessions start on a model of the plugin: it is the default model of OpenCode here.
    fx.box.setConfig({ model: `${PROVIDER}/${MODEL}` })
    const screen = await fx.openTui()
    await screen.waitFor("YC[29%/35%]")
    await screen.waitFor(OUR_MODEL_LABEL)

    // A session on a model of the plugin: the indicator is under the prompt input.
    await startSession(screen)
    await screen.waitFor("pong", 40_000)
    await screen.waitFor("YC[29%/35%]")
    expect(screen.lines().some((text) => text.includes(`Build · ${OUR_MODEL_LABEL}`))).toBe(true)

    // A model of OpenCode is selected in the prompt: the indicator goes away from the session that is open.
    await chooseModel(screen, "muse ember", OPENCODE_MODEL_LABEL)
    await gone(screen, "YC[29%/35%]")
    expect(screen.lines().some((text) => /YC\[/.test(text))).toBe(false)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const hidden = await screen.waitFor("Indicators")
    expect(hidden.some((line) => /Indicators\s+hidden: a model of another provider is selected in the prompt/.test(line))).toBe(true)
    screen.write("\x1b")
    await gone(screen, DEBUG_TITLE)

    // A model of the plugin is selected again: the indicator is back, in the same session.
    await chooseModel(screen, "alice", OUR_MODEL_LABEL)
    await screen.waitFor("YC[29%/35%]")
  }, TEST_TIMEOUT)
})
