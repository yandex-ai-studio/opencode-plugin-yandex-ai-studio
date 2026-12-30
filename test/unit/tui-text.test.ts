import { describe, expect, test } from "bun:test"
import { QUOTA_WARN_PERCENT, SUBSCRIPTIONS_URL, type AnalyticsRecord, type AnalyticsReport, type DebugReport, type PluginUpdate, type UsageSnapshot, type UsageRefresh } from "../../src/rpc.js"
import type { Visibility } from "../../src/tui/visibility.js"
import {
  ADVICE_MARGIN_BOTTOM,
  agoText,
  analyticsLines,
  analyticsText,
  shortDirectory,
  authSucceededMessage,
  authWaitingMessage,
  MESSAGE_INDENT,
  adviceLine,
  signInWindowLines,
  SIGN_IN_WINDOW,
  debugLines,
  debugText,
  folderLines,
  footerFeedback,
  footerText,
  FOLDER_WINDOW,
  limitReachedMessage,
  MANAGE_KEY,
  REFRESH_KEY,
  resetText,
  scrollHint,
  shorten,
  usageLines,
  updateHint,
  onCentredSentence,
  usageText,
} from "../../src/tui/text.js"
import { windowColumns } from "../../src/tui/window.js"

const usage = (primaryPercent: number, secondaryPercent = 0) => ({ primaryPercent, secondaryPercent })

describe("auth toasts", () => {
  test("waiting for the browser login names the time limit", () => {
    expect(authWaitingMessage(5 * 60_000)).toBe("Sign in to Yandex AI Studio: a browser is open for you to log in. Waiting up to 5 min.")
    expect(authWaitingMessage(90_000)).toBe("Sign in to Yandex AI Studio: a browser is open for you to log in. Waiting up to 2 min.")
  })

  test("success shows the time of day the token is valid until", () => {
    expect(authSucceededMessage(0, "12:34:56")).toBe("Signed in to Yandex AI Studio (the token is valid until 12:34:56)")
    const expiresAt = new Date(2026, 11, 9, 14, 30).getTime()
    expect(authSucceededMessage(expiresAt)).toBe(`Signed in to Yandex AI Studio (the token is valid until ${new Date(expiresAt).toLocaleTimeString()})`)
  })
})

describe("the hint about a newer version on the home screen", () => {
  test("names the version running and the command that updates the plugin; no toast announces it", () => {
    expect(updateHint({ version: "1.4.5" })).toBe("Yandex AI Studio plugin 1.4.5 has an update. Run /yc-update")
    // The version OpenCode installed may be unknown.
    expect(updateHint({})).toBe("Yandex AI Studio plugin has an update. Run /yc-update")
  })

  test("a click is on the hint when it is on its sentence alone, not on the empty part of its line", () => {
    const sentence = updateHint({ version: "1.4.5" })
    // A line as wide as the terminal, from its first column.
    const line = { x: 0, width: 80 }
    const from = Math.floor((80 - sentence.length) / 2)
    expect(onCentredSentence(line, sentence, from)).toBe(true)
    expect(onCentredSentence(line, sentence, from + sentence.length - 1)).toBe(true)
    // The empty part of the line, on either side of the sentence.
    expect(onCentredSentence(line, sentence, from - 1)).toBe(false)
    expect(onCentredSentence(line, sentence, from + sentence.length)).toBe(false)
    expect(onCentredSentence(line, sentence, 0)).toBe(false)
    expect(onCentredSentence(line, sentence, 79)).toBe(false)
    // The line may start away from the first column of the screen: the sentence is in the middle of the line.
    expect(onCentredSentence({ x: 10, width: 60 }, sentence, 10 + Math.floor((60 - sentence.length) / 2))).toBe(true)
    // A sentence as wide as the line, or wider, is clicked anywhere on the line.
    expect(onCentredSentence({ x: 0, width: 5 }, "12345", 0)).toBe(true)
    expect(onCentredSentence({ x: 0, width: 5 }, "123456", 4)).toBe(true)
  })
})

describe("the line above the prompt input", () => {
  test("starts where the messages of the session start", () => {
    expect(MESSAGE_INDENT).toBe(3)
    expect(adviceLine("YC[SIGN IN]", "Run /yc-auth.")).toBe("   YC[SIGN IN] Run /yc-auth.")
  })

  test("keeps one empty row between itself and the input, like the \"N queued\" of OpenCode", () => {
    expect(ADVICE_MARGIN_BOTTOM).toBe(1)
  })
})

describe("the window of the sign-in", () => {
  test("says what is waited for, how long, and that closing the window cancels the sign-in", () => {
    expect(SIGN_IN_WINDOW.title).toBe("Yandex AI Studio: sign-in")
    expect(SIGN_IN_WINDOW.lead).toContain("browser")
    expect(SIGN_IN_WINDOW.waiting(5 * 60_000)).toBe(
      "Finish the sign-in in the browser. OpenCode waits up to 5 min; closing this window cancels the sign-in.",
    )
  })

  test("the lines follow the stage: what is waited for while the browser is open", () => {
    expect(signInWindowLines({ stage: "closed" })).toEqual([])
    expect(signInWindowLines(undefined)).toEqual([])
    expect(signInWindowLines({ stage: "browser", timeoutMs: 5 * 60_000 })).toEqual([
      { text: SIGN_IN_WINDOW.lead, tone: "base" },
      { text: SIGN_IN_WINDOW.waiting(5 * 60_000), tone: "muted" },
    ])
    // Less than a minute: the time is said in seconds.
    expect(signInWindowLines({ stage: "browser", timeoutMs: 30_000 })[1]?.text).toBe(
      "Finish the sign-in in the browser. OpenCode waits up to 30 s; closing this window cancels the sign-in.",
    )
  })

  test("the lines follow the stage: the reason of a failure stays until the window is closed", () => {
    expect(signInWindowLines({ stage: "error", reason: "The browser sign-in was not completed within 300 s", timedOut: true })).toEqual([
      { text: "The sign-in did not happen.", tone: "base" },
      { text: "The browser sign-in was not completed within 300 s", tone: "error" },
      { text: "Close this window to go on. To sign in, run /yc-auth.", tone: "muted" },
    ])
  })

  test("the lines follow the stage: the account of the token is waited for, and a request that is asked again", () => {
    // The token is there; the folder of its account is what is waited for.
    expect(signInWindowLines({ stage: "account" })).toEqual([
      { text: "The sign-in is done. The account is being loaded: the subscriptions are asked for the folder.", tone: "base" },
      { text: "Closing this window cancels the sign-in. Without the folder Yandex AI Studio has no models.", tone: "muted" },
    ])
    // A request for the account failed and is asked again: the reason is above.
    expect(signInWindowLines({ stage: "retry", reason: "The subscriptions did not answer: HTTP 500" })).toEqual([
      { text: "The subscriptions did not answer: HTTP 500", tone: "base" },
      { text: "The request is asked again. Closing this window cancels the sign-in.", tone: "muted" },
    ])
  })

  test("the lines follow the stage: the account has several folders, and the list is drawn under the lines (see `folderLines`)", () => {
    const folders = [{ id: "folder-a", cloudId: "cloud-a" }, { id: "folder-b", cloudId: "cloud-b", name: "Folder B" }]
    // Some name is missing: the window says that the names are still to come.
    expect(signInWindowLines({ stage: "choose", folders })).toEqual([
      { text: "The account has several folders. Choose the one Yandex AI Studio works with.", tone: "base" },
      { text: "The names come from Yandex Cloud when it answers; the ids are always there.", tone: "muted" },
    ])
    // Every name is there: nothing is said about them.
    expect(signInWindowLines({ stage: "choose", folders: [{ ...folders[0]!, name: "Folder A" }, folders[1]!] })).toEqual([
      { text: "The account has several folders. Choose the one Yandex AI Studio works with.", tone: "base" },
    ])
    expect(SIGN_IN_WINDOW.picks).toBe("↑↓ move · enter choose · esc cancels the sign-in")
  })
})

