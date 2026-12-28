/**
 * Test-wide browser guard: bunfig.toml loads this file before every test.
 *
 * The sign-in of the plugin goes through the browser, which the plugin
 * opens with the program named in BROWSER — or, when the variable is not
 * set, with the program of the desktop. That program must never run in
 * tests: a plugin that signs in would open the page of the real sign-in
 * server in the browser of the person running the tests, once per attempt,
 * and the network guard cannot stop it (the browser is another process).
 *
 * So the variable is set here to a program that does not exist. An attempt
 * to open the browser fails at once, and the plugin reports the sign-in as
 * failed before the browser — no window is opened. A test that needs the
 * browser sets the variable to the fake one
 * (`test/helpers/fake-browser.mjs`) and restores it afterwards.
 */
import { join } from "node:path"

/** A program that does not exist: starting it fails at once. */
export const NO_BROWSER = join(import.meta.dir, "no-browser-here")

if (process.env.BROWSER === undefined || process.env.BROWSER === "") process.env.BROWSER = NO_BROWSER
