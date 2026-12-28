/**
 * The guard itself must hold: without it a plugin that signs in opens the
 * page of the real sign-in server in the browser of the person running the
 * tests (see `no-browser.ts`).
 */
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { NO_BROWSER } from "./no-browser.js"
import { openInBrowser } from "../../src/token-oauth.js"

describe("browser guard", () => {
  test("BROWSER names a program that does not exist, unless a test sets its own", () => {
    // A test that set its own variable restores it afterwards; at the start of a file it is the one of the guard.
    expect(process.env.BROWSER).toBe(NO_BROWSER)
    expect(existsSync(NO_BROWSER)).toBe(false)
  })

  test("the plugin cannot open the browser with it: the attempt fails at once", async () => {
    // With the program of the guard the sign-in ends before any window is opened.
    await expect(openInBrowser("http://127.0.0.1:1/x", { BROWSER: NO_BROWSER })).rejects.toThrow(NO_BROWSER)
  })
})
