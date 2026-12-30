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
  /** The report of the opening, as the toast says it. */
  const REPORT = /subscriptions page is being opened in the browser/
  /**
   * Without the option `folderId` the folder comes from the subscription of
   * the account, and the page opened is that of the subscription: the fixture
   * names it (`subscriptions.json`), with its folder in the address.
   */
  const PAGE = `https://aistudio.yandex.ru/manage/folders/b1gfixtures000000000/subscriptions/assfixturesubscription`

  test("the key m opens the page of the subscription of the account, and the window stays open", async () => {
    const screen = await fx.openTui(undefined, { folderId: undefined })
    await openUsage(screen)
    const askedBefore = addresses().length

    screen.write("m")
    await screen.waitFor(REPORT)
    // The browser was asked for the page alone: one address more, the one of the subscription.
    expect(addresses().slice(askedBefore)).toEqual([PAGE])
    // The window is still open with its title, and the indicator stays in the status line.
    await screen.waitFor("Yandex AI Studio: usage")
    await screen.waitFor("YC[29%/35%]")
  }, TEST_TIMEOUT)

  test("a click on the row of the subscriptions opens the page too: the list of the subscriptions when the folder comes from the option folderId", async () => {
    const screen = await fx.openTui()
    await openUsage(screen)
    const askedBefore = addresses().length

    await click(screen, "manage in the browser")
    await screen.waitFor(REPORT)
    expect(addresses().slice(askedBefore)).toEqual([SUBSCRIPTIONS_URL])
  }, TEST_TIMEOUT)

  test("the keys work in the Russian layout too: the letter of the layout stands for the key", async () => {
    // A terminal without the base layout key reports the letter of the layout, not the key (see `CYRILLIC_TWINS`
    // in `src/tui/window.tsx`); the pseudo-terminal of the test reports plain letters, like such a terminal.
    const screen = await fx.openTui()
    await openUsage(screen)
    const askedBefore = addresses().length

    // The key `m` is `ь` in the Russian layout, and `c` is `с`.
    screen.write("ь")
    await screen.waitFor(REPORT)
    expect(addresses().slice(askedBefore)).toEqual([SUBSCRIPTIONS_URL])
    screen.write("с")
    await screen.waitFor("✓ copied")
  }, TEST_TIMEOUT)
})
