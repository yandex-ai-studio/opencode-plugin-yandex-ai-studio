import { describe, expect, test } from "bun:test"
import { QUOTA_WARN_PERCENT, type DebugReport, type UsageSnapshot, type UsageRefresh } from "../../src/rpc.js"
import {
  ADVICE_MARGIN_BOTTOM,
  agoText,
  authSucceededMessage,
  authWaitingMessage,
  MESSAGE_INDENT,
  adviceLine,
  signInWindowLines,
  SIGN_IN_WINDOW,
  debugLines,
  debugText,
  footerFeedback,
  footerText,
  limitReachedMessage,
  resetText,
  scrollHint,
  usageLines,
  usageText,
  askUntil,
  USAGE_POLL_LIMIT_MS,
  USAGE_POLL_PAUSES_MS,
  withRetries,
  DEBUG_RETRY_LIMIT_MS,
  DEBUG_RETRY_PAUSES_MS,
} from "../../src/tui/text.js"

const usage = (primaryPercent: number, secondaryPercent = 0) => ({ primaryPercent, secondaryPercent })

describe("auth toasts", () => {
  test("waiting for the browser login names the profile and the time limit", () => {
    expect(authWaitingMessage("sandbox", 5 * 60_000)).toBe(
      "Sign in to Yandex Cloud (profile \"sandbox\"): a browser is open for you to log in. Waiting up to 5 min.",
    )
    expect(authWaitingMessage(undefined, 90_000)).toBe(
      "Sign in to Yandex Cloud (the default profile): a browser is open for you to log in. Waiting up to 2 min.",
    )
    // The OAuth sign-in has no profile: the plugin opened the browser itself.
    expect(authWaitingMessage(undefined, 90_000, "oauth")).toBe(
      "Sign in to Yandex AI Studio: a browser is open for you to log in. Waiting up to 2 min.",
    )
  })

  test("success shows the time of day the token is valid until", () => {
    expect(authSucceededMessage(0, "yc", "12:34:56")).toBe("IAM token refreshed (valid until 12:34:56)")
    const expiresAt = new Date(2026, 11, 9, 14, 30).getTime()
    expect(authSucceededMessage(expiresAt)).toBe(`IAM token refreshed (valid until ${new Date(expiresAt).toLocaleTimeString()})`)
    // The OAuth sign-in is no token of the CLI: the message speaks of the sign-in.
    expect(authSucceededMessage(0, "oauth", "12:34:56")).toBe("Signed in to Yandex AI Studio (the token is valid until 12:34:56)")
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
    expect(SIGN_IN_WINDOW.profile("sandbox")).toBe("Profile: sandbox")
    // The OAuth sign-in: the plugin opened the browser itself.
    expect(SIGN_IN_WINDOW.leadOauth).toBe("A browser is open for you to sign in to Yandex AI Studio.")
  })

  test("the lines follow the stage: what is waited for while the browser is open", () => {
    expect(signInWindowLines({ stage: "closed", method: "yc" })).toEqual([])
    expect(signInWindowLines(undefined)).toEqual([])
    expect(signInWindowLines({ stage: "browser", method: "yc", profile: "sandbox", timeoutMs: 5 * 60_000 })).toEqual([
      { text: SIGN_IN_WINDOW.lead, tone: "base" },
      { text: SIGN_IN_WINDOW.waiting(5 * 60_000), tone: "muted" },
      { text: "Profile: sandbox", tone: "muted" },
    ])
    // Without the option `profile`, and for the OAuth sign-in.
    expect(signInWindowLines({ stage: "browser", method: "oauth", timeoutMs: 1 })).toEqual([
      { text: SIGN_IN_WINDOW.leadOauth, tone: "base" },
      { text: SIGN_IN_WINDOW.waiting(1), tone: "muted" },
    ])
  })

  test("the lines follow the stage: the reason of a failure stays until the window is closed", () => {
    expect(signInWindowLines({ stage: "error", method: "yc", reason: "yc is not installed", timedOut: false })).toEqual([
      { text: "The sign-in did not happen.", tone: "base" },
      { text: "yc is not installed", tone: "error" },
      { text: "Close this window to go on. To sign in, run /yc-auth.", tone: "muted" },
    ])
  })

  test("the lines follow the stage: a request that is asked again (the stage `retry` is reserved)", () => {
    expect(signInWindowLines({ stage: "retry", method: "yc", reason: "The subscriptions are asked again" })).toEqual([
      { text: "The subscriptions are asked again", tone: "base" },
      { text: SIGN_IN_WINDOW.retry, tone: "muted" },
    ])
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

const LOG_FILE = "/home/me/.local/share/opencode/log/opencode-plugin-yandex-ai-studio.log"

/** A report of the `debug` method with the common values; tests change what they need. */
function report(changes: Changes = {}): DebugReport {
  const full: DebugReport = {
    options: {
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      profile: "sandbox",
      usageEndpoint: null,
      models: ["gpt://a/latest"],
    },
    subscription: { folder: { id: "b1gfolder00000000000", source: "option" } },
    token: { state: "valid", refreshing: false, expiresAt: Date.UTC(2026, 11, 10, 15, 30), preview: "t0ken-…(31)" },
    models: { total: 13, configured: 2, remote: 11, fromSavedList: false, remoteCheckedAt: NOW - 5 * MINUTE },
    usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false },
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
    "# Log",
    ])
    // Every option as it came: strings as they are, a list as JSON, a switched-off endpoint by name.
    expect(lines).toMatchObject({
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      profile: "sandbox",
      usageEndpoint: "off",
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
      report({ options: { profile: "sandbox" }, unknownOptions: ["modelPrefixes", "modelsEndpoint"] })
    const lines = debugLines(withIgnored())
    // The keys are not among the options; they are named right after them.
    expect(lines[1]).toMatchObject({ kind: "row", label: "profile", text: "sandbox" })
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
    const lines = debugLines(report({ options: { profile: "sandbox" } }), NOW)
    expect(lines.some((line) => line.kind === "row" && line.label === "Ignored")).toBe(false)
    // The empty list is not sent by the server part, but it is allowed by the contract.
    expect(debugLines(report({ options: {}, unknownOptions: [] }), NOW).some((line) => line.kind === "row" && line.label === "Ignored")).toBe(false)
  })

  test("names where the folder came from, and when it is not found", () => {
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "yc" } } }))).toMatchObject({
      Folder: "b1g",
      "Folder source": "from the yc profile",
    })
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "subscriptions" } } }))).toMatchObject({ Folder: "b1g", "Folder source": "from the subscription" })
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
    const folderOnly = rows(report({ subscription: { folder: { id: "b1g", source: "yc", name: "the folder" }, cloudId: "yc.c" } }))
    expect(folderOnly["Folder name"]).toBe("the folder")
    expect(folderOnly["Cloud"]).toBe("yc.c")
    expect(folderOnly).not.toHaveProperty("Cloud name")
    const cloudOnly = rows(report({ subscription: { folder: { id: "b1g", source: "yc" }, cloudId: "yc.c", cloudName: "the cloud" } }))
    expect(cloudOnly["Cloud"]).toBe("yc.c")
    expect(cloudOnly["Cloud name"]).toBe("the cloud")
    expect(cloudOnly).not.toHaveProperty("Folder name")
    // A cloud nobody named has no row at all.
    expect(rows(report({ subscription: { folder: { id: "b1g", source: "yc" } } }))).not.toHaveProperty("Cloud")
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

  test("the OAuth sign-in: what it keeps follows the token, with the two cases that need the browser again as warnings", () => {
    const oauth = (token: Partial<DebugReport["token"]>) => report({ token: { state: "valid", refreshing: false, method: "oauth", ...token } })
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
    // What was not said is not shown; `yc` keeps nothing of the kind.
    expect(rows(oauth({ refreshedAt: undefined }))).not.toHaveProperty("Last refresh")
    expect(rows(report({ token: { state: "valid", refreshing: false, method: "yc" } }))).not.toHaveProperty("Refresh token")
    expect(rows(report({ token: { state: "valid", refreshing: false } }))).not.toHaveProperty("Sign-in key")
    // The copy keeps the rows next to the token.
    expect(debugText(present, NOW)).toMatch(/Token: t0ken-…\(31\)\s+Refresh token: present\s+Last refresh: 5 min ago\s+Sign-in key: present/)
  })

  test("the stage of the window of the sign-in: open in every stage but `closed`, and the reason of a failure is an error", () => {
    const stage = (window: DebugReport["token"]["window"]) =>
      rows(report({ token: { window } }))["Sign-in window"]
    expect(stage("closed")).toBe("closed")
    expect(stage("browser")).toBe("open: waiting for the sign-in in the browser")
    expect(stage("retry")).toBe("open: waiting before a request is asked again")
    expect(stage("error")).toBe("open: the reason of a failure is shown")
    // The window with the reason is something to look at; the others are what they are.
    expect(Object.keys(colours(report({ token: { window: "browser" } })))).not.toContain("Sign-in window")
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
    // The attempt broke before the browser: the output of `yc` may be several lines.
    const failed = report({
      token: {
        state: "failed",
        refreshing: false,
        expiresAt: undefined,
        error: "yc iam create-token exited with code 1: EWRONGPROFILE\n  profile not found\n",
      },
    })
    expect(rows(failed).State).toBe("failed")
    expect(colours(failed).State).toBe("error")
    expect(rows(failed).Error).toBe("yc iam create-token exited with code 1: EWRONGPROFILE profile not found")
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

  test("says when the usage has not been fetched yet", () => {
    const lines = rows(report({ usage: null }))
    expect(lines.Quota).toBe("not fetched yet")
    expect(lines).not.toHaveProperty("Windows")
    expect(lines).not.toHaveProperty("Plan")
  })
})