describe("the list of folders", () => {
  const NAMED = [
    { id: "b1gfolder000000001", cloudId: "yc.cloud-a", name: "Folder A", cloudName: "Cloud A" },
    { id: "b1gfolder000000002", cloudId: "yc.cloud-b", name: "Folder B", cloudName: "Cloud B" },
  ]
  /** The left column is as wide as the longest id plus two: both rows of a folder keep the same columns. */
  const row = (left: string, right: string) => left.padEnd(20) + right

  test("two lines per folder: the names and the ids; the folder under the cursor is marked", () => {
    expect(folderLines(NAMED, 0)).toEqual([
      { folder: 0, text: `❯ ${row("Folder A", "Cloud A")}`, tone: "selected" },
      { folder: 0, text: `  ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "muted" },
      { folder: 1, text: `  ${row("Folder B", "Cloud B")}`, tone: "base" },
      { folder: 1, text: `  ${row("b1gfolder000000002", "yc.cloud-b")}`, tone: "muted" },
    ])
    expect(folderLines(NAMED, 1)).toEqual([
      { folder: 0, text: `  ${row("Folder A", "Cloud A")}`, tone: "base" },
      { folder: 0, text: `  ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "muted" },
      { folder: 1, text: `❯ ${row("Folder B", "Cloud B")}`, tone: "selected" },
      { folder: 1, text: `  ${row("b1gfolder000000002", "yc.cloud-b")}`, tone: "muted" },
    ])
    // The name of the cloud did not come: its id stands in its place.
    expect(folderLines([{ ...NAMED[0]!, cloudName: undefined }], 0)[0]?.text).toBe(`❯ ${row("Folder A", "yc.cloud-a")}`)
  })

  test("a name that did not come stands as its id, and the second line is left out when no name came at all", () => {
    expect(folderLines([{ id: "b1gfolder000000001", cloudId: "yc.cloud-a" }], 0)).toEqual([
      { folder: 0, text: `❯ ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "selected" },
    ])
    // One of the two has a name: both get their line of ids, so that the rows stay alike.
    expect(folderLines([{ ...NAMED[0]!, cloudName: undefined }, { id: "b1gfolder000000002", cloudId: "yc.cloud-b" }], 1)).toEqual([
      { folder: 0, text: `  ${row("Folder A", "yc.cloud-a")}`, tone: "base" },
      { folder: 0, text: `  ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "muted" },
      { folder: 1, text: `❯ ${row("b1gfolder000000002", "yc.cloud-b")}`, tone: "selected" },
      { folder: 1, text: `  ${row("b1gfolder000000002", "yc.cloud-b")}`, tone: "muted" },
    ])
  })

  test("the folder the plugin works with is said so, in the window of /yc-switch-folder", () => {
    const current = (folder: { id: string }) => folder.id === NAMED[1]!.id
    expect(folderLines(NAMED, 0, current)).toEqual([
      { folder: 0, text: `❯ ${row("Folder A", "Cloud A")}`, tone: "selected" },
      { folder: 0, text: `  ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "muted" },
      { folder: 1, text: `  ${row("Folder B", "Cloud B")}  (current)`, tone: "base" },
      { folder: 1, text: `  ${row("b1gfolder000000002", "yc.cloud-b")}`, tone: "muted" },
    ])
  })

  test("the quota of a folder stands at the end of its first line, right-aligned, in the colour of the indicator; a folder without a quota leaves the column empty", () => {
    const quota = (primaryPercent: number, secondaryPercent: number) => ({ planType: "enterprise", primaryPercent, secondaryPercent, limitReached: false })
    const lines = folderLines([{ ...NAMED[0]!, usage: quota(9, 35) }, { ...NAMED[1]!, usage: quota(85, 40) }], 0)
    // The column of the quotas is as wide as the longest one (`85%/40%`); the column of the clouds is padded up to it:
    // it is as wide as the longest cloud id (10), then the gap of two columns.
    const room = " ".repeat(3 + 2)
    expect(lines.slice(0, 1)).toEqual([{ folder: 0, text: `❯ ${row("Folder A", "Cloud A")}${room}`, tone: "selected", tail: { text: " 9%/35%", feedback: "success" } }])
    expect(lines.slice(2, 3)).toEqual([{ folder: 1, text: `  ${row("Folder B", "Cloud B")}${room}`, tone: "base", tail: { text: "85%/40%", feedback: "error" } }])
    // The lines of the ids do not change.
    expect(lines[1]).toEqual({ folder: 0, text: `  ${row("b1gfolder000000001", "yc.cloud-a")}`, tone: "muted" })
    // A folder whose quota did not come has no quota in the column, and the column stays where it is.
    const partial = folderLines([{ ...NAMED[0]!, usage: null }, { ...NAMED[1]!, usage: quota(29, 35) }], 0)
    expect(partial[0]).toEqual({ folder: 0, text: `❯ ${row("Folder A", "Cloud A")}${room}`, tone: "selected" })
    expect(partial[2]?.tail).toEqual({ text: "29%/35%", feedback: "success" })
    expect(partial[0]?.text.length).toBe(partial[2]?.text.length)
    // Without any quota there is no column: the lines are as before.
    expect(folderLines([{ ...NAMED[0]!, usage: null }], 0)[0]).toEqual({ folder: 0, text: `❯ ${row("Folder A", "Cloud A")}`, tone: "selected" })
  })

  test("with the quotas, the words marking the current folder take their room in every row, so the quotas stand in one column", () => {
    const quota = { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false }
    const current = (folder: { id: string }) => folder.id === NAMED[1]!.id
    const lines = folderLines([{ ...NAMED[0]!, usage: quota }, { ...NAMED[1]!, usage: quota }], 0, current)
    // The words `  (current)` take eleven columns: in the row of a folder that is not the current one they are left free.
    const room = " ".repeat(3 + 2)
    const free = " ".repeat(3 + 11 + 2)
    expect(lines[0]).toEqual({ folder: 0, text: `❯ ${row("Folder A", "Cloud A")}${free}`, tone: "selected", tail: { text: "29%/35%", feedback: "success" } })
    expect(lines[2]).toEqual({ folder: 1, text: `  ${row("Folder B", "Cloud B")}${room}(current)  `, tone: "base", tail: { text: "29%/35%", feedback: "success" } })
    expect(lines[0]?.text.length).toBe(lines[2]?.text.length)
  })

  test("the window of /yc-switch-folder says what it is for and how to go on", () => {
    expect(FOLDER_WINDOW.title).toBe("Yandex AI Studio: switch folder")
    expect(FOLDER_WINDOW.lead).toContain("every window of OpenCode")
    expect(FOLDER_WINDOW.picks).toBe("↑↓ move · enter switch · esc keep the current folder")
  })

  test("a name loses its middle when it is too long, and says so", () => {
    expect(shorten("abcdefghij", 10)).toBe("abcdefghij")
    expect(shorten("abcdefghij", 9)).toBe("abcd…ghij")
    expect(shorten("abcdefghij", 8)).toBe("abcd…hij")
    expect(shorten("abc", 1)).toBe("a")
    expect(shorten("abc", 0)).toBe("")
    // A character of two code units is not split by the cut.
    expect(shorten("a😀bcdefghij", 5)).toBe("a😀…ij")
  })

  test("the columns a window has for its content: the width of the dialog less the inset of the window, and never wider than the terminal", () => {
    expect(windowColumns("medium", 140)).toBe(54)
    expect(windowColumns("large", 140)).toBe(82)
    expect(windowColumns("xlarge", 140)).toBe(110)
    // A terminal narrower than the dialog: the dialog leaves one column free at each edge.
    expect(windowColumns("large", 70)).toBe(62)
    expect(windowColumns("large", 20)).toBe(12)
  })

  test("a line is cut to the width of the window: the names lose their middle, the column of the clouds first, and the ids stay whole", () => {
    const NAME = "a-very-long-name-of-a-folder-of-the-account"
    const CLOUD = "a-very-long-name-of-a-cloud-of-the-account"
    const LONG = { id: "b1gfolder000000003", cloudId: "yc.cloud-c", name: NAME, cloudName: CLOUD }
    const width = windowColumns("large", 140)
    const lines = folderLines([LONG, ...NAMED], 0, (folder) => folder.id === LONG.id, width)
    // Every line fits the width of the window: none is wrapped.
    for (const line of lines) expect(line.text.length).toBeLessThanOrEqual(width)
    // The longest row is the current one: the mark, the two columns and the words that say it is current.
    expect(lines[0]?.text).toBe(`❯ ${shorten(NAME, 37).padEnd(37)}  ${shorten(CLOUD, 30)}  (current)`)
    // The cloud gives way first — less than half of the room — and the name takes the rest.
    expect(shorten(CLOUD, 30)).toContain("…")
    expect(shorten(CLOUD, 30).startsWith("a-very-long-nam")).toBe(true)
    expect(shorten(CLOUD, 30).endsWith("the-account")).toBe(true)
    // The ids are short: they are not cut, and both rows of a folder keep the same columns.
    expect(lines[1]?.text).toBe(`  ${"b1gfolder000000003".padEnd(37)}  yc.cloud-c`)
    expect(lines[1]?.text.indexOf("yc.cloud-c")).toBe(lines[0]?.text.indexOf(shorten(CLOUD, 30)))
    // The other folders are not the current one: their names are cut the same way, so the columns stay alike.
    expect(lines[2]?.text).toBe(`  ${"Folder A".padEnd(37)}  Cloud A`)
  })

  test("when the names are short, the clouds take all the room that is left", () => {
    const CLOUD = "a-very-long-name-of-a-cloud-of-the-account"
    const width = windowColumns("medium", 140)
    const lines = folderLines([{ ...NAMED[0]!, cloudName: CLOUD }, NAMED[1]!], 0, undefined, width)
    for (const line of lines) expect(line.text.length).toBeLessThanOrEqual(width)
    // 54 columns: the mark (2), the names (18, as wide as the ids), the gap (2) and the clouds take the other 32.
    expect(lines[0]?.text).toBe(`❯ ${"Folder A".padEnd(18)}  ${shorten(CLOUD, 32)}`)
    expect(lines[0]?.text.length).toBe(width)
  })

  test("without a width the lines are as long as the names: nothing is cut", () => {
    const NAME = "a-very-long-name-of-a-folder-of-the-account-of-the-user"
    expect(folderLines([{ ...NAMED[0]!, name: NAME }], 0)[0]?.text).toBe(`❯ ${NAME}  Cloud A`)
  })
})

describe("usage toasts", () => {
  test("an exhausted limit names both windows", () => {
    expect(limitReachedMessage(usage(100, 57))).toBe("Subscription limit reached (100% of the 5h window / 57% of the week)")
  })
})

describe("footer", () => {
  test("shows both windows", () => {
    expect(footerText(usage(28, 34))).toBe("YC[28%/34%]")
  })

  test("shows an error from the warning threshold in either window, success otherwise", () => {
    expect(footerFeedback(usage(QUOTA_WARN_PERCENT - 1, QUOTA_WARN_PERCENT - 1))).toBe("success")
    expect(footerFeedback(usage(QUOTA_WARN_PERCENT, 0))).toBe("error")
    expect(footerFeedback(usage(0, QUOTA_WARN_PERCENT))).toBe("error")
  })
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The parts of a report that a test changes; a part is changed as a whole or by some of its fields. */
type Changes = { [K in keyof DebugReport]?: Partial<DebugReport[K]> }

const NOW = Date.UTC(2026, 11, 10, 12)

const LOG_FILE = "/home/me/.local/share/opencode/log/opencode-yandex-ai-studio.log"

/** A report of the `debug` method with the common values; tests change what they need. */
function report(changes: Changes = {}): DebugReport {
  const full: DebugReport = {
    options: {
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      tokenTtlMs: 1000,
      yandexCloudEndpoint: null,
      models: ["gpt://a/latest"],
    },
    subscription: { folder: { id: "b1gfolder00000000000", source: "option" } },
    token: { state: "valid", refreshing: false, expiresAt: Date.UTC(2026, 11, 10, 15, 30), preview: "t0ken-…(31)", browserSignIns: 0 },
    models: { total: 13, configured: 2, remote: 11, fromSavedList: false, remoteCheckedAt: NOW - 5 * MINUTE },
    usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false },
    plugin: { version: "1.4.5", update: { state: "local", path: "/repo" } },
    log: { file: LOG_FILE, level: "INFO" },
  }
  return {
    ...full,
    ...changes,
    subscription: { ...full.subscription, ...changes.subscription },
    token: { ...full.token, ...changes.token },
    models: { ...full.models, ...changes.models },
  } as DebugReport
}

/** `label → text` of the rows at the common time; a heading becomes `# text`. */
const rows = (value: DebugReport) =>
  Object.fromEntries(
    debugLines(value, NOW).map((line) => [line.kind === "heading" ? `# ${line.text}` : line.label, line.text]),
  )

/** `label → feedback` of the rows that have one. */
const colours = (value: DebugReport) =>
  Object.fromEntries(
    debugLines(value, NOW)
      .filter((line) => line.feedback !== undefined)
      .map((line) => [line.label, line.feedback]),
  )

describe("the /yc-debug window", () => {
  test("shows the options, then the subscription with its quota, the token and the models", () => {
    const lines = rows(report())
    expect(Object.keys(lines).filter((key) => key.startsWith("# "))).toEqual([
      "# Options",
      "# Subscription Info",
      "# Token",
      "# Models",
      "# Plugin",
      "# Log",
    ])
    // Every option as it came: strings as they are, a list as JSON, a switched-off option by name.
    expect(lines).toMatchObject({
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      tokenTtlMs: "1000",
      yandexCloudEndpoint: "off",
      models: '["gpt://a/latest"]',
    })
    // Nothing else repeats the options.
    expect(Object.keys(lines)).not.toContain("API address")
    expect(Object.keys(lines)).not.toContain("Provider")

    expect(lines).toMatchObject({
      Folder: "b1gfolder00000000000",
      "Folder source": "from the options",
      State: "valid",
      "Token": "t0ken-…(31)",
      Total: "13: 2 from the options, 11 from the API",
      "List": "a fresh API response, checked 5 min ago",
      Plan: "enterprise",
      Windows: "5h 29% · 7d 35%",
    })
  })

  test("says so when no options are set", () => {
    const lines = debugLines(report({ options: {} }), NOW)
    expect(lines[0]).toMatchObject({ kind: "heading", text: "Options" })
    expect(lines[1]).toMatchObject({ kind: "row", label: "", text: "none: the plugin runs with its default values" })
  })

  test("names the keys of the config that are not options of this version, as a warning", () => {
    const withIgnored = () =>
      report({ options: { tokenTtlMs: 1000 }, unknownOptions: ["modelPrefixes", "modelsEndpoint"] })
    const lines = debugLines(withIgnored())
    // The keys are not among the options; they are named right after them.
    expect(lines[1]).toMatchObject({ kind: "row", label: "tokenTtlMs", text: "1000" })
    expect(lines[2]).toMatchObject({
      kind: "row",
      label: "Ignored",
      text: "options this version does not read: modelPrefixes, modelsEndpoint",
      feedback: "warning",
    })
    expect(lines[3]).toMatchObject({ kind: "heading", text: "Subscription Info" })
    // And the line is in the text `c` hands over.
    expect(debugText(withIgnored(), NOW)).toContain("Ignored: options this version does not read: modelPrefixes, modelsEndpoint")
  })

  test("says nothing about ignored keys when every key of the config is an option", () => {
    const lines = debugLines(report({ options: { tokenTtlMs: 1000 } }), NOW)
    expect(lines.some((line) => line.kind === "row" && line.label === "Ignored")).toBe(false)
    // The empty list is not sent by the server part, but it is allowed by the contract.
    expect(debugLines(report({ options: {}, unknownOptions: [] }), NOW).some((line) => line.kind === "row" && line.label === "Ignored")).toBe(false)
  })

  test("names where the folder came from, and when it is not found", () => {
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "option" } } }))).toMatchObject({
      Folder: "b1g",
      "Folder source": "from the options",
    })
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "subscriptions" } } }))).toMatchObject({ Folder: "b1g", "Folder source": "from the subscription" })
    // A source this version does not know is named as such, not guessed.
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "guess" as "option" } } }))["Folder source"]).toBe("unknown source")
    const none = report({ subscription: { folder: null } })
    expect(rows(none).Folder).toBe("not found")
    expect(rows(none)).not.toHaveProperty("Folder source")
    expect(colours(none).Folder).toBe("warning")
    // Before the first round is over the folder is still being looked for: no warning yet.
    const pending = report({ subscription: { folder: null, folderPending: true } })
    expect(rows(pending).Folder).toBe("still being looked up")
    expect(colours(pending).Folder).toBeUndefined()
    expect(rows(pending)).not.toHaveProperty("Folder source")
    // The text of the copy command names it the same way.
    expect(debugText(pending)).toContain("Folder: still being looked up")
  })

  test("the folder and its cloud are each an id with its name under it, when Resource Manager gave the names", () => {
    const both = report({
      subscription: {
        folder: { id: "b1gfixtures000000000", source: "subscriptions", name: "fixtures-folder" },
        cloudId: "yc.fixtures.cloud",
        cloudName: "fixtures-cloud",
      },
    })
    const lines = debugLines(both, NOW)
    const start = lines.findIndex((line) => line.kind === "heading" && line.text === "Subscription Info")
    expect(lines.slice(start, start + 6).map((line) => (line.kind === "heading" ? line.text : `${line.label}: ${line.text}`))).toEqual([
      "Subscription Info",
      "Folder: b1gfixtures000000000",
      "Folder name: fixtures-folder",
      "Folder source: from the subscription",
      "Cloud: yc.fixtures.cloud",
      "Cloud name: fixtures-cloud",
    ])
    expect(debugText(both, NOW)).toContain("Folder name: fixtures-folder")

    // A name that did not come has no row: here the folder was named and its cloud was refused. The cloud keeps its id.
    const folderOnly = rows(report({ subscription: { folder: { id: "b1g", source: "option", name: "the folder" }, cloudId: "yc.c" } }))
    expect(folderOnly["Folder name"]).toBe("the folder")
    expect(folderOnly["Cloud"]).toBe("yc.c")
    expect(folderOnly).not.toHaveProperty("Cloud name")
    const cloudOnly = rows(report({ subscription: { folder: { id: "b1g", source: "option" }, cloudId: "yc.c", cloudName: "the cloud" } }))
    expect(cloudOnly["Cloud"]).toBe("yc.c")
    expect(cloudOnly["Cloud name"]).toBe("the cloud")
    expect(cloudOnly).not.toHaveProperty("Folder name")
    // A cloud nobody named has no row at all.
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "option" } } }))).not.toHaveProperty("Cloud")
  })

  test("shows the chosen subscription after the folder, with every field the API gave but its folder and its cloud", () => {
    const selected = {
      id: "assfixturesubscription",
      cloud_id: "yc.fixtures.cloud",
      folder_id: "b1gfixtures000000000",
      organization_id: "yc.organization-manager.fixtures",
      created_at: "2026-01-01T00:00:00.000000Z",
      tariff_id: "assfixturestariff0000",
      new_field: "value",
    }
    const subscription = { folder: { id: "b1gfixtures000000000" as const, source: "subscriptions" as const }, cloudId: "yc.fixtures.cloud", selected }
    const lines = debugLines(report({ subscription }), NOW)
    // The order is the order of the answer; a field the window does not know keeps the name of the API.
    // The folder and the cloud of the answer are the rows `Folder` and `Cloud` above: they are not repeated.
    const start = lines.findIndex((line) => line.kind === "heading" && line.text === "Subscription Info")
    const section = lines.slice(start, lines.findIndex((line, index) => index > start && line.kind === "heading"))
    expect(section.map((line) => (line.kind === "heading" ? line.text : line.label))).toEqual([
      "Subscription Info",
      "Folder",
      "Folder source",
      "Cloud",
      "Subscription ID",
      "Organization ID",
      "Created",
      "Tariff ID",
      "new_field",
      "Plan",
      "Windows",
    ])
    // A subscription that names another folder than the working one keeps its row: the difference is what matters then.
    const other = rows(report({ subscription: { ...subscription, folder: { id: "b1gtheoption", source: "option" } } }))
    expect(other["Subscription folder"]).toBe("b1gfixtures000000000")
    expect(other).not.toHaveProperty("Cloud ID")
    // The subscription is shown only when the plugin asked the API for it.
    expect(Object.keys(rows(report()))).not.toContain("Subscription ID")
  })

  test("the token state is named and coloured by its meaning; the token by its beginning only", () => {
    expect(colours(report())).toEqual({ State: "success" })
    expect(rows(report({ token: { state: "refreshing", refreshing: true } })).State).toBe("refreshing")
    expect(colours(report({ token: { state: "refreshing", refreshing: true } })).State).toBe("warning")
    expect(rows(report({ token: { state: "expired" } })).State).toBe("expired")
    const missing = report({ token: { state: "missing", refreshing: false, preview: undefined, expiresAt: undefined } })
    expect(rows(missing).State).toBe("missing")
    expect(colours(missing).State).toBe("error")
    expect(rows(missing)).not.toHaveProperty("Token")
    expect(rows(missing)).not.toHaveProperty("Valid until")
    expect(rows(missing)).not.toHaveProperty("Error")
  })

  test("what the sign-in keeps follows the token, with the two cases that need the browser again as warnings", () => {
    const oauth = (token: Partial<DebugReport["token"]>) => report({ token: { state: "valid", refreshing: false, ...token } })
    const present = oauth({ refresh: "present", refreshedAt: NOW - 5 * MINUTE, key: "present" })
    expect(rows(present)["Refresh token"]).toBe("present")
    expect(rows(present)["Last refresh"]).toBe("5 min ago")
    expect(rows(present)["Sign-in key"]).toBe("present")
    expect(colours(present)).toEqual({ State: "success" })
    // The account gets no refresh token, or the server refused it: the sign-in is needed again every time the token ends.
    expect(rows(oauth({ refresh: "none" }))["Refresh token"]).toBe("none: sign in again every 12 h")
    expect(colours(oauth({ refresh: "none" }))["Refresh token"]).toBe("warning")
    expect(rows(oauth({ refresh: "rejected" }))["Refresh token"]).toBe("rejected by the server: sign in again every 12 h")
    expect(colours(oauth({ refresh: "rejected" }))["Refresh token"]).toBe("warning")
    // The file of the key is damaged: an error, the plugin does not replace the file.
    expect(rows(oauth({ key: "unreadable" }))["Sign-in key"]).toBe("unreadable")
    expect(colours(oauth({ key: "unreadable" }))["Sign-in key"]).toBe("error")
    expect(rows(oauth({ key: "not created yet" }))["Sign-in key"]).toBe("not created yet")
    // What was not said is not shown.
    expect(rows(oauth({ refreshedAt: undefined }))).not.toHaveProperty("Last refresh")
    expect(rows(report({ token: { state: "valid", refreshing: false } }))).not.toHaveProperty("Refresh token")
    expect(rows(report({ token: { state: "valid", refreshing: false } }))).not.toHaveProperty("Sign-in key")
    // The copy keeps the rows next to the token.
    expect(debugText(present, NOW)).toMatch(/Token: t0ken-…\(31\)\s+Refresh token: present\s+Last refresh: 5 min ago\s+Sign-in key: present/)
  })

  test("the stage of the window of the sign-in: open in every stage but `closed`, and the reason of a failure is an error", () => {
    const stage = (window: DebugReport["token"]["window"]) =>
      rows(report({ token: { window } }))["Sign-in window"]
    expect(stage("closed")).toBe("closed")
    expect(stage("browser")).toBe("open: waiting for the sign-in in the browser")
    expect(stage("account")).toBe("open: the account of the token is being loaded")
    expect(stage("retry")).toBe("open: a request for the account is asked again")
    expect(stage("error")).toBe("open: the reason of a failure is shown")
    // The window with the reason is something to look at; the others are what they are.
    for (const window of ["browser", "account"] as const) {
      expect(Object.keys(colours(report({ token: { window } })))).not.toContain("Sign-in window")
    }
    expect(colours(report({ token: { window: "retry" } }))["Sign-in window"]).toBe("warning")
    expect(colours(report({ token: { window: "error" } }))["Sign-in window"]).toBe("error")
    // The row stands right after the state and its reason.
    expect(debugText(report({ token: { state: "signed-out", window: "error", error: "no token" } }), NOW)).toMatch(
      /State: signed out\s+Error: no token\s+Sign-in window: open: the reason of a failure is shown/,
    )
    // A report without the stage (an older server part) shows no row.
    expect(rows(report())).not.toHaveProperty("Sign-in window")
  })

  test("without a sign-in the state is named, and the reason follows it in full", () => {
    // The browser sign-in was not completed.
    const signedOut = report({ token: { state: "signed-out", refreshing: false, error: "The browser sign-in was not completed within 300 s" } })
    expect(rows(signedOut).State).toBe("signed out")
    expect(colours(signedOut).State).toBe("error")
    expect(rows(signedOut).Error).toBe("The browser sign-in was not completed within 300 s")
    expect(colours(signedOut).Error).toBe("error")
    // The copy keeps the two lines next to each other.
    expect(debugText(signedOut)).toMatch(/State: signed out\s+Error: The browser sign-in was not completed within 300 s/)
    // The attempt broke before the browser: the reason may be several lines, and they become one.
    const failed = report({
      token: {
        state: "failed",
        refreshing: false,
        expiresAt: undefined,
        error: "the sign-in server did not answer\n  Connection refused\n",
      },
    })
    expect(rows(failed).State).toBe("failed")
    expect(colours(failed).State).toBe("error")
    expect(rows(failed).Error).toBe("the sign-in server did not answer Connection refused")
    expect(rows(failed)).not.toHaveProperty("Valid until")
    // The browser is open: the state is named, and there is no reason yet.
    const interactive = report({ token: { state: "interactive", refreshing: true } })
    expect(rows(interactive).State).toBe("waiting for the sign-in in the browser")
    expect(rows(interactive)).not.toHaveProperty("Error")
  })

  test("an empty model list and a used-up quota stand out", () => {
    const empty = report({ models: { total: 0, configured: 0, remote: 0, fromSavedList: false, remoteCheckedAt: undefined } })
    expect(rows(empty).List).toBe("empty")
    expect(colours(empty).List).toBe("warning")
    // Nothing stands out in the common report besides the token state.
    expect(Object.keys(colours(report()))).toEqual(["State"])
    const warn = report({ usage: { planType: "pro", primaryPercent: QUOTA_WARN_PERCENT, secondaryPercent: 0, limitReached: false } })
    expect(colours(warn).Windows).toBe("warning")
    const reached = report({ usage: { planType: "pro", primaryPercent: 100, secondaryPercent: 0, limitReached: true } })
    expect(colours(reached).Windows).toBe("error")
  })

  test("a saved model list and the time of the last check are named", () => {
    const saved = report({ models: { fromSavedList: true, remoteCheckedAt: NOW - 3 * DAY } })
    expect(rows(saved).List).toBe("saved from the previous run, checked 3 d ago")
    const fresh = report({ models: { remoteCheckedAt: NOW - 30_000 } })
    expect(rows(fresh).List).toBe("a fresh API response, checked just now")
    expect(debugLines(fresh, NOW + HOUR).find((line) => line.label === "List")?.text).toBe(
      "a fresh API response, checked 1 h ago",
    )
  })

  test("says when the usage has not been fetched yet, and why there is none when the plugin knows it", () => {
    const lines = rows(report({ usage: null }))
    expect(lines.Quota).toBe("not fetched yet")
    expect(lines).not.toHaveProperty("Windows")
    expect(lines).not.toHaveProperty("Plan")
    // Nothing went wrong: the quota simply was not asked for yet, and the row has no colour of its own.
    expect(Object.keys(colours(report({ usage: null })))).not.toContain("Quota")

    // The request failed, the quota is switched off, or there is no token to ask with: the reason is named.
    const reason = (usageError: string) => rows(report({ usage: null, usageError })).Quota
    expect(reason("HTTP 500: boom")).toBe("not fetched: HTTP 500: boom")
    expect(reason("the quota is switched off: the option quota of the plugin is false")).toBe(
      "not fetched: the quota is switched off: the option quota of the plugin is false",
    )
    expect(reason("there is no token to ask with; sign in with the /yc-auth command")).toBe(
      "not fetched: there is no token to ask with; sign in with the /yc-auth command",
    )
    // The reason is no failure of the quota itself: it is said in the colours of the state of the token.
    expect(Object.keys(colours(report({ usage: null, usageError: "HTTP 500: boom" })))).not.toContain("Quota")
    // The quota is there: no row of a missing quota, whatever the report says about a reason.
    expect(rows(report({ usageError: "HTTP 500: boom" }))).not.toHaveProperty("Quota")
  })

  test("the count of the browser sign-ins stands against the limit: a warning from the first one, an error at the limit", () => {
    const signIns = (browserSignIns: number) => report({ token: { browserSignIns } })
    expect(rows(signIns(0))["Browser sign-ins"]).toBe("0 of 3 in a row ended without a sign-in")
    expect(Object.keys(colours(signIns(0)))).not.toContain("Browser sign-ins")
    expect(colours(signIns(1))["Browser sign-ins"]).toBe("warning")
    expect(colours(signIns(2))["Browser sign-ins"]).toBe("warning")
    // At the limit the plugin asks by itself no more: only `/yc-auth` does.
    expect(rows(signIns(3))["Browser sign-ins"]).toBe("3 of 3 in a row ended without a sign-in: the plugin will not ask by itself")
    expect(colours(signIns(3))["Browser sign-ins"]).toBe("error")
    // The row closes the section of the token, after the token and what the OAuth sign-in keeps.
    expect(debugText(report({ token: { browserSignIns: 2 } }), NOW)).toMatch(
      /Token: t0ken-…\(31\)\s+Browser sign-ins: 2 of 3 in a row ended without a sign-in\s+Models/,
    )
  })

  test("the row Default model names the model new sessions start on, when the plugin chose one", () => {
    // Before the sign-in the provider offers no models: the row is absent.
    expect(Object.keys(rows(report()))).not.toContain("Default model")
    const chosen = report({ models: { defaultModel: "gpt://folder/deepseek-v4.1-flash/latest" } })
    expect(rows(chosen)["Default model"]).toBe("gpt://folder/deepseek-v4.1-flash/latest")
    // The row stands in the section of the models, right after the list.
    expect(debugText(chosen, NOW)).toMatch(/List: [^\n]+\s+Default model: gpt:\/\/folder\/deepseek-v4\.1-flash\/latest/)
  })

  test("the row Default model says the model of new sessions is switched off when the plugin gives none on purpose", () => {
    const OFF = "the model of new sessions is switched off: the option defaultModel of the plugin is false"
    const off = report({ options: { defaultModel: false }, models: { defaultModelError: OFF } })
    // The row is there without a model, and it is not a warning: the option is the choice of the user.
    expect(debugLines(off, NOW).find((line) => line.kind === "row" && line.label === "Default model")).toEqual({ kind: "row", label: "Default model", text: OFF })
    expect(debugText(off, NOW)).toMatch(new RegExp(`Default model: ${OFF}`))
  })

  test("the row Indicators says whether the indicators of the plugin are shown on the screen that is on, and why", () => {
    /** The labels of the window in order; `Indicators` is left out without the decision of the interface part. */
    const labels = (visibility?: Visibility) =>
      debugLines(report(), NOW, visibility).map((line) => (line.kind === "heading" ? `# ${line.text}` : line.label))
    const text = (visibility: Visibility) =>
      debugLines(report(), NOW, visibility).find((line) => line.label === "Indicators")?.text

    // The row stands with the models: whether the indicators are shown follows the model selected in the prompt.
    const window = labels({ shown: true, because: "model of the plugin" })
    expect(window.slice(window.indexOf("# Models"), window.indexOf("# Plugin"))).toEqual(["# Models", "Total", "List", "Indicators"])
    expect(text({ shown: true, because: "model of the plugin" })).toBe("shown: a model of this provider is selected in the prompt")
    expect(text({ shown: true, because: "home screen" })).toBe("shown: the home screen")
    expect(text({ shown: true, because: "no models" })).toBe("shown: OpenCode has no models")
    expect(text({ shown: false, because: "model of another provider" })).toBe("hidden: a model of another provider is selected in the prompt")
    expect(text({ shown: false, because: "models not known yet" })).toBe("hidden: OpenCode has not told its models yet")
    expect(text({ shown: false, because: "no model selected" })).toBe("hidden: no model is selected in the prompt")
    expect(text({ shown: false, because: "another screen" })).toBe("hidden: this is neither the home screen nor a session")
    // The row is in the text `c` hands over.
    expect(debugText(report(), NOW, { shown: false, because: "model of another provider" })).toContain(
      "  Indicators: hidden: a model of another provider is selected in the prompt",
    )
    // Without the decision of the interface part — the report alone — the row is left out.
    expect(labels()).not.toContain("Indicators")
  })

  test("the section Plugin names the version of this copy, how it was loaded, and what OpenCode told about a newer version", () => {
    // A package: the name it was installed as, with the version OpenCode installed.
    const pkg = (update: PluginUpdate) => rows(report({ plugin: { version: "1.4.5", update } }))
    expect(pkg({ state: "current", version: "1.4.5", target: "opencode-yandex-ai-studio" })).toMatchObject({
      Version: "1.4.5",
      Package: "opencode-yandex-ai-studio 1.4.5",
      Update: "none reported by OpenCode",
    })
    expect(pkg({ state: "available", version: "1.4.5", target: "opencode-yandex-ai-studio" })["Update"]).toBe(
      "a newer version is in npm: run /yc-update",
    )
    expect(pkg({ state: "updating", version: "1.4.5", target: "opencode-yandex-ai-studio" })).toMatchObject({
      Package: "opencode-yandex-ai-studio 1.4.5",
      Update: "OpenCode is installing a newer version now",
    })
    // The version OpenCode installed may be unknown: the package is named alone.
    expect(pkg({ state: "available", target: "opencode-yandex-ai-studio" }).Package).toBe("opencode-yandex-ai-studio")
    // A local copy: the directory, and no package to update.
    expect(pkg({ state: "local", path: "/repo" })).toMatchObject({
      Directory: "/repo",
      Update: "none: the plugin runs from a directory, not from a package",
    })
    expect(pkg({ state: "disabled" })).toMatchObject({ Update: "not looked for: the option updateCheck is off" })
    expect(pkg({ state: "unknown" })).toMatchObject({ Update: "unknown: OpenCode does not list the plugin as a package or a directory" })
    // Only the package and the directory have a row of their own.
    expect(Object.keys(pkg({ state: "unknown" }))).not.toContain("Package")
    expect(Object.keys(pkg({ state: "local", path: "/repo" }))).not.toContain("Package")
    // A newer version stands out as a warning, like a quota that runs low; nothing else of the section is coloured.
    expect(colours(report({ plugin: { version: "1.4.5", update: { state: "available", version: "1.4.5", target: "x" } } }))).toEqual({
      State: "success",
      Update: "warning",
    })
    expect(colours(report({ plugin: { version: "1.4.5", update: { state: "unknown" } } }))).toEqual({ State: "success", Update: "warning" })
    expect(colours(report({ plugin: { version: "1.4.5", update: { state: "disabled" } } }))).toEqual({ State: "success" })
    // The section stands between the models and the log.
    const window = debugLines(report(), NOW).map((line) => (line.kind === "heading" ? `# ${line.text}` : line.label))
    expect(window.slice(window.indexOf("# Plugin"), window.indexOf("# Log"))).toEqual(["# Plugin", "Version", "Directory", "Update"])
  })
})

