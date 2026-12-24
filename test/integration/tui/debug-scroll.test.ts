/**
 * Scrolling the body of the window of `/yc-debug` in the real `opencode`
 * interface when it is longer than the window: by the keys and page by page,
 * with the footer saying which rows are on view. The tests are files by
 * scenario that run side by side; the README next to this file says how they
 * are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, DEBUG_DESCRIPTION, MANY_OPTIONS, TEST_TIMEOUT, fixture, frame, onView, showsRows } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("scrolling the window of /yc-debug", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("a body longer than the window scrolls, and the footer says which rows are on view", async () => {
    const screen = await fx.openTui(undefined, MANY_OPTIONS, { rows: 24 })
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
  }, TEST_TIMEOUT)

  test("PgUp and PgDn turn the pages of the body, one row of each page shared with the next one", async () => {
    // Twenty rows: the body shows twelve of them, so a page is eleven rows.
    const screen = await fx.openTui(undefined, MANY_OPTIONS, { rows: 20 })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    const total = await showsRows(screen, 1, 12)
    expect(total).toBeGreaterThan(23)

    // The last row of a page is the first row of the next one: nothing is skipped.
    screen.write("\x1b[6~")
    await showsRows(screen, 12, 23)
    // Page after page the end of the body is reached, whatever its length,
    // and the last page ends with the last row of the body.
    for (let pages = 0; pages < 10 && onView(screen)?.last !== total; pages++) {
      screen.write("\x1b[6~")
      await Bun.sleep(300)
    }
    await showsRows(screen, total - 11, total)
    // A page back from the end is a whole page above it.
    screen.write("\x1b[5~")
    await showsRows(screen, total - 22, total - 11)
    // Page after page the beginning is reached, and the first page starts with the first row.
    for (let pages = 0; pages < 10 && onView(screen)?.first !== 1; pages++) {
      screen.write("\x1b[5~")
      await Bun.sleep(300)
    }
    await showsRows(screen, 1, 12)
  }, TEST_TIMEOUT)
})