describe("debugText: the window for copy c", () => {
  test("has a heading on its own line and a row as name and value", () => {
    expect(
      debugText(report({ options: { profile: "sandbox" }, models: { remoteCheckedAt: NOW - 5 * MINUTE } }), NOW),
    ).toBe(
      [
        "Options",
        "  profile: sandbox",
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
        "",
        "Models",
        "  Total: 13: 2 from the options, 11 from the API",
        "  List: a fresh API response, checked 5 min ago",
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

describe("withRetries: the window of /yc-debug asks again", () => {
  /** A clock and a sleep that advance the clock instead of waiting. */
  function harness() {
    let clock = 0
    const pauses: number[] = []
    const sleep = async (ms: number) => {
      pauses.push(ms)
      clock += ms
    }
    return { pauses, sleep, now: () => clock, advance: (ms: number) => (clock += ms) }
  }

  test("does not ask again when the first attempt succeeds", async () => {
    const h = harness()
    const result = await withRetries(async () => "value", { sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: "value" })
    expect(h.pauses).toEqual([])
  })

  test("asks again with a growing pause until the server part answers", async () => {
    const h = harness()
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        if (calls < 4) throw new Error("no answer yet")
        return "value"
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: true, value: "value" })
    expect(calls).toBe(4)
    expect(h.pauses).toEqual([250, 500, 1_000])
  })

  test("gives up after the limit and returns the last error", async () => {
    const h = harness()
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        throw new Error(`failure ${calls}`)
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: `failure ${calls}` })
    // No pause reaches past the limit.
    expect(h.pauses.at(-1)).toBe(DEBUG_RETRY_PAUSES_MS.at(-1))
    expect(h.pauses.reduce((sum, ms) => sum + ms, 0) + DEBUG_RETRY_PAUSES_MS.at(-1)!).toBeGreaterThan(DEBUG_RETRY_LIMIT_MS)
    expect(h.pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(DEBUG_RETRY_LIMIT_MS)
  })

  test("the time the attempts themselves take counts toward the limit", async () => {
    const h = harness()
    // Each attempt takes 9 s to fail.
    const result = await withRetries(
      async () => {
        h.advance(9_000)
        throw new Error("timeout")
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: "timeout" })
    // Two more attempts start, the third would run past the limit.
    expect(h.pauses).toEqual([250, 500])
  })

  test("stops asking as soon as the window is closed", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        alive = false
        throw new Error("no answer")
      },
      { sleep: h.sleep, now: h.now, alive: () => alive },
    )
    expect(result).toEqual({ ok: false, error: "no answer" })
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })
});

