/**
 * The choice of a folder in the real `opencode` interface: an account with
 * two folders is offered them in the window of the sign-in, and the command
 * `/yc-switch-folder` offers them again to change the folder within one
 * sign-in. The tests are files by scenario that run side by side; the README
 * next to this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CLOUD, FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, SWITCH_FOLDER_DESCRIPTION, SWITCH_FOLDER_TITLE, TEST_TIMEOUT, click, fixture, gone, openDebug } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

/** The second folder of the account: the fixtures describe one folder, so this one is answered by the test. */
const SECOND = "b1gsecondfolder0000000"
const FIRST_NAME = "fixtures-folder"
const SECOND_NAME = "second-folder"
/** An account with two subscriptions in two folders of one cloud. */
const TWO_FOLDERS = {
  subscriptions: [
    { id: "assfixturesubscription", folder_id: FOLDER, cloud_id: CLOUD },
    { id: "sub-second", folder_id: SECOND, cloud_id: CLOUD },
  ],
}
/** The account of the fixtures: one subscription in one folder. */
const ONE_FOLDER = { subscriptions: [TWO_FOLDERS.subscriptions[0]!] }
/** The answer of the fake Resource Manager about the second folder. */
const secondFolder = {
  [`/resource-manager/v1/folders/${SECOND}`]: () => Response.json({ id: SECOND, name: SECOND_NAME, cloud_id: CLOUD, status: "ACTIVE" }),
}
/** A name of a folder longer than the column of the names in the window: the window cuts it to its width. */
const LONG_NAME = "the-name-of-the-folder-is-so-long-that-the-window-of-the-list-cuts-it"
/** The fixtures name the first folder shortly; this answer names it longly. */
const longFirstName = {
  [`/resource-manager/v1/folders/${FOLDER}`]: () => Response.json({ id: FOLDER, name: LONG_NAME, cloud_id: CLOUD, status: "ACTIVE" }),
}