describe("debugText: the window for copy c", () => {
  test("has a heading on its own line and a row as name and value", () => {
    expect(
      debugText(report({ options: { folderId: "b1gfolder00000000000" }, models: { remoteCheckedAt: NOW - 5 * MINUTE } }), NOW),
    ).toBe(
      [
        "Options",
        "  folderId: b1gfolder00000000000",
        "",
        "Subscription Info",
        "  Folder: b1gfolder00000000000",
        "  Folder source: from the options",
        "  Plan: enterprise",
        "  Windows: 5h 29% · 7d 35%",
        "",
        "Token",
        "  State: valid",
        `  Valid until: ${new Date(Date.UTC(2026, 11, 10, 15, 30)).toLocaleString()}`,
        "  Token: t0ken-…(31)",
        "  Browser sign-ins: 0 of 3 in a row ended without a sign-in",
        "",
        "Models",
        "  Total: 13: 2 from the options, 11 from the API",
        "  List: a fresh API response, checked 5 min ago",
        "",
        "Plugin",
        "  Version: 1.4.5",
        "  Directory: /repo",
        "  Update: none: the plugin runs from a directory, not from a package",
        "",
        "Log",
        `  File: ${LOG_FILE}`,
        "  Level: INFO",
      ].join("\n"),
    )
  })

  test("names the log file and the level, and the lost lines only when there are some", () => {
    expect(colours(report())).toEqual({ State: "success" })
    const lost = report({ log: { file: LOG_FILE, level: "WARN", failures: 3 } })
    expect(rows(lost)).toMatchObject({ File: LOG_FILE, Level: "WARN", Lost: "3 lines could not be written" })
    expect(colours(lost)).toEqual({ State: "success", Lost: "error" })
  })
})

