/**
 * The analytics in the real `opencode` interface: the window of
 * `/yc-analytics`. The tests are files by scenario that run side by side;
 * the README next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import {
  ANALYTICS_DESCRIPTION,
  ANALYTICS_TITLE,
  CAN_RUN,
  DEFAULT_MODEL_LABEL,
  TEST_TIMEOUT,
  fixture,
  frame,
  startSession,
} from "./helpers.js"

/** The path of the handle of the analytics on the fake AI Studio. */
const HANDLE = "/v1/codex/analytics-events/events"

/** The events the fake AI Studio was given, in the order the batches came. */
const eventsGiven = (fx: ReturnType<typeof fixture>) =>
  fx.studio.requests.filter((request) => request.path === HANDLE && request.method === "POST").flatMap((request) => (request.body as { events: unknown[] }).events)

describe.skipIf(!CAN_RUN)("the analytics in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-analytics opens a window with the state and the counts of the directory of the window, and c copies it", async () => {
    const screen = await fx.openTui()
    await screen.runCommand("/yc-analytics", ANALYTICS_DESCRIPTION)

    // The window is waited for by a line of its body: the title is drawn while the report is on its way.
    // A window, not a toast: it has the title and the keys, and it stays.
    const window = await screen.waitFor(/Events\s+0\b/)
    expect(window.some((line) => line.includes(ANALYTICS_TITLE))).toBe(true)
    expect(window.some((line) => /State\s+on/.test(line))).toBe(true)
    // The directory of the window is the one of the sandbox, where its server was started too.
    expect(window.some((line) => new RegExp(`Directory\\s+${fx.box.dir.replaceAll(".", "\\.")}`).test(line))).toBe(true)
    expect(window.some((line) => /Sent\s+0\b/.test(line))).toBe(true)
    // Nothing was counted on the home screen, and there are no records of other directories: the counts are
    // zeros, and nothing else is said about them.
    expect(window.some((line) => /Other directories/.test(line))).toBe(true)
    expect(window.some((line) => /^\s*none\s*$/.test(line))).toBe(true)
    expect(window.some((line) => /refresh\s+r/.test(line))).toBe(true)
    expect(window.some((line) => /copy\s+c$/.test(line))).toBe(true)

    screen.write("c")
    await screen.waitFor("✓ copied")
    expect(screen.copied()).toHaveLength(1)
    expect(screen.copied()[0]).toContain("State: on")
    expect(screen.copied()[0]).toContain("Events: 0")
    expect(screen.copied()[0]).toContain(`Directory: ${fx.box.dir}`)
  }, TEST_TIMEOUT)

  test("the window stands in the middle of the screen like /yc-debug, and is as wide as it", async () => {
    // A tall terminal: a short body a quarter of the way down read as a window put at random.
    const screen = await fx.openTui(undefined, {}, { rows: 40, cols: 140 })
    await screen.runCommand("/yc-analytics", ANALYTICS_DESCRIPTION)
    await screen.waitFor(/Events\s+0\b/)
    await Bun.sleep(500)

    const place = frame(screen, ANALYTICS_TITLE)
    // Not on the edges of the screen, and as much room above as below, give or take a row.
    expect(place.above).toBeGreaterThanOrEqual(1)
    expect(place.below).toBeGreaterThanOrEqual(1)
    expect(Math.abs(place.above - place.below)).toBeLessThanOrEqual(1)
    // The wide window: the paths of the directories are long. `esc` stands by the right edge of the window, which
    // begins in the middle of the 140 columns and is 116 wide; the window next in width would end 28 columns earlier.
    expect(place.rows[place.title].indexOf("esc")).toBeGreaterThanOrEqual(120)
  }, TEST_TIMEOUT)

  test("after a turn the window counts the events of this directory as they are sent, and r asks the counts anew", async () => {
    // The handle of the analytics holds its answer until the test gives it: the events of the turn are waiting or on
    // their way when the window opens, whatever the speed of the runner, and the window shows them so. A request the
    // plugin gave up waiting for is sent again and held the same way.
    const held: (() => void)[] = []
    const handle = (request: { body: unknown }) =>
      new Promise<Response>((resolve) => {
        held.push(() => resolve(Response.json({ accepted: (request.body as { events: unknown[] }).events.length })))
      })
    const screen = await fx.openTui(undefined, {}, {}, {}, { [HANDLE]: handle })
    // The session starts on the model of the plugin: the one OpenCode has is named in the prompt of the home screen.
    await screen.waitFor(DEFAULT_MODEL_LABEL, 120_000)
    await startSession(screen)
    // The answer comes, and the turn is over when the quota is back in the status line: a command typed before that
    // sticks to the message of the turn.
    await screen.waitFor("pong", 120_000)
    await screen.waitFor("YC[29%/35%]", 120_000)
    await screen.runCommand("/yc-analytics", ANALYTICS_DESCRIPTION)

    // Not sent yet: counted as waiting, and none as sent. The three types of the events of the turn are listed.
    const waiting = await screen.waitFor(/Waiting\s+3\b/)
    expect(waiting.some((line) => /Sent\s+0\b/.test(line))).toBe(true)
    expect(waiting.some((line) => /Events\s+3\b/.test(line))).toBe(true)
    for (const type of ["session_initialized", "turn_started", "turn_event"]) {
      expect(waiting.some((line) => new RegExp(`opencode\\.${type}\\s+1 events · 0 sent`).test(line))).toBe(true)
    }
    expect(waiting.some((line) => /sent with the next batch, once there is a token and a folder/.test(line))).toBe(true)

    // The answers are given from now on, one soon after it is asked for; the plugin counts the batch as sent.
    const release = () => held.splice(0).forEach((answer) => answer())
    const releasing = setInterval(release, 200)
    try {
      const limit = Date.now() + 30_000
      while (eventsGiven(fx).length === 0 && Date.now() < limit) await Bun.sleep(100)
      expect(eventsGiven(fx).length).toBeGreaterThanOrEqual(3)
      await Bun.sleep(1_000)
    } finally {
      clearInterval(releasing)
    }
    // The window still shows the old counts; the key asks anew, and what it counts as sent is what the server was given.
    screen.write("r")
    const sent = await screen.waitFor(/Sent\s+3\b/)
    expect(sent.some((line) => /Waiting\s+0\b/.test(line))).toBe(true)
    expect(sent.some((line) => /opencode\.turn_event\s+1 events · 1 sent/.test(line))).toBe(true)
  }, TEST_TIMEOUT)
})