describe.skipIf(!CAN_RUN)("the choice of a folder", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  /** The folder the plugin works with, as the window of `/yc-debug` names it. */
  const debugFolder = (lines: readonly string[]) => lines.find((line) => /\bFolder\s{2,}/.test(line))

  test("an account with two folders: the window of the sign-in offers both with their names, and enter chooses the folder under the cursor", async () => {
    // No `folderId`: the folder is one of the subscriptions, and the account has two.
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      "/v1/subscriptions": () => Response.json(TWO_FOLDERS),
      ...secondFolder,
    })

    // The sign-in is done and the account has two folders: the window offers them, the ids first.
    await screen.waitFor("The account has several folders.", 120_000)
    // The names come from Yandex Cloud within a few seconds.
    await screen.waitFor(SECOND_NAME, 30_000)
    await screen.waitFor(FIRST_NAME, 30_000)
    // The frame is written to the terminal in parts, and the hint under the list comes after the names: it is
    // waited for, not read off the screen at once (the reading caught a frame without the hint on `latest`).
    await screen.waitFor("enter choose", 30_000)
    const said = screen.lines().join(" ").replace(/\s+/g, " ")
    expect(said).toContain(SECOND)
    expect(said).toContain(FOLDER)
    expect(said).toContain("enter choose")
    // Nothing is chosen yet: the models were not asked for any folder.
    expect(fx.studio.requests.filter((request) => request.path === "/v1/models-codex")).toHaveLength(0)

    // The first folder is under the cursor; the arrow moves to the second one, and enter chooses it.
    screen.write("\x1b[B")
    await Bun.sleep(300)
    screen.write("\r")
    // The sign-in ends with the chosen folder: the window closes.
    await gone(screen, "Yandex AI Studio: sign-in", 60_000)
    await screen.waitFor("Signed in to Yandex AI Studio", 60_000)

    // The models are those of the chosen folder, and the window of `/yc-debug` names it.
    const asked = () => fx.studio.requests.filter((request) => request.path === "/v1/models-codex")
    for (let i = 0; i < 300 && asked().length === 0; i++) await Bun.sleep(100)
    expect(asked().at(-1)?.headers["x-folder-id"]).toBe(SECOND)
    const debug = await openDebug(screen)
    expect(debugFolder(debug)).toMatch(new RegExp(`Folder\\s+${SECOND}\\b`))
    expect(debug.some((line) => new RegExp(`Folder name\\s+${SECOND_NAME}\\b`).test(line))).toBe(true)
  }, TEST_TIMEOUT)

  test("/yc-switch-folder offers the folders of the account, and enter switches to the one under the cursor: the report is shown and the models follow", async () => {
    // The sign-in finds one folder; the command asks for the subscriptions again and gets two.
    // No `folderId`: the folder is the one of the subscriptions, so the command has a folder to switch from.
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      ...secondFolder,
      "/v1/subscriptions": (() => {
        let asked = 0
        return () => Response.json(asked++ === 0 ? ONE_FOLDER : TWO_FOLDERS)
      })(),
    })
    await screen.waitFor("YC[", 120_000)
    const catalogFolder = () => fx.studio.requests.filter((request) => request.path === "/v1/models-codex").at(-1)?.headers["x-folder-id"]
    expect(catalogFolder()).toBe(FOLDER)

    await screen.runCommand("/yc-switch-folder", SWITCH_FOLDER_DESCRIPTION)
    // The window opens with the list: the folder the plugin works with is marked, and the names follow.
    await screen.waitFor(SWITCH_FOLDER_TITLE, 60_000)
    await screen.waitFor("(current)", 60_000)
    await screen.waitFor(SECOND_NAME, 30_000)
    // The quota of every folder comes with the names: the row of the first folder ends with it, after the mark of the current folder.
    await screen.waitFor(/\(current\)\s+29%\/35%/, 30_000)
    const said = screen.lines().join(" ").replace(/\s+/g, " ")
    expect(said).toMatch(/❯\s+fixtures-folder\s+.*\(current\)/)
    // It was asked of AI Studio once per folder, with the folder in the header: the second folder is asked only by the window.
    const askedFolders = () => fx.studio.requests.filter((request) => request.path === "/v1/api/codex/usage").map((request) => request.headers["x-folder-id"])
    for (let i = 0; i < 100 && !askedFolders().includes(SECOND); i++) await Bun.sleep(100)
    expect(askedFolders()).toContain(SECOND)

    // The second folder is chosen.
    screen.write("\x1b[B")
    await Bun.sleep(300)
    screen.write("\r")
    await screen.waitFor("Yandex AI Studio now works with the folder", 60_000)
    await gone(screen, SWITCH_FOLDER_TITLE, 30_000)

    // The plugin works with the chosen folder: the models are asked for it, and the window of `/yc-debug` names it.
    for (let i = 0; i < 300 && catalogFolder() !== SECOND; i++) await Bun.sleep(100)
    expect(catalogFolder()).toBe(SECOND)
    const debug = await openDebug(screen)
    expect(debugFolder(debug)).toMatch(new RegExp(`Folder\\s+${SECOND}\\b`))
    screen.write("\x1b")
    await gone(screen, "Yandex AI Studio: debug", 30_000)
  }, TEST_TIMEOUT)

  test("a click on a folder in the window of /yc-switch-folder switches to it, as enter does", async () => {
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      ...secondFolder,
      "/v1/subscriptions": (() => {
        let asked = 0
        return () => Response.json(asked++ === 0 ? ONE_FOLDER : TWO_FOLDERS)
      })(),
    })
    await screen.waitFor("YC[", 120_000)
    const catalogFolder = () => fx.studio.requests.filter((request) => request.path === "/v1/models-codex").at(-1)?.headers["x-folder-id"]

    await screen.runCommand("/yc-switch-folder", SWITCH_FOLDER_DESCRIPTION)
    await screen.waitFor(SWITCH_FOLDER_TITLE, 60_000)
    // The names follow the ids: the second folder is clicked on the line of its name, with the cursor still on the first one.
    await screen.waitFor(SECOND_NAME, 30_000)
    await click(screen, SECOND_NAME)
    await screen.waitFor("Yandex AI Studio now works with the folder", 60_000)
    await gone(screen, SWITCH_FOLDER_TITLE, 30_000)

    // The plugin works with the folder that was clicked.
    for (let i = 0; i < 300 && catalogFolder() !== SECOND; i++) await Bun.sleep(100)
    expect(catalogFolder()).toBe(SECOND)
  }, TEST_TIMEOUT)

  test("a name too long for the window is cut, and the mark of the current folder stays on the line of its folder", async () => {
    // The folder the plugin works with is named longer than the column of the names.
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      ...secondFolder,
      ...longFirstName,
      "/v1/subscriptions": (() => {
        let asked = 0
        return () => Response.json(asked++ === 0 ? ONE_FOLDER : TWO_FOLDERS)
      })(),
    })
    await screen.waitFor("YC[", 120_000)

    await screen.runCommand("/yc-switch-folder", SWITCH_FOLDER_DESCRIPTION)
    // The names follow the ids: the long one arrives cut. With the quota of the folders at the end of the rows
    // the names have less room, so the long one loses more of its middle than without them.
    await screen.waitFor(SWITCH_FOLDER_TITLE, 60_000)
    await screen.waitFor(/❯ the-name-of-the-fold…-of-the-list-cuts-it/, 30_000)
    const lines = screen.lines()
    const at = lines.findIndex((line) => line.includes("(current)"))
    expect(at).toBeGreaterThan(-1)
    // The row is one line of the screen, no wider than the window of the list (82 columns): the name lost its middle, and the mark
    // did not wrap onto the next line. The screen goes on past the dialog, so the row is read from its mark to the mark of the current folder.
    const row = lines[at]!
    const end = row.indexOf("(current)") + "(current)".length
    expect(row.slice(0, end)).toMatch(/^\s*❯ the-name-of-the-fold…-of-the-list-cuts-it\s+fixtures-cloud\s+\(current\)$/)
    expect(row.slice(row.indexOf("❯"), end).length, row).toBeLessThanOrEqual(82)
    // The line under the row is the line of the ids.
    expect(lines[at + 1]).toMatch(new RegExp(`^\\s*${FOLDER}\\s+${CLOUD}(\\s|$)`))
  }, TEST_TIMEOUT)

  test("closing the window of /yc-switch-folder without choosing changes nothing", async () => {
    // No `folderId`: the folder is the one of the subscriptions, so the command has a folder to switch from.
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      ...secondFolder,
      "/v1/subscriptions": (() => {
        let asked = 0
        return () => Response.json(asked++ === 0 ? ONE_FOLDER : TWO_FOLDERS)
      })(),
    })
    await screen.waitFor("YC[", 120_000)

    await screen.runCommand("/yc-switch-folder", SWITCH_FOLDER_DESCRIPTION)
    await screen.waitFor(SWITCH_FOLDER_TITLE, 60_000)
    await screen.waitFor(SECOND_NAME, 30_000)
    // Esc closes the window: the folder stays.
    screen.write("\x1b")
    await gone(screen, SWITCH_FOLDER_TITLE, 30_000)
    await Bun.sleep(1_000)
    expect(screen.lines().some((line) => line.includes("now works with the folder"))).toBe(false)
    const debug = await openDebug(screen)
    expect(debugFolder(debug)).toMatch(new RegExp(`Folder\\s+${FOLDER}\\b`))
    expect(fx.studio.requests.filter((request) => request.path === "/v1/models-codex").at(-1)?.headers["x-folder-id"]).toBe(FOLDER)
  }, TEST_TIMEOUT)
})
