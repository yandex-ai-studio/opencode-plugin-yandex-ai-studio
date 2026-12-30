/**
 * The window of `/yc-usage` opens the page where the subscriptions of the
 * account are managed: by its key `m`, and by a click on the row about the
 * subscriptions. The page is that of the subscription of the account when
 * the record of the sign-in names one, and otherwise the list of the
 * subscriptions. The browser is the stand-in of the sandbox (`BROWSER`), and
 * its log names the address it was asked for. The tests are files by
 * scenario that run side by side; the README next to this file says how they
 * are organised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { SUBSCRIPTIONS_URL } from "../../../src/rpc.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import { CAN_RUN, TEST_TIMEOUT, USAGE_DESCRIPTION, click, fixture, type Tui } from "./helpers.js"

describe.skipIf(!CAN_RUN)("the subscriptions page from the window of /yc-usage", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  /** The addresses the stand-in browser was asked for, in order. */
  const addresses = () =>
    existsSync(fx.box.browserLog)
      ? readFileSync(fx.box.browserLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { address: string }).address)
      : []
  /** Opens the window and waits for its body: the title is drawn while the quota is still being fetched. */
  const openUsage = async (screen: Tui) => {
    await screen.runCommand("/yc-usage", USAGE_DESCRIPTION)
    const window = await screen.waitFor(/5h window\s+29%/)
    // The row about the subscriptions names the key, and so does the footer of the window.
    expect(window.some((line) => /Subscriptions\s+manage in the browser \(m\)/.test(line))).toBe(true)
    expect(window.some((line) => /manage subscriptions\s+m/.test(line))).toBe(true)
  }
  /**
   * The words of the reports of the opening, which the window shows as a toast: the page could not be opened, or
   * the request did not reach the plugin. None is expected when the browser opens: it is the report itself.
   */
  const REPORT = /subscriptions page could not be opened|did not reach the plugin/i
  /**
   * How long the answer of the server part may take to reach the window after the browser was asked: a toast
   * of a report would be on the screen by then.
   */
  const ANSWER_MS = 1_000
  /** Waits until the stand-in browser was asked for one address more than `before`, and resolves with the addresses since then. */
  const opened = async (screen: Tui, before: number): Promise<string[]> => {
    const limit = Date.now() + 30_000
    while (addresses().length <= before) {
      if (Date.now() > limit) throw new Error(`The browser was not asked for the page within 30 s:\n${screen.lines().join("\n")}`)
      await Bun.sleep(100)
    }
    return addresses().slice(before)
  }
  /**
   * Without the option `folderId` the folder comes from the subscription of
   * the account, and the page opened is that of the subscription: the fixture
   * names it (`subscriptions.json`), with its folder in the address.
   */
  const PAGE = `https://aistudio.yandex.ru/manage/folders/b1gfixtures000000000/subscriptions/assfixturesubscription`

  test("the key m opens the page of the subscription of the account without a toast, and the window stays open", async () => {
    const screen = await fx.openTui(undefined, { folderId: undefined })
    await openUsage(screen)
    const askedBefore = addresses().length

    screen.write("m")
    // The browser was asked for the page alone: one address more, the one of the subscription.
    expect(await opened(screen, askedBefore)).toEqual([PAGE])
    // No toast about it: the browser that opens is the report itself. The answer of the server part, which
    // would say so, reaches the window within a moment after the browser was asked.
    await Bun.sleep(ANSWER_MS)
    expect(screen.lines().some((line) => REPORT.test(line))).toBe(false)
    // The window is still open with its title, and the indicator stays in the status line.
    await screen.waitFor("Yandex AI Studio: usage")
    await screen.waitFor("YC[29%/35%]")
  }, TEST_TIMEOUT)

  test("a click on the row of the subscriptions opens the page too: the list of the subscriptions when the folder comes from the option folderId", async () => {
    const screen = await fx.openTui()
    await openUsage(screen)
    const askedBefore = addresses().length

    await click(screen, "manage in the browser")
    expect(await opened(screen, askedBefore)).toEqual([SUBSCRIPTIONS_URL])
  }, TEST_TIMEOUT)

  test("the keys work in the Russian layout too: the letter of the layout stands for the key", async () => {
    // A terminal without the base layout key reports the letter of the layout, not the key (see `CYRILLIC_TWINS`
    // in `src/tui/window.tsx`); the pseudo-terminal of the test reports plain letters, like such a terminal.
    const screen = await fx.openTui()
    await openUsage(screen)
    const askedBefore = addresses().length

    // The key `m` is `ь` in the Russian layout, and `c` is `с`.
    screen.write("ь")
    expect(await opened(screen, askedBefore)).toEqual([SUBSCRIPTIONS_URL])
    screen.write("с")
    await screen.waitFor("✓ copied")
  }, TEST_TIMEOUT)
})
