/**
 * The folder and its cloud in the window of `/yc-debug` of the real
 * `opencode` interface: their names are asked of Yandex Cloud and kept. The
 * tests are files by scenario that run side by side; the README next to this
 * file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CLOUD, FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, DEBUG_DESCRIPTION, TEST_TIMEOUT, accessToken, fixture } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

describe.skipIf(!CAN_RUN)("the folder and its cloud in the window of /yc-debug", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("/yc-debug names the folder and its cloud: they are asked of Yandex Cloud with the token, and kept", async () => {
    const screen = await fx.openTui()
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
    const token = accessToken(fx)
    expect(fx.box.signIn.accepts(token)).toBe(true)
    const asked = fx.studio.requests.filter((request) => request.path === "/endpoints" || request.path.startsWith("/resource-manager/"))
    expect(asked.map((request) => request.path)).toEqual(["/endpoints", `/resource-manager/v1/folders/${FOLDER}`, `/resource-manager/v1/clouds/${CLOUD}`])
    expect(asked[0].headers.authorization).toBeUndefined()
    expect(asked.slice(1).map((request) => request.headers.authorization)).toEqual([`Bearer ${token}`, `Bearer ${token}`])

    // Opened once more, the window comes from the answers that were kept: Yandex Cloud is not asked again.
    screen.write("\x1b")
    for (let i = 0; i < 20 && screen.lines().some((line) => line.includes("Yandex AI Studio: debug")); i++) await Bun.sleep(100)
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Folder name")
    expect(screen.rows().some((line) => /Cloud name\s+fixtures-cloud/.test(line))).toBe(true)
    expect(fx.studio.requests.filter((request) => request.path.startsWith("/resource-manager/"))).toHaveLength(2)
  }, TEST_TIMEOUT)

  test("when Resource Manager refuses, the window opens all the same, with the ids and without the names", async () => {
    // The account has no role on the folder: the real API answers 403.
    const screen = await fx.openTui(undefined, {}, {}, { [`/resource-manager/v1/folders/${FOLDER}`]: [{ status: 403 }] })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)

    await screen.waitFor("Yandex AI Studio: debug")
    await screen.waitFor("Folder source")
    await Bun.sleep(300)
    expect(screen.rows().some((line) => /Folder\s+b1gfixtures000000000\s*$/.test(line))).toBe(true)
    expect(screen.rows().some((line) => /Folder name|Cloud name/.test(line))).toBe(false)
    // The rest of the window is there.
    expect(screen.rows().some((line) => /State\s+valid/.test(line))).toBe(true)
  }, TEST_TIMEOUT)

  test("with the folder from the subscription, the folder and the cloud are two rows each, and are not repeated among the fields of the subscription", async () => {
    // No `folderId`: the folder is the one of the first subscription of the account.
    const screen = await fx.openTui(undefined, { folderId: null })
    await screen.runCommand("/yc-debug", DEBUG_DESCRIPTION)
    await screen.waitFor("Cloud name")
    await Bun.sleep(300)

    // Every row is a label and a value, separated by the width of the column of the labels.
    const labelled = screen
      .rows()
      // The body of the window scrolls here, and its scrollbar stands at the right edge of every row.
      .map((line) => line.replace(/█+\s*$/, ""))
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
  }, TEST_TIMEOUT)
})
