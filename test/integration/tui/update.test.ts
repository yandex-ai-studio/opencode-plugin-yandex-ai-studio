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
import { CAN_RUN, TEST_TIMEOUT, UPDATE_DESCRIPTION, click, fixture, gone, openDebug } from "./helpers.js"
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

  test("a newer version in the registry is hinted on the home screen, /yc-debug names it, and a click on the hint installs it as /yc-update does; a click beside its sentence does nothing, and /yc-update from the prompt input tells when nothing is newer", async () => {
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

      // The line is as wide as the terminal, and the sentence alone is the way to run the command: a click in the
      // empty part of the line, on either side of the sentence, runs nothing.
      const tarball = `/opencode-yandex-ai-studio/-/opencode-yandex-ai-studio-${NEWER}.tgz`
      const hint = "Yandex AI Studio plugin 0.0.1-test has an update. Run /yc-update"
      const line = screen.rows().find((row) => row.includes(hint))
      expect(line).toBeDefined()
      const from = line!.indexOf(hint)
      expect(from).toBeGreaterThan(5)
      expect(from + hint.length).toBeLessThan(139 - 5)
      // Each click waits for the row to stay the same in two readings (the helper of master).
      // The columns right next to the sentence, on either side, are the edge of what counts as the sentence.
      await click(screen, hint, 1)
      await click(screen, hint, from - 1)
      await click(screen, hint, from + hint.length)
      await Bun.sleep(1_500)
      expect(screen.rows().some((row) => row.includes("Updating the Yandex AI Studio plugin"))).toBe(false)
      expect(registry.requests()).not.toContain(tarball)
      // The hint is still there: nothing ran.
      expect(screen.rows().some((row) => row.includes(hint))).toBe(true)

      // A click on the sentence runs the command, which asks OpenCode to ask the registry right now and to install
      // what it finds.
      await click(screen, hint)
      await screen.waitFor("Updating the Yandex AI Studio plugin 0.0.1-test", 120_000)
      // OpenCode marks the plugin as being updated at once, before it asks npm for anything, so the hint goes
      // away before anything is installed (checked live on 2.5.1): the hint going away says nothing of the
      // install. The install is waited for by what it leaves behind — the registry gives the package of the
      // newer version, and OpenCode loads the plugin anew from it, which the plugin writes to its log —
      // and only then the screen is read. (In CI the install is slower than the screen: the test failed
      // when it read the registry right after the hint went away.)
      const limit = Date.now() + 120_000
      while (!registry.requests().includes(tarball) && Date.now() < limit) await Bun.sleep(100)
      expect(registry.requests()).toContain(tarball)
      await screen.waitForPluginLog(/plugin loaded.*\bversion=0\.0\.2-test\b/, 120_000)
      // The hint is gone: the newer version runs, and OpenCode reports nothing newer. Nothing is told of
      // the success — the hint was what told of the newer version.
      await gone(screen, "has an update. Run /yc-update", 120_000)
      await screen.waitFor("YC[29%/35%]", 120_000)

      // The plugin runs the newer version now, and OpenCode reports nothing newer.
      const after = await openDebug(screen)
      expect(after.some((row) => /\bVersion\s+0\.0\.2-test\b/.test(row))).toBe(true)
      expect(after.some((row) => /\bPackage\s+opencode-yandex-ai-studio 0\.0\.2-test\b/.test(row))).toBe(true)
      expect(after.some((row) => /\bUpdate\s+none reported by OpenCode/.test(row))).toBe(true)
      screen.write("\x1b")
      await gone(screen, "Yandex AI Studio: debug")

      // The command from the prompt input, for the plugin installed as a package (the click above ran the same action
      // for it before the update): OpenCode asks the registry right now, and nothing is newer. The sentence of the
      // toast wraps inside its box: the part of it that fits one line is waited for.
      await screen.runCommand("/yc-update", UPDATE_DESCRIPTION)
      await screen.waitFor("0.0.2-test is the latest", 120_000)
      expect(screen.rows().some((row) => row.includes("Yandex AI Studio plugin"))).toBe(true)
    } finally {
      await registry.close()
    }
  }, WHOLE_TEST)
})
