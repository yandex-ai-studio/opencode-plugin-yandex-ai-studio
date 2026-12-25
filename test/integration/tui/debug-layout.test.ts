/**
 * The place of the window of `/yc-debug` on the screen of the real
 * `opencode` interface: whole and in the middle of the screen with a body as
 * long as on a real setup, and following the terminal when its size changes.
 * The tests are files by scenario that run side by side; the README next to
 * this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, DEBUG_DESCRIPTION, MANY_OPTIONS, TEST_TIMEOUT, fixture, frame, onView, showsRows } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

/**
 * The height of the terminal of the tests: the body of the window with
 * `MANY_OPTIONS` is thirty-nine rows, and the window takes eight more (its
 * frame and a free row at each edge of the screen), so that the whole window
 * is on view.
 */
const WHOLE_ROWS = 47

describe.skipIf(!CAN_RUN)("the window of /yc-debug on the screen", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-debug is in the middle of the screen and whole on it, with a body as long as on a real setup", async () => {
    // A terminal of exactly this height: with a longer body the window used
    // to run down to the last row of the screen, with the footer on it.
    const screen = await fx.openTui(undefined, MANY_OPTIONS, { rows: WHOLE_ROWS, cols: 184 })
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
  }, TEST_TIMEOUT)

  test("the window follows the terminal when its size changes", async () => {
    const screen = await fx.openTui(undefined, MANY_OPTIONS, { rows: WHOLE_ROWS, cols: 184 })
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
    screen.resize({ rows: WHOLE_ROWS })
    await screen.waitFor("Level")
    await Bun.sleep(500)
    expect(onView(screen)).toBeUndefined()
    const large = frame(screen)
    expect(large.body.at(-1)).toMatch(/Level\s+INFO/)
    expect(Math.abs(large.above - large.below)).toBeLessThanOrEqual(1)
  }, TEST_TIMEOUT)
})