describe("agoText", () => {
  test.each([
    [0, "just now"],
    [59_000, "just now"],
    [5 * MINUTE, "5 min ago"],
    [3 * HOUR, "3 h ago"],
    [2 * DAY, "2 d ago"],
  ])("%i ms ago → %s", (age, expected) => {
    expect(agoText(Date.now() - age, Date.now())).toBe(expected)
  })
})

describe("scrollHint: the footer of a window whose body scrolls", () => {
  const keys = " · scroll ↑/↓ · pgup/pgdn page · home/end"

  test("says which rows of the body are on view, and the keys that scroll it", () => {
    expect(scrollHint(0, 16, 28)).toBe(`rows 1–16 of 28${keys}`)
    expect(scrollHint(5, 16, 28)).toBe(`rows 6–21 of 28${keys}`)
    // At the end the last row of the body is the last one on view.
    expect(scrollHint(12, 16, 28)).toBe(`rows 13–28 of 28${keys}`)
  })

  test("the rows on view stay inside the body", () => {
    expect(scrollHint(20, 16, 28)).toBe(`rows 13–28 of 28${keys}`)
  })

  test("says nothing when the whole body is on view", () => {
    expect(scrollHint(0, 16, 16)).toBe("")
    expect(scrollHint(0, 16, 10)).toBe("")
  })
})