describe("askUntil: the footer asks for the usage when the interface part starts", () => {
  /** A clock and a sleep that advance the clock instead of waiting. */
  function harness() {
    let clock = 0
    const pauses: number[] = []
    const sleep = async (ms: number) => {
      pauses.push(ms)
      clock += ms
    }
    return { pauses, sleep, now: () => clock }
  }

  test("stops at the first ask that brings a value", async () => {
    const h = harness()
    const result = await askUntil(async () => "value", { sleep: h.sleep, now: h.now })
    expect(result).toBe("value")
    expect(h.pauses).toEqual([])
  })

  test("asks again with a growing pause while there is no snapshot yet", async () => {
    const h = harness()
    let calls = 0
    const result = await askUntil(
      async () => (++calls < 4 ? null : "value"),
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toBe("value")
    expect(calls).toBe(4)
    expect(h.pauses).toEqual([...USAGE_POLL_PAUSES_MS])
  })

  test("an ask that fails counts as not yet", async () => {
    const h = harness()
    let calls = 0
    const result = await askUntil(
      async () => {
        calls++
        if (calls === 1) throw new Error("the server part is not loaded yet")
        return "value"
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toBe("value")
    expect(calls).toBe(2)
  })

  test("gives up after the limit and not before", async () => {
    const h = harness()
    let calls = 0
    const result = await askUntil(
      async () => {
        calls++
        return null
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toBeUndefined()
    // The sum of the pauses stays within the limit, and the last ask is close to it.
    const total = h.pauses.reduce((sum, ms) => sum + ms, 0)
    expect(total).toBeLessThanOrEqual(USAGE_POLL_LIMIT_MS)
    expect(total + USAGE_POLL_PAUSES_MS.at(-1)!).toBeGreaterThan(USAGE_POLL_LIMIT_MS)
    expect(calls).toBe(h.pauses.length + 1)
  })

  test("asks no more once the part is gone", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await askUntil(
      async () => {
        calls++
        alive = false
        return null
      },
      { sleep: h.sleep, now: h.now, alive: () => alive },
    )
    expect(result).toBeUndefined()
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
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

  test("shows the plan, both windows with the time before a reset, and when the numbers were taken", () => {
    expect(shown(fresh())).toEqual([
      ["Plan", "enterprise", undefined],
      ["5h window", "29%, resets in 1 h 5 min", undefined],
      ["7d window", "35%, resets in 2 d 3 h", undefined],
      ["Updated", "just now", undefined],
    ])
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
    ])
  })

  test("says when the numbers were taken, also when that was a while ago", () => {
    expect(shown(fresh({}, NOW - 12 * MINUTE)).at(-1)).toEqual(["Updated", "12 min ago", undefined])
  })

  test("shows the reason when there is no quota, and nothing while the quota is on its way", () => {
    expect(shown({ usage: null, error: "Could not get the usage data: no token" })).toEqual([
      ["", "Could not get the usage data: no token", "error"],
    ])
    expect(usageLines(undefined)).toEqual([])
  })

  test("copies its lines as text: a row as name and value", () => {
    expect(usageText(fresh(), NOW)).toBe(
      // Like the text of the debug window, the first line has no space before it.
      ["Plan: enterprise", "  5h window: 29%, resets in 1 h 5 min", "  7d window: 35%, resets in 2 d 3 h", "  Updated: just now"].join("\n"),
    )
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
