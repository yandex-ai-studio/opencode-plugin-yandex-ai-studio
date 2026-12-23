/**
 * The frame of the windows of the plugin (`/yc-debug`, `/yc-usage`) outside
 * OpenCode: how much of the screen the body of a window may take. How the
 * window looks on the screen is checked by the tests in `test/integration/tui`.
 */
import { describe, expect, test } from "bun:test"
import { bodyHeight, EDGE_ROWS, FRAME_ROWS } from "../../src/tui/window.js"

describe("bodyHeight: the rows the body of a window may take", () => {
  test.each([9, 12, 24, 40, 43])("on a screen of %i rows the window takes the whole screen except its edges", (rows) => {
    expect(bodyHeight(rows) + FRAME_ROWS + 2 * EDGE_ROWS).toBe(rows)
  })

  test("the frame of the window and a free row at each edge of the screen are kept at any height", () => {
    for (let rows = 9; rows <= 200; rows++) {
      expect(rows - bodyHeight(rows)).toBe(FRAME_ROWS + 2 * EDGE_ROWS)
    }
  })

  test("the body shows what it has on view and no more", () => {
    expect(bodyHeight(43)).toBe(35)
    expect(bodyHeight(24)).toBe(16)
  })

  test("the body always has a row, whatever the height of the screen", () => {
    expect(bodyHeight(7)).toBe(1)
    expect(bodyHeight(1)).toBe(1)
  })
})