describe("the /yc-usage window", () => {
  const fresh = (changes: Partial<UsageSnapshot> = {}, checkedAt = NOW): UsageRefresh => ({
    usage: {
      planType: "enterprise",
      primaryPercent: 29,
      secondaryPercent: 35,
      limitReached: false,
      primaryResetAt: NOW + 65 * MINUTE,
      secondaryResetAt: NOW + 2 * DAY + 3 * HOUR,
      ...changes,
      checkedAt,
    },
    error: null,
  })
  const shown = (result: UsageRefresh | undefined) =>
    usageLines(result, NOW).map((line) => [line.label, line.text, line.feedback])

  test("shows the plan, both windows with the time before a reset, when the numbers were taken, and the way to the subscriptions", () => {
    expect(shown(fresh())).toEqual([
      ["Plan", "enterprise", undefined],
      ["5h window", "29%, resets in 1 h 5 min", undefined],
      ["7d window", "35%, resets in 2 d 3 h", undefined],
      ["Updated", "just now", undefined],
      ["Subscriptions", "manage in the browser (m)", undefined],
    ])
  })

  test("the row of the subscriptions names the key that opens the page; the other rows do nothing on a click", () => {
    const actions = usageLines(fresh(), NOW).map((line) => line.action)
    expect(actions).toEqual([undefined, undefined, undefined, undefined, MANAGE_KEY])
  })

  test("a window without the time of its reset shows the percentage alone", () => {
    const result = fresh({ primaryResetAt: undefined, secondaryResetAt: undefined })
    expect(shown(result).slice(1, 3)).toEqual([
      ["5h window", "29%", undefined],
      ["7d window", "35%", undefined],
    ])
  })

  test("a window from the warning threshold on is a warning, an exhausted limit an error", () => {
    expect(shown(fresh({ primaryPercent: QUOTA_WARN_PERCENT - 1 }))[1][2]).toBeUndefined()
    expect(shown(fresh({ primaryPercent: QUOTA_WARN_PERCENT }))[1][2]).toBe("warning")
    expect(shown(fresh({ secondaryPercent: QUOTA_WARN_PERCENT }))[2][2]).toBe("warning")
    const reached = fresh({ primaryPercent: 100, limitReached: true })
    expect(shown(reached).slice(1)).toEqual([
      ["5h window", "100%, resets in 1 h 5 min", "error"],
      ["7d window", "35%, resets in 2 d 3 h", "error"],
      ["", "Limit reached!", "error"],
      ["Updated", "just now", undefined],
      ["Subscriptions", "manage in the browser (m)", undefined],
    ])
  })

  test("says when the numbers were taken, also when that was a while ago", () => {
    expect(shown(fresh({}, NOW - 12 * MINUTE)).at(-2)).toEqual(["Updated", "12 min ago", undefined])
  })

  test("shows the reason when there is no quota, and nothing while the quota is on its way", () => {
    expect(shown({ usage: null, error: "Could not get the usage data: no token" })).toEqual([
      ["", "Could not get the usage data: no token", "error"],
    ])
    expect(usageLines(undefined)).toEqual([])
  })

  test("copies its lines as text: a row as name and value, and the address of the subscriptions page at the end", () => {
    expect(usageText(fresh(), NOW)).toBe(
      // Like the text of the debug window, the first line has no space before it.
      [
        "Plan: enterprise",
        "  5h window: 29%, resets in 1 h 5 min",
        "  7d window: 35%, resets in 2 d 3 h",
        "  Updated: just now",
        `  Subscriptions: manage in the browser (m)`,
        `Subscriptions page: ${SUBSCRIPTIONS_URL}`,
      ].join("\n"),
    )
    // Without the quota there is nothing to add the address to: the reason alone.
    expect(usageText({ usage: null, error: "Could not get the usage data: no token" }, NOW)).not.toContain(SUBSCRIPTIONS_URL)
  })

  test.each([
    [undefined, ""],
    [NOW - 1, "resets in 0 min"],
    [NOW + 59_000, "resets in 0 min"],
    [NOW + 60_000, "resets in 1 min"],
    [NOW + 3_660_000, "resets in 1 h 1 min"],
    [NOW + 86_400_000, "resets in 1 d 0 h"],
    [NOW + 90_000_000, "resets in 1 d 1 h"],
  ])("a window that resets at %s → \"%s\"", (resetAt, expected) => {
    expect(resetText(resetAt, NOW)).toBe(expected)
  })
})

