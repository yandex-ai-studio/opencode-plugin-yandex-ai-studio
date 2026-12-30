/**
 * The update of the plugin in the real `opencode` interface: the hint on
 * the home screen when npm has a newer version, and the command
 * `/yc-update`, which installs it. The plugin is installed as a package
 * from the fake registry (`test/helpers/fake-registry.ts`), the way a user
 * has it, and the check for a newer version is OpenCode's own (checked live
 * on 2.5.1, the stand `docs/plans/update-probe`): it runs at the start of
 * the server, marks the plugin in its list, and the plugin reads the mark.
 * The tests are files by scenario that run side by side; the README next to
 * this file says how they are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import { PLUGIN_PACKAGE, startFakeRegistry } from "../../helpers/fake-registry.js"
import { CAN_RUN, TEST_TIMEOUT, UPDATE_DESCRIPTION, fixture, gone, openDebug } from "./helpers.js"
import { FOLDER, REPO } from "../opencode-run/helpers.js"

/** The version the plugin is installed as, and the one the registry has as `latest` from then on. */
const INSTALLED = "0.0.1-test"
const NEWER = "0.0.2-test"
/** The time the whole test may take: the package is installed twice (`opencode plugin add`, then the update). */
const WHOLE_TEST = 240_000

describe.skipIf(!CAN_RUN)("/yc-update with a plugin from a directory in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the command says there is nothing to update, the window of /yc-debug names the directory, and no hint is shown", async () => {
    // The section of the plugin itself stands near the end of the window of `/yc-debug`: the terminal is tall enough for it.
    const screen = await fx.openTui(undefined, undefined, { cols: 140, rows: 60 })
    await screen.waitFor("YC[29%/35%]", 120_000)

    // The plugin runs from this repository: there is no package to update. The toast is a box in the top right corner
    // of the window, and its sentence wraps inside it: the beginning of the sentence is waited for.
    await screen.runCommand("/yc-update", UPDATE_DESCRIPTION)
    await screen.waitFor("This copy of the Yandex AI Studio plugin runs from a", 120_000)
    expect(screen.rows().some((row) => /directory: \/yc-update updates a plugin installed from/.test(row))).toBe(true)
    const window = await openDebug(screen)
    expect(window.some((row) => /\bDirectory\s+/.test(row))).toBe(true)
    expect(window.some((row) => /\bUpdate\s+none: the plugin runs from a directory, not from a package/.test(row))).toBe(true)
    expect(window.some((row) => row.includes(REPO))).toBe(true)
    screen.write("\x1b")
    await gone(screen, "Yandex AI Studio: debug")
    // The hint is for a package with a newer version only.
    await Bun.sleep(1_000)
    expect(screen.rows().some((row) => row.includes("has an update"))).toBe(false)
  }, TEST_TIMEOUT)
})

describe.skipIf(!CAN_RUN)("a plugin installed from npm in the TUI", () => {
  const fx = fixture()
  beforeEach(() => fx.prepare({ package: PLUGIN_PACKAGE }), TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("a newer version in the registry is hinted on the home screen, /yc-debug names it, and /yc-update installs it", async () => {
    const registry = await startFakeRegistry([INSTALLED, NEWER], INSTALLED)
    try {
      await fx.box.installPlugin(registry)
      // From now on the registry names the newer version as the latest: OpenCode finds it with its check at the start.
      registry.publish(NEWER)
      fx.box.setOptions({ baseURL: fx.studio.baseURL, yandexCloudEndpoint: fx.studio.cloudEndpoint, folderId: FOLDER })
      // OpenCode asks the registry named in the settings of npm, which it reads from its environment.
      // The window is tall enough for the whole window of `/yc-debug`.
      const screen = fx.start({ npm_config_registry: registry.baseURL }, { cols: 140, rows: 60 })
      await screen.waitFor("ctrl+p commands")

      // The hint is the bottom line of the home screen, and it is the only place the newer version is told of:
      // no toast repeats it (a toast of the plugin is a box with its title on a row of its own).
      await screen.waitFor("Yandex AI Studio plugin 0.0.1-test has an update. Run /yc-update", 120_000)
      await Bun.sleep(1_000)
      expect(screen.rows().filter((row) => row.includes("has an update"))).toHaveLength(1)
      expect(screen.rows().some((row) => /┃\s+Yandex AI Studio\s+.*x\s+┃/.test(row))).toBe(false)
      // The quota is in the status line as usual: the plugin works.
      await screen.waitFor("YC[29%/35%]", 120_000)

      // The window of `/yc-debug` names the version running, the package, and the newer version.
      const before = await openDebug(screen)
      expect(before.some((row) => /\bVersion\s+0\.0\.1-test\b/.test(row))).toBe(true)
      expect(before.some((row) => /\bPackage\s+opencode-yandex-ai-studio 0\.0\.1-test\b/.test(row))).toBe(true)
      expect(before.some((row) => /\bUpdate\s+a newer version is in npm: run \/yc-update/.test(row))).toBe(true)
      screen.write("\x1b")
      await gone(screen, "Yandex AI Studio: debug")

      // The command asks OpenCode to ask the registry right now and to install what it finds.
      await screen.runCommand("/yc-update", UPDATE_DESCRIPTION)
      await screen.waitFor("Updating the Yandex AI Studio plugin 0.0.1-test", 120_000)
      // OpenCode installs the newer version and loads both parts of the plugin anew from it: the hint goes away,
      // and nothing is told of the success — the hint was what told of the newer version.
      await gone(screen, "has an update. Run /yc-update", 120_000)
      await screen.waitFor("YC[29%/35%]", 120_000)
      // The registry gave the package of the newer version.
      expect(registry.requests()).toContain(`/opencode-yandex-ai-studio/-/opencode-yandex-ai-studio-${NEWER}.tgz`)

      // The plugin runs the newer version now, and OpenCode reports nothing newer.
      const after = await openDebug(screen)
      expect(after.some((row) => /\bVersion\s+0\.0\.2-test\b/.test(row))).toBe(true)
      expect(after.some((row) => /\bPackage\s+opencode-yandex-ai-studio 0\.0\.2-test\b/.test(row))).toBe(true)
      expect(after.some((row) => /\bUpdate\s+none reported by OpenCode/.test(row))).toBe(true)
      screen.write("\x1b")
      await gone(screen, "Yandex AI Studio: debug")
    } finally {
      await registry.close()
    }
  }, WHOLE_TEST)
})