describe("the /yc-analytics window", () => {
  const record = (changes: Partial<AnalyticsRecord> = {}): AnalyticsRecord => ({
    pid: 4242,
    directory: "/home/me/project",
    at: NOW,
    events: 14,
    pending: 0,
    sent: 10,
    failed: 2,
    rejected: 0,
    dropped: 2,
    byType: [
      { type: "opencode.session_initialized", events: 2, sent: 2 },
      { type: "opencode.turn_event", events: 3, sent: 3 },
      { type: "opencode.plugin_error", events: 1, sent: 0 },
    ],
    ...changes,
  })
  const on = (changes: Partial<AnalyticsReport> = {}): AnalyticsReport => ({ enabled: true, current: record(), others: [], ...changes })
  /** Every line as the window draws it: the label, the text, the colour. A heading has no label. */
  const shown = (report: AnalyticsReport, home?: string) => analyticsLines(report, NOW, home).map((line) => [line.label, line.text, line.feedback])
  const OFF = { enabled: false, current: null } as const

  test("says whether the events are sent, and nothing else about them: what they hold is in ANALYTICS.md", () => {
    expect(shown(on()).slice(0, 3)).toEqual([
      ["", "Analytics", undefined],
      ["State", "on", undefined],
      ["", "This directory", undefined],
    ])
  })

  test("when the events are not sent, the option that turns them off is named and nothing is counted here", () => {
    expect(shown(on({ ...OFF }))).toEqual([
      ["", "Analytics", undefined],
      ["State", "off: the option analytics", undefined],
      ["", "This directory", undefined],
      ["", "nothing is counted: the events are not sent", undefined],
      ["", "Other directories", undefined],
      ["", "none", undefined],
    ])
  })

  test("counts the events of the directory of the window: sent is a success, failed and rejected are errors, dropped a warning", () => {
    expect(shown(on()).slice(3, 10)).toEqual([
      ["Directory", "/home/me/project", undefined],
      ["Events", "14", undefined],
      ["Sent", "10", "success"],
      ["Waiting", "0", undefined],
      ["Failed", "2", "error"],
      ["Rejected", "0", undefined],
      ["Dropped", "2", "warning"],
    ])
    // Nothing that stands out: no colour anywhere.
    const quiet = record({ sent: 0, failed: 0, dropped: 0 })
    expect(shown(on({ current: quiet })).slice(5, 10)).toEqual([
      ["Sent", "0", undefined],
      ["Waiting", "0", undefined],
      ["Failed", "0", undefined],
      ["Rejected", "0", undefined],
      ["Dropped", "0", undefined],
    ])
    expect(shown(on({ current: record({ rejected: 1 }) }))[8]).toEqual(["Rejected", "1", "error"])
  })

  test("names every type that had an event with its counts in a column, and when the counts changed last", () => {
    expect(shown(on()).slice(10, 14)).toEqual([
      ["Updated", "just now", undefined],
      ["", "  opencode.session_initialized   2 events · 2 sent", undefined],
      ["", "  opencode.turn_event            3 events · 3 sent", undefined],
      ["", "  opencode.plugin_error          1 events · 0 sent", undefined],
    ])
    expect(shown(on({ current: record({ at: NOW - 12 * MINUTE }) }))[10]).toEqual(["Updated", "12 min ago", undefined])
    // Nothing was ever counted: the zeros say it; the time of the last change would say nothing, and no type is listed.
    const empty = shown(on({ current: record({ events: 0, sent: 0, failed: 0, dropped: 0, byType: [] }) }))
    expect(empty.slice(3, 11)).toEqual([
      ["Directory", "/home/me/project", undefined],
      ["Events", "0", undefined],
      ["Sent", "0", undefined],
      ["Waiting", "0", undefined],
      ["Failed", "0", undefined],
      ["Rejected", "0", undefined],
      ["Dropped", "0", undefined],
      ["", "Other directories", undefined],
    ])
  })

  test("says why events were not sent, under the counts, only when there are such events", () => {
    expect(shown(on()).slice(14, 16)).toEqual([
      ["", "  failed: the server or the network did not take the batch, twice", undefined],
      ["", "  dropped: never sent — the queue was full, an event waited over an hour, or the plugin was unloaded", undefined],
    ])
    const waiting = record({ pending: 3, failed: 0, dropped: 0, sent: 11 })
    expect(shown(on({ current: waiting })).slice(14)).toEqual([
      ["", "  waiting: sent with the next batch, once there is a token and a folder", undefined],
      ["", "Other directories", undefined],
      ["", "none", undefined],
    ])
    const rejected = record({ rejected: 1, failed: 0, dropped: 0, sent: 11 })
    expect(shown(on({ current: rejected })).slice(14, 15)).toEqual([["", "  rejected: the server took the request, but fewer events than the batch held", undefined]])
  })

  test("lists the records of the other directories as the storage holds them, or why they could not be read", () => {
    const other = record({ pid: 5, directory: "/home/me/other", at: NOW - 5 * MINUTE, failed: 0, dropped: 0, sent: 14, byType: [] })
    expect(shown(on({ others: [other] })).slice(16)).toEqual([
      ["", "Other directories", undefined],
      ["", "/home/me/other (process 5, updated 5 min ago)", undefined],
      ["", "  events 14 · sent 14 · waiting 0 · failed 0 · rejected 0 · dropped 0", undefined],
    ])
    // Events that did not reach the server from another directory stand out too.
    expect(shown(on({ others: [record({ directory: "/home/me/third" })] })).at(-1)).toEqual(["", "  events 14 · sent 10 · waiting 0 · failed 2 · rejected 0 · dropped 2", "error"])
    expect(shown(on({ others: [record({ directory: "/home/me/third", failed: 0, rejected: 0 })] })).at(-1)?.[2]).toBe("warning")
    expect(shown(on({ others: [other], error: "the storage is closed" })).slice(16)).toEqual([
      ["", "Other directories", undefined],
      ["", "could not be read: the storage is closed", "error"],
    ])
  })

  test("shows the home of the user as ~ when it is given: the paths of the worktrees are long", () => {
    const home = "/home/me"
    const worktree = "/home/me/.local/share/opencode/worktree/abc123/project"
    const report = on({
      current: record({ directory: worktree }),
      others: [record({ pid: 7, directory: "/srv/elsewhere/project", at: NOW - MINUTE })],
    })
    expect(shown(report, home).slice(3, 4)).toEqual([["Directory", "~/.local/share/opencode/worktree/abc123/project", undefined]])
    expect(shown(report, home).slice(-2)).toEqual([
      ["", "/srv/elsewhere/project (process 7, updated 1 min ago)", undefined],
      ["", "  events 14 · sent 10 · waiting 0 · failed 2 · rejected 0 · dropped 2", "error"],
    ])
    // Without the home the paths are as they are; the home itself is `~`, and a path that merely begins the same way is not shortened.
    expect(shown(report)[3]).toEqual(["Directory", worktree, undefined])
    expect(shortDirectory("/home/me", home)).toBe("~")
    expect(shortDirectory("/home/meeting/project", home)).toBe("/home/meeting/project")
    expect(shortDirectory("/home/me/project", undefined)).toBe("/home/me/project")
    expect(shortDirectory("/home/me/project", "")).toBe("/home/me/project")
  })

  test("copies its lines as text: a heading on its own line, a row as name and value", () => {
    expect(analyticsText(on({ current: record({ failed: 0, dropped: 0, byType: [] }) }), NOW)).toBe(
      [
        "Analytics",
        "  State: on",
        "",
        "This directory",
        "  Directory: /home/me/project",
        "  Events: 14",
        "  Sent: 10",
        "  Waiting: 0",
        "  Failed: 0",
        "  Rejected: 0",
        "  Dropped: 0",
        "  Updated: just now",
        "",
        "Other directories",
        "  none",
      ].join("\n"),
    )
    // The key that asks the counters anew is named for the footer of the window.
    expect(REFRESH_KEY).toBe("r")
  })
})
